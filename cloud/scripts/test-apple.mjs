import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import worker from "../dist/standalone/index.js";

const db = new DatabaseSync(":memory:");
for (const file of ["0000_family_archives", "0001_family_erasure", "0002_apple_sessions"]) {
  db.exec(await readFile("drizzle/" + file + ".sql", "utf8"));
}
class Statement {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...args) { return new Statement(this.sql, args); }
  first() { return db.prepare(this.sql).get(...this.args); }
  all() { return {results:db.prepare(this.sql).all(...this.args)}; }
  run() { return {meta:db.prepare(this.sql).run(...this.args)}; }
}
const origin = "https://archive.example.test", issuer = "https://appleid.apple.com";
const clientKey = await crypto.subtle.generateKey({name:"ECDSA", namedCurve:"P-256"}, true, ["sign","verify"]);
const signingKey = await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5", modulusLength:2048, publicExponent:new Uint8Array([1,0,1]), hash:"SHA-256"}, true, ["sign","verify"]);
const jwk = {...await crypto.subtle.exportKey("jwk", signingKey.publicKey), kid:"test-key", alg:"RS256", use:"sig"};
const env = {
  DB:{prepare:sql=>new Statement(sql), batch:async statements=>{
    db.exec("BEGIN"); try { const out = statements.map(s=>s.run()); db.exec("COMMIT"); return out; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }},
  PUBLIC_ORIGIN:origin, APPLE_CLIENT_ID:"test.mementa.web", APPLE_TEAM_ID:"TESTTEAMID", APPLE_KEY_ID:"TESTKEY001",
  APPLE_PRIVATE_KEY:"-----BEGIN PRIVATE KEY-----\n"+Buffer.from(await crypto.subtle.exportKey("pkcs8",clientKey.privateKey)).toString("base64")+"\n-----END PRIVATE KEY-----"
};
const utf8 = new TextEncoder();
const pack = val=>Buffer.from(JSON.stringify(val)).toString("base64url");
const unpack = part=>JSON.parse(Buffer.from(part,"base64url").toString("utf8"));
const grants = new Map();
globalThis.fetch = async (url, init={}) => {
  if(url===issuer+"/auth/keys") return Response.json({keys:[jwk]});
  assert.equal(url, issuer+"/auth/token");
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers["Content-Type"],"application/x-www-form-urlencoded");
  const submitted = new URLSearchParams(init.body);
  assert.equal(init.method,"POST"); assert.equal(init.redirect,"manual");
  assert.equal(submitted.get("redirect_uri"),origin+"/auth/apple/callback");
  assert.equal(submitted.get("client_id"),env.APPLE_CLIENT_ID);
  assert.equal(submitted.get("grant_type"),"authorization_code");
  const [head, claims, signature] = submitted.get("client_secret").split(".");
  assert.deepEqual(unpack(head),{alg:"ES256",kid:env.APPLE_KEY_ID,typ:"JWT"});
  const c = unpack(claims);assert.equal(c.iss,env.APPLE_TEAM_ID);assert.equal(c.sub,env.APPLE_CLIENT_ID);assert.equal(c.aud,issuer);assert.equal(c.exp-c.iat,300);
  assert(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},clientKey.publicKey,Buffer.from(signature,"base64url"),utf8.encode(head+"."+claims)));
  const grant=grants.get(submitted.get("code"));if(!grant)return Response.json({error:"invalid_grant"},{status:400});
  grants.delete(submitted.get("code"));
  const input=pack({alg:"RS256",kid:jwk.kid,...grant.header})+"."+pack(grant.claims);
  const bytes=Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",signingKey.privateKey,utf8.encode(input)));
  if(grant.invalidSignature)bytes[0]^=1;
  return Response.json({id_token:input+"."+bytes.toString("base64url")});
};
const request=(path, options={}, config=env)=>worker.fetch(new Request(origin+path,options),config,{});
const cookies=(r)=>r.headers.getSetCookie();
const pair=(value)=>value.split(";")[0];
async function begin() {
  const r=await request("/auth/apple");assert.equal(r.status,303);
  const redirect=new URL(r.headers.get("Location"));assert.equal(redirect.origin+redirect.pathname,issuer+"/auth/authorize");
  assert.equal(redirect.searchParams.get("response_type"),"code");assert.equal(redirect.searchParams.get("response_mode"),"form_post");
  assert.equal(redirect.searchParams.get("redirect_uri"),origin+"/auth/apple/callback");
  const f=cookies(r)[0];assert.match(f,/__Host-mementa-apple-flow=/);assert.match(f,/HttpOnly; Secure; SameSite=None/);
  return {state:redirect.searchParams.get("state"),nonce:redirect.searchParams.get("nonce"),cookie:pair(f)};
}
function grant(flow, overrides={}, extra={}) {
  const code=randomBytes(24).toString("hex"),stamp=Math.floor(Date.now()/1000);
  grants.set(code,{claims:{iss:issuer,aud:env.APPLE_CLIENT_ID,iat:stamp,exp:stamp+300,sub:"alice",nonce:flow.nonce,email:"alice@example.test",email_verified:true,...overrides},...extra});
  return code;
}
function callback(flow,code, cookie=flow.cookie, extra={}) {
  return request("/auth/apple/callback",{method:"POST",headers:{Cookie:cookie},body:new URLSearchParams({state:flow.state,code,...extra})});
}
const viewer=(cookie)=>({headers:{Cookie:cookie,"oai-authenticated-user-id":"pretend-admin","oai-authenticated-user-email":"admin@example.test"}});
const signedOut=await request("/api/session",viewer(""));
assert.equal(signedOut.status,401);
const html=await (await request("/")).text();assert(html.includes("Sign in with Apple")&&html.includes("/auth/logout")&&!html.includes("signin-with-chatgpt"));
assert.equal((await request("/auth/apple",{}, {...env,APPLE_KEY_ID:""})).status,503);
assert.equal((await request("/auth/apple",{}, {...env,PUBLIC_ORIGIN:"https://other.example"})).status,400);

const flow=await begin(),code=grant(flow), other=await begin();
assert.equal((await callback(flow,code,other.cookie)).status,400);
assert.equal((await callback({...flow,state:other.state},code)).status,400);
const ok=await callback(flow,code);assert.equal(ok.status,303);assert.equal(ok.headers.get("Location"),"/");
const sess=cookies(ok).find(v=>v.startsWith("__Host-mementa-session="));assert.match(sess,/HttpOnly; Secure; SameSite=Lax/);
const cookie=pair(sess);assert.equal((await callback(flow,code)).status,400);
assert.equal(db.prepare("select count(*) as n from apple_sessions where token_hash=?").get(cookie.split("=")[1]).n,0);
assert.deepEqual(await (await request("/api/session",viewer(cookie))).json(),{name:"alice@example.test",families:[]});
const id=crypto.randomUUID(), expiry=Math.floor(Date.now()/1000)+600;
const deviceSecret=randomBytes(32).toString("base64url");
const deviceHash=Buffer.from(await crypto.subtle.digest("SHA-256",utf8.encode(deviceSecret))).toString("hex");
db.prepare("INSERT INTO families(id,name,device_hash) VALUES (?,'Test family',?)").run(id,deviceHash);
const codeHash=Buffer.from(await crypto.subtle.digest("SHA-256",utf8.encode("543210"))).toString("hex");
db.prepare("INSERT INTO codes VALUES (?,?,?)").run(codeHash,id,expiry);
const lib="/api/families/"+id+"/memories";
const memoryID=crypto.randomUUID(), memoryURL=lib+"/"+memoryID;
const metadata={id:memoryID,title:"Sample memory",tags:[],created:"2026-01-01T00:00:00Z",duration:1};
const bytes=new Uint8Array([8,7,6,5]), fingerprint="a".repeat(64);
db.prepare("INSERT INTO memories VALUES (?,?,?,?,?,?)").run(id,memoryID,JSON.stringify(metadata),fingerprint,"test-audio",bytes.length);
db.prepare("INSERT INTO versions VALUES (?,?,?,'original','ready','en','Sample transcript',NULL)").run(id,memoryID,fingerprint);
let audioReads=0;
env.BUCKET={get:async(key,{range})=>{
  assert.equal(key,"test-audio"); audioReads++;
  return {body:bytes.slice(range.offset,range.offset+range.length)};
}};
function translate(cookie){
  return request(memoryURL+"/versions",{method:"POST",headers:{Cookie:cookie,Origin:origin,"X-Mementa-Action":"portal","Content-Type":"application/json"},body:JSON.stringify({target:"pl"})});
}
async function checkPrivate(cookie,expected){
  const opts=viewer(cookie),reads=audioReads;
  for(const path of [lib,memoryURL,memoryURL+"/audio"])assert.equal((await request(path,opts)).status,expected,path);
  assert.equal((await request(memoryURL+"/audio",{method:"HEAD",headers:{...opts.headers,Range:"bytes=0-1"}})).status,expected);
  assert.equal((await translate(cookie)).status,expected);
  assert.equal(audioReads,reads);
}
await checkPrivate("",401);
await checkPrivate(cookie,404);
const join=await request("/api/redeem",{method:"POST",headers:{...viewer(cookie).headers,Origin:origin,"X-Mementa-Action":"portal","Content-Type":"application/json"},body:JSON.stringify({code:"543210"})});
assert.equal(join.status,200);assert.equal((await request(lib,viewer(cookie))).status,200);
assert.equal((await (await request(memoryURL,viewer(cookie))).json()).versions.original.text,"Sample transcript");
const sample=await request(memoryURL+"/audio",{headers:{Cookie:cookie,Range:"bytes=1-2"}});
assert.equal(sample.status,206);assert.deepEqual(new Uint8Array(await sample.arrayBuffer()),bytes.slice(1,3));
assert.equal((await translate(cookie)).status,202);
for (const [overrides, extra] of [[{aud:"other"},{}],[{iss:"https://elsewhere.example"},{}],[{nonce:"wrong"},{}],[{exp:1},{}],[{sub:""},{}],[{}, {header:{alg:"HS256"}}],[{}, {invalidSignature:true}],[{nbf:expiry},{}]]) {
  const f=await begin();const invalid=await callback(f,grant(f,overrides,extra));assert.equal(invalid.status,401);
  assert.equal(cookies(invalid).length,0);
}
const oldFlow=await begin();db.exec("UPDATE apple_flows SET expires=0");assert.equal((await callback(oldFlow,grant(oldFlow))).status,400);
const unknown=await begin();assert.equal((await callback(unknown,"unknown-code")).status,401);
const stopped=await begin();assert.equal((await callback(stopped,"",stopped.cookie,{error:"user_cancelled_authorize"})).status,303);
const bob=await begin(),bobResult=await callback(bob,grant(bob,{sub:"bob"}));
const bobCookie=pair(cookies(bobResult).find(v=>v.startsWith("__Host-mementa-session=")));
await checkPrivate(bobCookie,404);
const returning=await begin(),returnResult=await callback(returning,grant(returning,{email:"relay@example.test"}));
const returningCookie=pair(cookies(returnResult).find(v=>v.startsWith("__Host-mementa-session=")));
assert.equal((await request(lib,viewer(returningCookie))).status,200);
assert.equal((await request("/auth/logout",{method:"POST",headers:{Cookie:cookie,Origin:"https://other.example"}})).status,403);
assert.equal((await request("/auth/logout",{method:"POST",headers:{Cookie:cookie,Origin:origin}})).status,303);
assert.equal((await request("/api/session",viewer(cookie))).status,401);
await checkPrivate(cookie,401);
const listener=db.prepare("SELECT id FROM listeners WHERE family=?").get(id);
assert.equal((await request("/v1/storytellers/listeners/"+listener.id,{method:"DELETE",headers:{Authorization:"Bearer "+deviceSecret}})).status,200);
assert.deepEqual((await (await request("/api/session",viewer(returningCookie))).json()).families,[]);
await checkPrivate(returningCookie,404);
db.exec("UPDATE apple_sessions SET expires=0");assert.equal((await request("/api/session",viewer(returningCookie))).status,401);
console.log("Passed standalone Apple flow, client assertion, callback binding, token verification, session expiry, logout, paired playback and translation, revoked access and provider isolation checks.");
