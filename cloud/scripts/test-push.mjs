import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import worker from "../dist/standalone/index.js";
import sites from "../dist/server/index.js";

const db=new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys=ON");
for (const file of (await readdir("drizzle")).filter(f=>f.endsWith(".sql")).sort()) {
  db.exec(await readFile("drizzle/"+file,"utf8"));
}
function statement(sql,args=[]) {
  return {sql, bind:(...values)=>statement(sql,values),
    run:()=>({meta:db.prepare(sql).run(...args)}), first:()=>db.prepare(sql).get(...args),
    all:()=>({results:db.prepare(sql).all(...args)})};
}
const keys={};
const origin="https://archive.example.test";
const env={PUBLIC_ORIGIN:origin,APNS_TEAM_ID:"TESTTEAM00",
  DB:{prepare:statement,batch:async statements=>{
    db.exec("BEGIN");try{const results=statements.map(s=>s.run());db.exec("COMMIT");return results;}
    catch(e){db.exec("ROLLBACK");throw e;}
  }},
  BUCKET:{put:async(_key,stream)=>({size:(await new Response(stream).arrayBuffer()).byteLength}),delete:async()=>{}}
};
for(const environment of ["production","sandbox"]) {
  const pair=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
  const prefix=environment==="production"?"APNS":"APNS_SANDBOX";
  env[prefix+"_KEY_ID"]="TEST-"+environment;
  env[prefix+"_PRIVATE_KEY"]="-----BEGIN PRIVATE KEY-----\n"+Buffer.from(await crypto.subtle.exportKey("pkcs8",pair.privateKey)).toString("base64")+"\n-----END PRIVATE KEY-----";
  keys[environment]=pair.publicKey;
}
const hash=v=>createHash("sha256").update(v).digest("hex");
function session(account) {
  const token=randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO apple_sessions VALUES (?,?,?,unixepoch()+7200)").run(hash(token),account,"Listener");
  return token;
}
const alice=session("alice"), bob=session("bob"), carol=session("carol");
const device=randomBytes(32).toString("base64url"), a=randomUUID(), b=randomUUID();
db.prepare("INSERT INTO families(id,device_hash,name) VALUES (?,?,?),(?,?,?)").run(a,hash(device),"A",b,hash("B"),"B");
const membership=randomUUID();
for(const [id,family,account] of [[membership,a,"alice"],[randomUUID(),a,"bob"],[randomUUID(),b,"carol"]]) {
  db.prepare("INSERT INTO listeners VALUES (?,?,?,'Listener')").run(id,family,account);
}
const installations=[randomUUID(),randomUUID(),randomUUID()], tokens=installations.map(()=>randomBytes(32).toString("hex"));
const url=id=>origin+"/api/push/devices/"+id;
function register(sessionToken,id,body,method="PUT",config=env,from=origin) {
  return worker.fetch(new Request(url(id),{method,headers:{Cookie:"__Host-mementa-session="+sessionToken,Origin:from,
    "X-Mementa-Action":"portal","Content-Type":"application/json"},body:body&&JSON.stringify(body)}),config,{});
}
const configuration=(index,environment="sandbox")=>({token:tokens[index],environment});
const jobs=()=>db.prepare("SELECT * FROM memory_push_jobs ORDER BY id").all();
const devices=()=>db.prepare("SELECT * FROM push_devices").all();
const run=()=>worker.scheduled({},env);
assert.equal((await sites.fetch(new Request(url(installations[0]),{method:"PUT"}),{},{})).status,404);
assert.equal((await register("unknown",installations[0],configuration(0))).status,401);
assert.equal((await register(alice,installations[0],configuration(0),"PUT",env,"https://other.test")).status,403);
assert.equal((await register(alice,installations[0],configuration(0),"PUT",{...env,APNS_SANDBOX_PRIVATE_KEY:""})).status,503);
assert.equal((await register(alice,installations[0],{token:"bad",environment:"sandbox"})).status,400);
assert.equal((await register(alice,installations[0],configuration(0,"unknown"))).status,400);
for(const [i,person,e] of [[0,alice,"sandbox"],[1,bob,"production"],[2,carol,"sandbox"]]){
  assert.equal((await register(person,installations[i],configuration(i,e))).status,200);
}

globalThis.FixedLengthStream=class extends TransformStream { constructor(){super();} };
crypto.DigestStream=class extends WritableStream {
  constructor(){const h=createHash("sha256");let resolve;const p=new Promise(r=>resolve=r);
    super({write:c=>h.update(c),close:()=>resolve(Uint8Array.from(h.digest()).buffer)});this.digest=p;}
};
const id=randomUUID();
async function upload(title) {
  const audio=Buffer.from("Synthetic recording");
  const meta=Buffer.from(JSON.stringify({id,title,created:"2026-12-16",duration:1,tags:[]})).toString("base64");
  const req=new Request(origin+"/v1/memories/"+id,{method:"PUT",headers:{Authorization:"Bearer "+device,"Content-Length":String(audio.length),"X-Mementa-Metadata":meta},body:audio});
  assert.equal((await worker.fetch(req,env,{})).status,200);
}
await upload("Private title");assert.equal(jobs().length,2);
await upload("Edited title");assert.equal(jobs().length,2);
assert.equal((await register(alice,installations[0],configuration(0))).status,200);assert.equal(jobs().length,2);

const sent=[];
let responder=()=>new Response(null,{status:200});
globalThis.fetch=async (recipient,request)=>{
  const address=new URL(recipient),environment=address.host==="api.sandbox.push.apple.com"?"sandbox":"production";
  assert(["api.sandbox.push.apple.com","api.push.apple.com"].includes(address.host));
  assert.equal(request.redirect,"manual");assert.equal(request.method,"POST");
  const token=address.pathname.slice("/3/device/".length);
  const headers=request.headers;
  assert.equal(headers["apns-topic"],"app.mementa.recorder");assert.equal(headers["apns-push-type"],"alert");
  const [h,c,s]=headers.authorization.slice("bearer ".length).split(".");
  const decode=part=>JSON.parse(Buffer.from(part,"base64url"));
  assert.deepEqual(decode(h),{alg:"ES256",kid:"TEST-"+environment});
  assert.equal(decode(c).iss,"TESTTEAM00");assert(Math.abs(decode(c).iat-Date.now()/1000)<5);
  assert(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},keys[environment],Buffer.from(s,"base64url"),Buffer.from(h+"."+c)));
  const payload=JSON.parse(request.body);
  assert.deepEqual(payload,{aps:{alert:{"loc-key":"A new memory is ready to listen to."},sound:"default"},type:"new-memory",familyID:a,memoryID:payload.memoryID});
  sent.push({token,collapse:headers["apns-collapse-id"],memory:payload.memoryID});
  return responder(token);
};
responder=token=>token===tokens[1]?Response.json({reason:"TooManyRequests"},{status:429,headers:{"retry-after":"120"}}):new Response();
await Promise.all([run(),run()]);
assert.equal(sent.length,2);assert.deepEqual(sent.map(s=>s.token).sort(),tokens.slice(0,2).sort());
assert(sent.every(s=>s.memory===id));assert.equal(jobs().length,1);assert(jobs()[0].due>=Date.now()/1000+118);
await run();assert.equal(sent.length,2);
db.exec("UPDATE memory_push_jobs SET due=0");responder=()=>new Response();
await run();assert.equal(sent.length,3);assert.equal(sent[2].collapse,sent.find(x=>x.token===tokens[1]).collapse);
assert.equal(jobs().length,0);await upload("Edited again");assert.equal(jobs().length,0);

function record(family=a) {
  const memory=randomUUID();db.prepare("INSERT INTO memories VALUES (?,?,?,?,'fixture',1)").run(family,memory,"{}","fp");
  return memory;
}
const another=record();
assert.equal((await register(bob,installations[0],undefined,"DELETE")).status,200);assert.equal(jobs().length,2);
assert.equal((await register(alice,installations[0],undefined,"DELETE")).status,200);assert.equal(jobs().length,1);
db.prepare("DELETE FROM memories WHERE family=? AND id=?").run(a,another);assert.equal(jobs().length,0);
assert.equal((await register(alice,installations[0],configuration(0))).status,200);
record();assert.equal(jobs().length,2);
assert.equal((await register(carol,installations[0],{environment:"sandbox",token:randomBytes(32).toString("hex")})).status,409);
assert.equal(jobs().length,2);
assert.equal((await register(carol,installations[0],configuration(0))).status,200);assert.equal(jobs().length,1);
const familyB=record(b);assert.equal(jobs().filter(j=>j.memory===familyB).length,2);
db.prepare("DELETE FROM memories WHERE family=? AND id=?").run(b,familyB);
responder=()=>Response.json({reason:"Unregistered",timestamp:Date.now()+1},{status:410});
await run();assert(!devices().some(d=>d.token===tokens[1]));assert.equal(jobs().length,0);
assert.equal((await register(alice,installations[0],configuration(0))).status,200);
record();db.prepare("DELETE FROM listeners WHERE id=?").run(membership);assert.equal(jobs().length,0);
db.prepare("INSERT INTO listeners VALUES (?,?,?,'Listener')").run(membership,a,"alice");
record();db.prepare("UPDATE apple_sessions SET expires=0 WHERE token_hash=?").run(hash(alice));await run();
assert.equal(jobs().length,0);assert(!devices().some(d=>d.token===tokens[0]));
const newAlice=session("alice");await register(newAlice,installations[0],configuration(0));record();
const logout=await worker.fetch(new Request(origin+"/auth/logout",{method:"POST",headers:{Origin:origin,Cookie:"__Host-mementa-session="+newAlice}}),env,{});
assert.equal(logout.status,303);assert.equal(jobs().length,0);
console.log("Passed APNs tests for first-upload fanout, tenant isolation, token rotation/transfer, environment-specific JWTs, concurrent claims, retries, device rejection, logout, expiry, opt-out, membership revocation and recording deletion.");
