import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import worker from '../dist/server/index.js';
const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');db.exec(await readFile('drizzle/0000_family_archives.sql','utf8'));db.exec(await readFile('drizzle/0002_apple_sessions.sql','utf8'));db.exec(await readFile('drizzle/0001_family_erasure.sql','utf8'));db.exec(await readFile('drizzle/0004_listener_recordings.sql','utf8'));db.exec(await readFile('drizzle/0005_personal_tags.sql','utf8'));db.exec(await readFile('drizzle/0007_listener_entitlements.sql','utf8'));db.exec(await readFile('drizzle/0009_single_use_invites.sql','utf8'));
class Stmt {
  constructor(sql,args=[]){this.sql=sql;this.args=args;}
  bind(...args){return new Stmt(this.sql,args);}
  first(){return db.prepare(this.sql).get(...this.args);}
  all(){return {results:db.prepare(this.sql).all(...this.args)};}
  run(){return {meta:db.prepare(this.sql).run(...this.args)};}
}
const objs=new Map();
const env={DB:{prepare:s=>new Stmt(s),batch:async ss=>{db.exec('BEGIN');try{const rows=ss.map(s=>/^SELECT/i.test(s.sql.trim())?s.all():s.run());db.exec('COMMIT');return rows;}catch(e){db.exec('ROLLBACK');throw e;}}},BUCKET:{
  put:async(k,stream)=>{const bytes=new Uint8Array(await new Response(stream).arrayBuffer());objs.set(k,bytes);return {size:bytes.length};},
  get:async(k,opt)=>{const b=objs.get(k);return b?{body:opt?b.slice(opt.range.offset,opt.range.offset+opt.range.length):b}:null;},
  list:async({prefix})=>({objects:[...objs.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key})),truncated:false}),
  delete:async k=>{for(const name of Array.isArray(k)?k:[k])objs.delete(name);}
}};
globalThis.FixedLengthStream=class extends TransformStream { constructor(){super();} };
crypto.DigestStream=class extends WritableStream {constructor(){const chunks=[];let resolve;const completion=new Promise(r=>resolve=r);super({write:c=>chunks.push(c),close:()=>resolve(Uint8Array.from(createHash('sha256').update(Buffer.concat(chunks)).digest()).buffer)});this.digest=completion;}};
const site='https://mementa.example';
const keyA=randomBytes(32).toString('base64url'),keyB=randomBytes(32).toString('base64url');
const device=k=>({Authorization:'Bearer '+k});
const user=k=>({'oai-authenticated-user-id':k,'oai-authenticated-user-email':k+'@example.test',Origin:site,'X-Mementa-Action':'portal'});
async function request(path,method='GET',headers={},data) {const json=data!==undefined&&!Buffer.isBuffer(data);const req=new Request(site+path,{method,headers:{...headers,...json&&{'Content-Type':'application/json'}},body:json?JSON.stringify(data):data});return worker.fetch(req,env,{});}
async function call(path,method,h,data,status=200){const r=await request(path,method,h,data);const v=await r.json();assert.equal(r.status,status,JSON.stringify(v));return v;}
assert.equal((await request('/')).status,200);await call('/api/session','GET',{},undefined,401);
assert.deepEqual((await call('/api/session','GET',user('first-time'))).families,[]);
const a=await call('/v1/storytellers','POST',device(keyA),{familyName:'First family'});const b=await call('/v1/storytellers','POST',device(keyB),{familyName:'Second family'});assert.notEqual(a.familyID,b.familyID);
assert.equal((await call('/v1/storytellers','POST',device(keyA),{})).familyID,a.familyID);
const issued=await call('/v1/storytellers/code','POST',device(keyA),{code:'012345'});
assert(Math.abs(Date.parse(issued.expiresAt)-Date.now()-30*60*1000)<2000);
await call('/v1/storytellers/code','POST',device(keyB),{code:'012345'},409);
const contestants=['listener1','listener2'];
const compete=await Promise.all(contestants.map(u=>request('/api/redeem','POST',user(u),{code:'012345'})));
assert.deepEqual(compete.map(r=>r.status).sort(),[200,403]);
const winner=contestants[compete.findIndex(r=>r.ok)],other=contestants.find(u=>u!==winner);
assert.equal((await call('/v1/storytellers/listeners','GET',device(keyA))).listeners.length,1);
const retry=()=>call('/api/redeem','POST',user(winner),{code:'012345'});
assert.equal((await retry()).familyID,a.familyID);
await call('/v1/storytellers/code','POST',device(keyA),{code:'012345'},409);
await call('/v1/storytellers/code','POST',device(keyB),{code:'012345'},409);
await call('/v1/storytellers/code','POST',device(keyA),{code:'456789'});
assert.equal((await retry()).familyID,a.familyID);
const same=await Promise.all([1,2].map(()=>call('/api/redeem','POST',user(other),{code:'456789'})));
assert(same.every(r=>r.familyID===a.familyID));
await call('/api/redeem','POST',user(other),{code:'012345'},403);
await call('/api/redeem','POST',user(winner),{code:'456789'},403);
assert.deepEqual((await call('/api/session','GET',user('listener1'))).families,[{id:a.familyID,name:'First family'}]);
assert.equal((await call('/v1/storytellers/listeners','GET',device(keyA))).listeners.length,2);
await call('/api/redeem','POST',{...user('evil'),Origin:'https://other.example'},{code:'012345'},403);
const id=crypto.randomUUID(),bytes=Buffer.from('Synthetic audio for the private contract test.'),fp=createHash('sha256').update(bytes).digest('hex');
const meta={id,title:'A synthetic story',duration:8,tags:['Family'],created:'2026-12-15T12:00:00Z'};
await call('/v1/memories/'+id,'PUT',{...device(keyA),'Content-Length':String(bytes.length),'X-Mementa-Metadata':Buffer.from(JSON.stringify(meta)).toString('base64')},bytes);
const base='/api/families/'+a.familyID+'/memories';
await call(base,'GET',user('unrelated'),undefined,404);
assert.equal((await call(base,'GET',user('listener2'))).memories.length,1);
await call('/v1/memories/'+id+'/text','POST',device(keyB),{fingerprint:fp,language:'en',text:'Wrong tenant'},404);
await call('/v1/memories/'+id+'/text','POST',device(keyA),{fingerprint:fp,language:'en',text:'A synthetic story about the seaside.'});
const ranged=await request(base+'/'+id+'/audio','GET',{...user('listener1'),Range:'bytes=0-3'});assert.equal(ranged.status,206);assert.equal(await ranged.text(),'Synt');
await call(base+'/'+id+'/versions','POST',user('listener1'),{target:'pl'},202);
const polled=await call('/v1/transcripts','POST',device(keyA),{recordings:{[id]:fp}});assert.equal(polled.recordings[id].pl.state,'requested');
await call('/v1/memories/'+id+'/text','POST',device(keyA),{fingerprint:fp,target:'pl',language:'pl',text:'Opowieść o morzu.'});
assert.equal((await call(base+'/'+id,'GET',user('listener2'))).versions.pl.text,'Opowieść o morzu.');
const first=user("listener1"), second=user("listener2"), recording=base+"/"+id;
const tagURL=recording+"/tags";
const change=(who,tag,action="add",status=200)=>call(tagURL,"POST",who,{tag,action},status);
assert.deepEqual((await call(base,"GET",first)).memories[0].personalTags,[]);
assert.deepEqual((await change(first,"  Café  ")).personalTags,["Café"]);
assert.deepEqual((await change(first,"CAFE\u0301")).personalTags,["Café"]);
const literal="<i>My own tag</i>";
await Promise.all([change(first,literal),change(first,"Other private tag")]);
assert.deepEqual((await call(recording,"GET",first)).personalTags,["Café",literal,"Other private tag"]);
assert.deepEqual((await call(recording,"GET",second)).personalTags,[]);
assert.deepEqual((await call(recording,"GET",first)).tags,["Family"]);
assert.equal((await call(base+"?q="+encodeURIComponent("OWN TAG"),"GET",first)).memories.length,1);
assert.equal((await call(base+"?q="+encodeURIComponent("OWN TAG"),"GET",second)).memories.length,0);
assert.equal((await call(base+"?q="+encodeURIComponent("CAFÉ"),"GET",first)).memories.length,1);
await change(second,"Separate tag");
assert.deepEqual((await change(first,"café","remove")).personalTags,[literal,"Other private tag"]);
assert.deepEqual((await change(first,"Café","remove")).personalTags,[literal,"Other private tag"]);
await change(first,"  ","add",400);await change(first,"é".repeat(61),"add",400);
await change(first,"unexpected","wrong",400);await change(user("unrelated"),"foreign","add",404);
await change({...first,Origin:"https://else.example"},"foreign","add",403);
const results=await Promise.all(Array.from({length:32},(_,i)=>request(tagURL,"POST",first,{tag:"Limit "+i,action:"add"})));
assert.equal(results.filter(r=>r.status===200).length,30);assert.equal(results.filter(r=>r.status===409).length,2);
assert.equal((await change(first,literal)).personalTags.length,32);
assert.deepEqual((await call(recording,"GET",second)).personalTags,["Separate tag"]);
assert.deepEqual(JSON.parse(db.prepare("SELECT metadata FROM memories WHERE family=? AND id=?").get(a.familyID,id).metadata).tags,["Family"]);
assert.equal((await call(base,"GET",first)).memories[0].isNew,true);
await call(recording+"/seen","POST",first);
assert.equal((await call(base,"GET",first)).memories[0].isNew,false);
assert.equal((await call(base,"GET",second)).memories[0].isNew,true);
await call(recording+"/visibility","POST",user("unrelated"),{deleted:true},404);
await call(recording+"/visibility","POST",first,{deleted:"false"},400);
await call(recording+"/visibility","POST",{...first,Origin:"https://else.example"},{deleted:true},403);
await call(recording+"/visibility","POST",first,{deleted:true});
assert.equal((await call(base,"GET",first)).memories.length,0);
assert.equal((await call(base+"?deleted=1","GET",first)).memories[0].id,id);
assert.equal((await call(base+"?deleted=1","GET",second)).memories.length,0);
assert.equal((await call(base,"GET",second)).memories[0].id,id);
assert.equal((await call(base+"?deleted=1&q="+encodeURIComponent(literal),"GET",first)).memories[0].personalTags.length,32);
await call(recording+"/visibility","POST",first,{deleted:false});
assert.equal((await call(base,"GET",first)).memories[0].personalTags.length,32);
assert.equal((await call(base,"GET",first)).memories[0].isNew,false);

const headers=(key, details)=>({...device(key),"Content-Length":String(bytes.length),"X-Mementa-Metadata":Buffer.from(JSON.stringify(details)).toString("base64")});
const path="/v1/memories/"+id;
await call(path,"PUT",headers(keyB,meta),bytes); // Both families can use the same UUID.
await call(path,"DELETE",first,undefined,401);
const deleteAudio=env.BUCKET.delete;
env.BUCKET.delete=async()=>{throw Error("Simulated unavailable storage")};
await call(path,"DELETE",device(keyA),undefined,503);
await call(recording,"GET",second,undefined,404);
env.BUCKET.delete=deleteAudio;
await call(path,"DELETE",device(keyA));
await call(path,"DELETE",device(keyA));
assert.equal(objs.size,1);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM personal_tags WHERE family=?").get(a.familyID).n,0);
assert.equal((await call(base+"?deleted=1","GET",first)).memories.length,0);
assert.equal(db.prepare("SELECT count(*) AS n FROM listener_recordings WHERE family=?").get(a.familyID).n,0);
assert.equal(db.prepare("SELECT count(*) AS n FROM versions WHERE family=?").get(a.familyID).n,0);
await call(path,"PUT",headers(keyA,meta),bytes,410);
await call(path+"/text","POST",device(keyA),{fingerprint:fp,language:"en",text:"Late upload"},404);
await call(path,"PUT",headers(keyB,meta),bytes);
await call(path,"DELETE",device(keyB));

const raced=crypto.randomUUID(),racedPath="/v1/memories/"+raced;
let entered,allowFinish;
const started=new Promise(resolve=>entered=resolve),resume=new Promise(resolve=>allowFinish=resolve);
const put=env.BUCKET.put;
env.BUCKET.put=async(...args)=>{const stored=await put(...args);entered();await resume;return stored;};
const late=call(racedPath,"PUT",headers(keyA,{...meta,id:raced}),bytes,410);
await started;
await call(racedPath,"DELETE",device(keyA));
allowFinish();await late;env.BUCKET.put=put;
assert.equal(objs.size,0);
await call(base+"/"+raced,"GET",second,undefined,404);
const additional=crypto.randomUUID();
await call("/v1/memories/"+additional,"PUT",headers(keyA,{...meta,id:additional}),bytes);
await call(base+"/"+additional+"/tags","POST",first,{tag:"Revoked tag",action:"add"});
await call(base+"/"+additional+"/tags","POST",second,{tag:"Retained tag",action:"add"});
const listeners=(await call('/v1/storytellers/listeners','GET',device(keyA))).listeners;
await call('/v1/storytellers/listeners/'+listeners.find(x=>x.name.startsWith('listener1')).id,'DELETE',device(keyA));
assert.deepEqual(db.prepare("SELECT tag FROM personal_tags WHERE memory=?").all(additional).map(r=>r.tag),["Retained tag"]);
await call(base,'GET',user('listener1'),undefined,404);await call('/api/redeem','POST',user('listener1'),{code:'012345'},403);
await call(base,'GET',user('listener2'));await call('/v1/storytellers/code','POST',device(keyA),{code:'778899'});
db.prepare('UPDATE codes SET expires=0').run();await call('/api/redeem','POST',user('new'),{code:'778899'},403);
for(let i=0;i<5;i++)await call('/api/redeem','POST',user('new'),{code:'123456'},403);
await call('/api/redeem','POST',user('new'),{code:'123456'},429);
await call('/v1/storytellers','DELETE',device(keyA));assert.equal(objs.size,0);await call(base,'GET',user('listener2'),undefined,404);
console.log('Passed isolated Worker tests for family isolation, atomic single-use codes, competing accounts, idempotent retry, code rotation, collisions, expiry, CSRF, revocation, rate limiting, range playback, transcript sync, listener-specific seen/trash/restore, family-scoped deletion, storage retry and concurrent upload deletion, private tags, full-archive tag search, atomic caps and membership cascades.');
