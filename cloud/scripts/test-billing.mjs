import assert from "node:assert/strict";
import {readFile, readdir} from "node:fs/promises";
import {DatabaseSync} from "node:sqlite";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import worker from "../dist/standalone/index.js";
const db=new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys=ON");
const fixtures=new Map(),family=randomUUID(),other=randomUUID(),reviewFamily="8917d1bc-0f81-4fad-9a22-e22f6de00001";
function member(account,space) {
  db.prepare("INSERT INTO listeners VALUES (?,?,?,?)").run(randomUUID(),space,account,account);
}
for (const file of (await readdir("drizzle")).filter(f=>f.endsWith(".sql")).sort()) {
  if(file.startsWith("0007")) {
    for(const space of [family,other])db.prepare("INSERT INTO families(id,name,device_hash) VALUES (?,?,?)").run(space,"Fixture",randomUUID());
    member("apple:pilot",family);
  }
  db.exec(await readFile("drizzle/"+file,"utf8"));
}
function statement(sql,args=[]) {
  return {sql, bind:(...v)=>statement(sql,v),first:()=>db.prepare(sql).get(...args),all:()=>({results:db.prepare(sql).all(...args)}),
    run:()=>({meta:db.prepare(sql).run(...args)})};
}
const origin="https://archive.example.test";
const key=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
const env={PUBLIC_ORIGIN:origin, DB:{prepare:statement,batch:async ss=>{db.exec("BEGIN");try{const a=ss.map(s=>s.run());db.exec("COMMIT");return a;}catch(e){db.exec("ROLLBACK");throw e;}}},
  STOREKIT_KEY_ID:"KEY12345",STOREKIT_ISSUER_ID:"test-issuer",STOREKIT_PRIVATE_KEY:"-----BEGIN PRIVATE KEY-----\n"+
  Buffer.from(await crypto.subtle.exportKey("pkcs8",key.privateKey)).toString("base64")+"\n-----END PRIVATE KEY-----",
  BUCKET:{get:async()=>({body:new Uint8Array([1,2])})}};
const tokens={};
for (const name of ["alice","bob","pilot","review"]) {
  const token=randomBytes(32).toString("base64url");tokens[name]=token;
  db.prepare("INSERT INTO apple_sessions VALUES (?,?,?,unixepoch()+7200)").run(createHash("sha256").update(token).digest("hex"),"apple:"+name,"Fixture");
}
member("apple:alice",family); member("apple:bob",family);member("apple:alice",other);member("apple:review",family);
let sequence=0;
function memory(space,created,text) {
  const id=randomUUID(), metadata={id,title:"Recording "+(++sequence),created,duration:3,tags:["Shared"]};
  db.prepare("INSERT INTO memories VALUES (?,?,?,'fp',?,2)").run(space,id,JSON.stringify(metadata),id);
  db.prepare("INSERT INTO versions VALUES (?,?,'fp','original','ready','en',?,NULL)").run(space,id,text);
  db.prepare("INSERT INTO versions VALUES (?,?,'fp','pl','ready','pl','Fixture translation',NULL)").run(space,id);
  return id;
}
const old=memory(family,"2026-12-01T00:00:00Z","Hidden favourite excerpt"),latest=memory(family,"2026-12-02T00:00:00Z","Free excerpt");
const oldB=memory(other,"2025-01-02T00:00:00Z","Second free excerpt");
const reviewOld="4f3627db-db46-4ebb-a1d4-e22f6de00002";
const api=async(name,path,method="GET",data,headers={})=>worker.fetch(new Request(origin+path,{method,
  headers:{Cookie:"__Host-mementa-session="+(tokens[name]||""),Origin:origin,"X-Mementa-Action":"portal","Content-Type":"application/json",...headers},
  body:data===undefined?undefined:JSON.stringify(data)}),env,{});
const get=async(name,path)=>{const r=await api(name,path);assert.equal(r.status,200);return r.json();};
const library=space=>"/api/families/"+space+"/memories",list=library(family),older=list+"/"+old;
const plan=name=>get(name,"/api/entitlement");
assert.equal((await api("guest","/api/entitlement")).status,401);
assert.equal((await plan("pilot")).source,"pilot");
assert.equal((await plan("alice")).source,"free");
const token=(await plan("alice")).appAccountToken;assert.notEqual(token,(await plan("bob")).appAccountToken);
assert.equal((await get("alice",list)).memories[0].id,latest);
assert.deepEqual((await get("alice",list)).memories.map(r=>[r.id,r.isLocked,r.excerpt]),[[latest,false,"Free excerpt"],[old,true,""]]);
assert.equal((await get("alice",library(other))).memories[0].id,oldB);
assert.equal((await get("alice",library(other))).memories[0].isLocked,false);
assert.equal((await get("alice",list+"?q=favourite")).memories.length,0);
assert.equal((await get("pilot",list+"?q=favourite")).memories[0].id,old);
assert.equal((await api("alice",list+"/"+latest+"/visibility","POST",{deleted:true})).status,200);
assert.equal((await get("alice",list)).memories[0].isLocked,true);
assert.equal((await get("alice",list+"?deleted=1")).memories[0].isLocked,false);
for (const [path,method,data,headers] of [[older,"GET"],[older+"/audio","GET"],[older+"/audio","GET",undefined,{Range:"bytes=0-1"}],
  [older+"/audio","HEAD"],[older+"/versions","POST",{target:"pl"}]]) {
  const response=await api("alice",path,method,data,headers);
  assert.equal(response.status,402);assert.equal((await response.json()).code,"subscription_required");
}
assert.equal((await api("bob",library(other)+"/"+oldB)).status,404);
assert.equal((await api("review",older)).status,402);
assert.equal((await api("bob",library(reviewFamily))).status,404);
assert.deepEqual((await get("review","/api/session")).families.map(f=>f.id),[family]);
assert.equal((await api("guest","/api/demo","POST",{})).status,401);
assert.equal((await api("bob","/api/demo","POST",{}, {Origin:"https://other.test"})).status,403);
assert.equal((await api("bob","/api/entitlement?familyID="+reviewFamily)).status,404);
for (const res of await Promise.all([api("review","/api/demo","POST",{}),api("review","/api/demo","POST",{})])) {
  assert.deepEqual(await res.json(),{familyID:reviewFamily,familyName:"Mementa demo",isDemo:true});
}
assert.equal((await get("review","/api/session")).families.filter(f=>f.isDemo).length,1);
const demos=await get("review",library(reviewFamily));
assert.equal(demos.memories.length,2);assert.deepEqual(demos.memories.map(m=>m.isLocked),[false,true]);
const freeSample=library(reviewFamily)+"/"+demos.memories[0].id;
const garden=await get("review",freeSample);
assert.equal(garden.versions.original.language,"pl");assert.match(garden.versions.en.text,/apple tree/);
for(const lang of ["en","es","de","fr"])assert.equal(garden.versions[lang].state,"ready");
const sample=await api("review",freeSample+"/audio");
const bytes=Buffer.from(await sample.arrayBuffer());
assert.deepEqual(bytes,await readFile("fixtures/demo-garden.m4a"));assert.equal(bytes.toString("ascii",4,8),"ftyp");
const range=await api("review",freeSample+"/audio","GET",undefined,{Range:"bytes=1-4"});
assert.equal(range.status,206);assert.deepEqual(Buffer.from(await range.arrayBuffer()),bytes.subarray(1,5));
assert.equal((await api("review","/demo-garden.m4a")).status,404);
assert.equal((await api("review","/api/entitlement?familyID="+randomUUID())).status,404);
for(const page of ["/terms","/privacy"])assert.equal((await api("guest",page)).status,200);
const product="app.mementa.listener.monthly",bundle="app.mementa.recorder";
const encode=obj=>Buffer.from(JSON.stringify(obj)).toString("base64url");
const unpack=str=>JSON.parse(Buffer.from(str,"base64url").toString());
const wrap=obj=>encode({alg:"ES256",kid:"fixture"})+"."+encode(obj)+".AQ";
const signed=(id,accountToken,environment="Production",extra={})=>({environment,bundleId:bundle,productId:product,type:"Auto-Renewable Subscription",inAppOwnershipType:"PURCHASED",
  originalTransactionId:id,transactionId:id,appAccountToken:accountToken,expiresDate:Date.now()+3600000,...extra});
const paths=[], servers=[];
globalThis.fetch=async (url,opts)=>{
  const u=new URL(url);assert(["api.storekit.apple.com","api.storekit-sandbox.apple.com"].includes(u.hostname));
  paths.push(u.pathname);servers.push(u.hostname);
  assert.equal(u.protocol,"https:");assert.equal(opts.redirect,"manual");
  const jwt=opts.headers.Authorization.slice("Bearer ".length).split(".");
  assert.deepEqual(unpack(jwt[0]),{alg:"ES256",kid:env.STOREKIT_KEY_ID,typ:"JWT"});
  const c=unpack(jwt[1]);assert.equal(c.iss,env.STOREKIT_ISSUER_ID);assert.equal(c.bid,bundle);assert.equal(c.aud,"appstoreconnect-v1");assert.equal(c.exp-c.iat,300);
  assert(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},key.publicKey,Buffer.from(jwt[2],"base64url"),new TextEncoder().encode(jwt[0]+"."+jwt[1])));
  const match=/^\/inApps\/v1\/(transactions|subscriptions)\/(\d+)$/.exec(u.pathname);assert(match);
  const f=fixtures.get(match[2]);if(!f || (f.sandboxOnly && u.hostname!=="api.storekit-sandbox.apple.com"))return Response.json({}, {status:404});if(f.down)return Response.json({}, {status:503});
  return match[1]==="transactions"?Response.json({signedTransactionInfo:wrap(f.tx)}):
    Response.json({environment:f.tx.environment,bundleId:f.tx.bundleId,data:[{lastTransactions:[{originalTransactionId:f.tx.originalTransactionId,
      status:f.status??1,signedTransactionInfo:wrap(f.current||f.tx),signedRenewalInfo:f.renewal&&wrap(f.renewal)}]}]});
};
const buy=(who,id,extra={})=>api(who,"/api/entitlement/storekit","POST",{transactionID:id,...extra});
assert.equal((await buy("alice",{})).status,400);
assert.equal((await buy("alice","123",{hasFullAccess:true,pilot:true})).status,422);
for(const [id,override] of Object.entries({"11":{productId:"other"},"12":{appAccountToken:(await plan("bob")).appAccountToken},"13":{environment:"Sandbox"},
  "14":{bundleId:"other"},"15":{inAppOwnershipType:"FAMILY_SHARED"}})) {
  fixtures.set(id,{tx:signed(id,token,"Production",override)});assert.equal((await buy("alice",id)).status,403);
}
const id="20260001",f={tx:signed(id,token)};fixtures.set(id,f);
assert.equal((await (await buy("alice",id)).json()).source,"subscription");
assert.equal((await (await buy("alice",id)).json()).hasFullAccess,true);
assert.equal((await get("alice",older)).versions.pl.text,"Fixture translation");
assert.equal((await api("alice",older+"/audio","HEAD")).status,200);
assert.equal((await buy("bob",id)).status,403);assert.equal((await plan("bob")).source,"free");
assert(servers.every(h=>h==="api.storekit.apple.com"));
const stale=()=>db.prepare("UPDATE store_subscriptions SET verified_at=verified_at-960000 WHERE original_id=?").run(id);
stale();f.status=5;assert.equal((await plan("alice")).hasFullAccess,false);
f.status=1;f.current={...f.tx,expiresDate:Date.now()-30};assert.equal((await (await buy("alice",id)).json()).source,"free");
f.status=4;f.renewal={productId:product,environment:"Production",originalTransactionId:id,gracePeriodExpiresDate:Date.now()+300000};assert.equal((await (await buy("alice",id)).json()).source,"subscription");
f.status=1;f.current={...f.tx,revocationDate:Date.now()};assert.equal((await (await buy("alice",id)).json()).source,"free");
f.current=f.tx;await buy("alice",id);stale();f.down=true;assert.equal((await plan("alice")).hasFullAccess,false);
assert.equal((await get("alice",list+"/"+latest)).isLocked,false);
f.down=false;assert.equal((await plan("alice")).hasFullAccess,true);
const rid="5667",rt=(await plan("review")).appAccountToken;fixtures.set(rid,{tx:signed(rid,rt,"Sandbox"),sandboxOnly:true});
assert.equal((await buy("review",rid,{familyID:family})).status,422);
assert.equal((await buy("review",rid,{familyID:reviewFamily})).status,200);
assert.equal(servers.at(-1),"api.storekit-sandbox.apple.com");
const demoPlan=()=>get("review","/api/entitlement?familyID="+reviewFamily);
assert.equal((await demoPlan()).scope,"demo");assert.equal((await demoPlan()).source,"subscription");
assert.equal((await plan("review")).hasFullAccess,false);
assert.equal((await get("review","/api/entitlement?familyID="+family)).hasFullAccess,false);
assert.equal((await api("review",library(reviewFamily)+"/"+reviewOld+"/audio","HEAD")).status,200);
assert.equal((await api("review",older+"/audio","HEAD")).status,402);
assert.equal((await api("review",older+"/versions","POST",{target:"en"})).status,402);
assert.equal((await get("review",list+"?q=favourite")).memories.length,0);
assert.equal((await (await buy("review",rid,{familyID:reviewFamily})).json()).scope,"demo");
assert.equal((await api("bob",library(reviewFamily))).status,404);
await api("bob","/api/demo","POST",{});
assert.equal((await buy("bob",rid,{familyID:reviewFamily})).status,403);
assert.equal((await api("bob",library(reviewFamily)+"/"+reviewOld)).status,402);
// A distinct production receipt unlocks both the real and the demo space for the same account.
const productionID="20260002";fixtures.set(productionID,{tx:signed(productionID,rt)});
assert.equal((await (await buy("review",productionID,{familyID:reviewFamily})).json()).scope,"account");
assert.equal((await api("review",older)).status,200);
fixtures.get(productionID).status=5;await buy("review",productionID);
assert.equal((await api("review",older)).status,402);assert.equal((await demoPlan()).scope,"demo");
// Simulate erased billing state and a new login with the same trusted Apple subject.
db.prepare("DELETE FROM listener_billing WHERE account=?").run("apple:review");
assert.equal((await demoPlan()).hasFullAccess,false);
assert.equal((await demoPlan()).appAccountToken,rt);
assert.equal((await (await buy("review",rid,{familyID:reviewFamily})).json()).scope,"demo");
assert.equal((await api("review",older)).status,402);
// Existing pilot members can also use the first-time purchase flow in the synthetic family.
await api("pilot","/api/demo","POST",{});
const pilotDemo=()=>get("pilot","/api/entitlement?familyID="+reviewFamily);
assert.equal((await plan("pilot")).source,"pilot");
assert.equal((await get("pilot","/api/entitlement?familyID="+family)).source,"pilot");
assert.equal((await pilotDemo()).hasFullAccess,false);
assert.deepEqual((await get("pilot",library(reviewFamily))).memories.map(r=>r.isLocked),[false,true]);
assert.equal((await api("pilot",freeSample)).status,200);
assert.equal((await api("pilot",library(reviewFamily)+"/"+reviewOld)).status,402);
assert.equal((await api("pilot",library(reviewFamily)+"/"+reviewOld+"/audio","HEAD")).status,402);
assert.equal((await api("pilot",library(reviewFamily)+"/"+reviewOld+"/versions","POST",{target:"pl"})).status,402);
assert.equal((await api("pilot",older)).status,200);
const pid="9876123";fixtures.set(pid,{tx:signed(pid,(await plan("pilot")).appAccountToken,"Sandbox"),sandboxOnly:true});
assert.equal((await (await buy("pilot",pid,{familyID:reviewFamily})).json()).scope,"demo");
assert.equal((await pilotDemo()).source,"subscription");
assert.equal((await api("pilot",library(reviewFamily)+"/"+reviewOld+"/audio","HEAD")).status,200);
assert.equal((await get("pilot","/api/entitlement?familyID="+family)).source,"pilot");
assert.equal(db.prepare("SELECT COUNT(*) n FROM pilot_access").get().n,1);
console.log("Passed pilot snapshot, per-space recording locks, trash/search, Apple assertions, restore, renewal, expiry, grace, refund, outage, open synthetic demo, English translation and scoped sandbox/production coexistence tests.");
