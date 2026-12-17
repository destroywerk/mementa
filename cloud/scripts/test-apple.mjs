import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import worker from "../dist/standalone/index.js";

const db = new DatabaseSync(":memory:");
for (const file of ["0000_family_archives", "0001_family_erasure", "0002_apple_sessions", "0003_native_apple_challenges", "0004_listener_recordings","0005_personal_tags","0007_listener_entitlements","0009_single_use_invites"]) {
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
    db.exec("BEGIN"); try { const out = statements.map(s=>/^SELECT/i.test(s.sql.trim())?s.all():s.run()); db.exec("COMMIT"); return out; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }},
  PUBLIC_ORIGIN:origin, APPLE_CLIENT_ID:"test.mementa.web", APPLE_TEAM_ID:"TESTTEAMID", APPLE_KEY_ID:"TESTKEY001",
  APPLE_PRIVATE_KEY:"-----BEGIN PRIVATE KEY-----\n"+Buffer.from(await crypto.subtle.exportKey("pkcs8",clientKey.privateKey)).toString("base64")+"\n-----END PRIVATE KEY-----"
};
const utf8 = new TextEncoder();
const pack = val=>Buffer.from(JSON.stringify(val)).toString("base64url");
const unpack = part=>JSON.parse(Buffer.from(part,"base64url").toString("utf8"));
const grants = new Map();
const revocations=[];
let revokeOK=true;
globalThis.fetch = async (url, init={}) => {
  if(url===issuer+"/auth/keys") return Response.json({keys:[jwk]});
  if (url===issuer+"/auth/revoke") {
    const sent=new URLSearchParams(init.body);
    assert.equal(init.redirect,"manual");assert.equal(init.method,"POST");
    assert.equal(sent.get("token_type_hint"),"refresh_token");assert.equal(sent.get("token"),"fixture-refresh");
    const scope=sent.get("client_id");assert.equal(unpack(sent.get("client_secret").split(".")[1]).sub,scope);
    revocations.push(scope);return new Response(null,{status:revokeOK?200:503});
  }
  assert.equal(url, issuer+"/auth/token");
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers["Content-Type"],"application/x-www-form-urlencoded");
  const submitted = new URLSearchParams(init.body);
  assert.equal(init.method,"POST"); assert.equal(init.redirect,"manual");
  const cid=submitted.get("client_id");assert([env.APPLE_CLIENT_ID,"app.mementa.recorder"].includes(cid));
  assert.equal(submitted.get("redirect_uri"),cid===env.APPLE_CLIENT_ID?origin+"/auth/apple/callback":null);
  assert.equal(submitted.get("grant_type"),"authorization_code");
  const [head, claims, signature] = submitted.get("client_secret").split(".");
  assert.deepEqual(unpack(head),{alg:"ES256",kid:env.APPLE_KEY_ID,typ:"JWT"});
  const c = unpack(claims);assert.equal(c.iss,env.APPLE_TEAM_ID);assert.equal(c.sub,cid);assert.equal(c.aud,issuer);assert.equal(c.exp-c.iat,300);
  assert(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},clientKey.publicKey,Buffer.from(signature,"base64url"),utf8.encode(head+"."+claims)));
  const grant=grants.get(submitted.get("code"));if(!grant)return Response.json({error:"invalid_grant"},{status:400});
  grants.delete(submitted.get("code"));
  const input=pack({alg:"RS256",kid:jwk.kid,...grant.header})+"."+pack(grant.claims);
  const bytes=Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",signingKey.privateKey,utf8.encode(input)));
  if(grant.invalidSignature)bytes[0]^=1;
  return Response.json({id_token:input+"."+bytes.toString("base64url"),refresh_token:"fixture-refresh"});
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
async function nativeChallenge(ip="192.0.2.1") {
  return request("/auth/native/challenge", {method:"POST",headers:{"CF-Connecting-IP":ip}});
}
async function nativeIdentity(nonce, overrides={}) {
  const now = Math.floor(Date.now()/1000);
  const claims = {iss:issuer, aud:"app.mementa.recorder", iat:now, exp:now+300, sub:"alice", nonce, ...overrides};
  const unsigned = pack({alg:"RS256", kid:jwk.kid}) + "." + pack(claims);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5",signingKey.privateKey,utf8.encode(unsigned));
  return unsigned + "." + Buffer.from(sig).toString("base64url");
}
async function nativeSession(challenge, identityToken) {
  return request("/auth/native/session", {method:"POST", headers:{"Content-Type":"application/json","CF-Connecting-IP":"192.0.2.1"},
    body:JSON.stringify({challenge,identityToken})});
}
const nativeFlow = await (await nativeChallenge()).json();
assert.match(nativeFlow.challenge,/^[a-zA-Z0-9_-]{43}$/);
assert.match(nativeFlow.nonce,/^[a-zA-Z0-9_-]{43}$/);
assert.notEqual(nativeFlow.challenge,nativeFlow.nonce);
const proof = await nativeIdentity(nativeFlow.nonce);
const simultaneous = await Promise.all([nativeSession(nativeFlow.challenge,proof),nativeSession(nativeFlow.challenge,proof)]);
assert.deepEqual(simultaneous.map(r=>r.status).sort(),[200,401]);
const nativeSuccess = simultaneous.find(r=>r.ok);
assert.match(nativeSuccess.headers.get("Cache-Control"),/no-store/);
const {token:nativeToken} = await nativeSuccess.json();
assert.match(nativeToken,/^[a-zA-Z0-9_-]{43}$/);
const nativeCookie = "__Host-mementa-session="+nativeToken;
assert.equal((await request(lib,viewer(nativeCookie))).status,200); // Same verified subject as the paired web listener.
assert.equal((await nativeSession(nativeFlow.challenge,proof)).status,401);
const expires = db.prepare("SELECT expires FROM apple_sessions WHERE token_hash=?").get(
  Buffer.from(await crypto.subtle.digest("SHA-256",utf8.encode(nativeToken))).toString("hex")).expires;
assert(Math.abs(expires - Math.floor(Date.now()/1000) - 7*86400) <= 1);
for (const invalid of [{aud:env.APPLE_CLIENT_ID},{nonce:"unrelated"},{exp:1},{iss:"https://invalid.example"}]) {
  const txn = await (await nativeChallenge()).json();
  const denied = await nativeSession(txn.challenge,await nativeIdentity(txn.nonce,invalid));
  assert.equal(denied.status,401);
  assert.equal((await denied.json()).token,undefined);
}
const expired = await (await nativeChallenge()).json();
db.exec("UPDATE apple_native_challenges SET expires=0");
assert.equal((await nativeSession(expired.challenge,await nativeIdentity(expired.nonce))).status,401);
assert.equal((await request("/auth/native/challenge")).status,405);
for(let i=0;i<40;i++)assert.equal((await nativeChallenge("192.0.2.2")).status,200);
assert.equal((await nativeChallenge("192.0.2.2")).status,429);
const otherNative = await (await nativeChallenge()).json();
const bobNative = await (await nativeSession(otherNative.challenge,await nativeIdentity(otherNative.nonce,{sub:"bob"}))).json();
await checkPrivate("__Host-mementa-session="+bobNative.token,404);
assert.equal((await request("/auth/logout",{method:"POST",headers:{Origin:origin,Cookie:nativeCookie}})).status,303);
await checkPrivate(nativeCookie,401);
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
// Fresh native authorization must match both the signed-in listener and the issued nonce.
const deleteHeaders={Cookie:returningCookie,Origin:origin,"X-Mementa-Action":"portal","Content-Type":"application/json"};
const removeNative=(challenge,authorizationCode,confirm=true)=>request("/api/account",{method:"DELETE",headers:deleteHeaders,
  body:JSON.stringify({confirm,challenge,authorizationCode})});
let df=await (await nativeChallenge("192.0.2.6")).json();
assert.equal((await removeNative(df.challenge,grant(df),false)).status,400);
assert.equal((await removeNative(df.challenge,grant(df,{aud:"app.mementa.recorder",sub:"bob"}))).status,403);
assert.equal(revocations.length,0);
df=await (await nativeChallenge("192.0.2.6")).json();
assert.equal((await removeNative(df.challenge,grant(df,{aud:"app.mementa.recorder",nonce:"wrong"}))).status,401);
df=await (await nativeChallenge("192.0.2.6")).json();
revokeOK=false;
assert.equal((await removeNative(df.challenge,grant(df,{aud:"app.mementa.recorder"}))).status,503);
assert.equal((await request("/api/session",viewer(returningCookie))).status,200);
revokeOK=true;
async function seed(account) {
  db.prepare("INSERT INTO listeners VALUES (?,?,?,?)").run(crypto.randomUUID(),id,account,"fixture");
  db.prepare("INSERT INTO pilot_access VALUES (?)").run(account);
  db.prepare("INSERT OR IGNORE INTO listener_billing VALUES (?,?)").run(account,crypto.randomUUID());
  db.prepare("INSERT INTO store_subscriptions VALUES (?,'Production',?,1,1)").run("000"+account,account);
}
await seed("apple:alice");await seed("apple:bob");
df=await (await nativeChallenge("192.0.2.6")).json();
const fresh=grant(df,{aud:"app.mementa.recorder"});
assert.equal((await removeNative(df.challenge,fresh)).status,200);
assert.equal(revocations.at(-1),"app.mementa.recorder");
assert.equal((await removeNative(df.challenge,fresh)).status,401);
for(const table of ["listeners","listener_billing","store_subscriptions","pilot_access","apple_sessions"]) {
  assert.equal(db.prepare("SELECT count(*) n FROM "+table+" WHERE account='apple:alice'").get().n,0);
  assert(db.prepare("SELECT count(*) n FROM "+table+" WHERE account='apple:bob'").get().n>0);
}
assert.equal((await request(memoryURL,viewer(bobCookie))).status,200);
async function deleteWeb(originHeader,confirm="yes") {
  return request("/auth/apple/delete",{method:"POST",headers:{Cookie:bobCookie,Origin:originHeader},body:new URLSearchParams({confirm})});
}
assert.equal((await deleteWeb("https://other.test")).status,403);assert.equal((await deleteWeb(origin,"no")).status,400);
async function browserDeletion() {
  const start=await deleteWeb(origin);assert.equal(start.status,303);
  const params=new URL(start.headers.get("Location")).searchParams;
  return {state:params.get("state"),nonce:params.get("nonce"),cookie:pair(cookies(start)[0])};
}
let webFlow=await browserDeletion();
assert.equal((await callback(webFlow,grant(webFlow,{sub:"carol"}))).status,403);
assert.equal((await request("/api/session",viewer(bobCookie))).status,200);
webFlow=await browserDeletion();
const removed=await callback(webFlow,grant(webFlow,{sub:"bob"}));assert.equal(removed.headers.get("Location"),"/?account=deleted");
assert.equal(revocations.at(-1),env.APPLE_CLIENT_ID);
assert.equal((await request("/api/session",viewer(bobCookie))).status,401);
assert.equal(db.prepare("SELECT count(*) n FROM memories").get().n,1);
db.exec("UPDATE apple_sessions SET expires=0");assert.equal((await request("/api/session",viewer(returningCookie))).status,401);
console.log("Passed standalone Apple flow, client assertion, callback binding, token verification, session expiry, logout, paired playback and translation, revoked access, one-time native sign-in, native audience, shared Apple memberships and provider isolation checks.");
