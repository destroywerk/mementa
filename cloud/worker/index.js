const utf8 = new TextEncoder();
const targets = new Set(["en","es","fr","de","pl"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hex = buffer => [...new Uint8Array(buffer)].map(i => i.toString(16).padStart(2,"0")).join("");
const hash = async value => hex(await crypto.subtle.digest("SHA-256",utf8.encode(value)));
const now = () => Math.floor(Date.now()/1000);
const common = {"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","X-Frame-Options":"DENY"};
const answer = (body={},status=200) => Response.json(body,{status,headers:common});
class Problem extends Error {
  constructor(status,message) {super(message);this.status=status;}
}
function requireValue(condition,status,message) {if (!condition) throw new Problem(status,message);}
async function body(request,limit=8192) {
  requireValue(request.headers.get("Content-Type")?.includes("application/json"),415,"Send JSON.");
  const reader=request.body?.getReader(); requireValue(reader,400,"Missing request.");
  const decoder=new TextDecoder(); let length=0, str="";
  for (;;) {
    const {done,value}=await reader.read(); if(done) break;
    length+=value.length; if(length>limit){await reader.cancel(); throw new Problem(413,"Request is too large.");}
    str+=decoder.decode(value,{stream:true});
  }
  try {const data=JSON.parse(str+decoder.decode());if(!data || Array.isArray(data)||typeof data!=="object")throw Error();return data;}
  catch {throw new Problem(400,"Invalid request.");}
}
function deviceSecret(request) {
  const match=/^Bearer ([a-zA-Z0-9_-]{43,128})$/.exec(request.headers.get("Authorization")||"");
  requireValue(match,401,"Connect this iPhone to its space."); return match[1];
}
async function limit(db,action,key,max,seconds) {
  const stamp=now(), slot=Math.floor(stamp/seconds), id=action+":"+await hash(key)+":"+slot;
  const row=await db.prepare("INSERT INTO limits VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 WHERE count<? RETURNING count").bind(id,(slot+1)*seconds,max).first();
  requireValue(row,429,"Please try again later.");
  if(Math.random()<0.02) await db.prepare("DELETE FROM limits WHERE expires < ?").bind(stamp).run();
}
function callerIP(req) {return req.headers.get("CF-Connecting-IP") || "unknown";}
async function storyteller(req,db) {
  const row=await db.prepare("SELECT id,name,deleting FROM families WHERE device_hash=?").bind(await hash(deviceSecret(req))).first();
  requireValue(row,401,"Connect this iPhone to its space.");return row;
}
function memberAction(req) {
  requireValue(req.headers.get("Origin")===new URL(req.url).origin && req.headers.get("X-Mementa-Action")==="portal",403,"Use the family website for this action.");
}
// Sweep the private prefix on every retry, even after the SQL rows have been removed.
async function removeAudio(bucket, prefix) {
  let cursor;
  do {
    const page = await bucket.list({prefix, cursor, limit:100});
    if (page.objects.length) await bucket.delete(page.objects.map(object => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

async function removeRecording(env, family, id) {
  const db = env.DB;
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO deleted_recordings (family,memory) VALUES (?,?)").bind(family,id),
    db.prepare("DELETE FROM versions WHERE family=? AND memory=?").bind(family,id),
    db.prepare("DELETE FROM memories WHERE family=? AND id=?").bind(family,id)
  ]);
  await removeAudio(env.BUCKET, family+"/"+id+"/");
  return answer();
}

async function deviceRoutes(req,env,url,ctx) {
  const db=env.DB,p=url.pathname,m=req.method,ip=callerIP(req);
  if(m==="POST" && p==="/v1/storytellers") {
    const secret=await hash(deviceSecret(req)), input=await body(req);
    let row=await db.prepare("SELECT id,name,deleting FROM families WHERE device_hash=?").bind(secret).first();
    if(!row) {
      await limit(db,"register",ip,8,86400);
      const name=typeof input.familyName==="string" && input.familyName.trim()?input.familyName.trim().slice(0,90):"My family";
      await db.prepare("INSERT OR IGNORE INTO families(id,device_hash,name) SELECT ?,?,? WHERE (SELECT COUNT(*) FROM families WHERE id<>?)<100").bind(crypto.randomUUID(),secret,name,demoFamilyID).run();
      row=await db.prepare("SELECT id,name,deleting FROM families WHERE device_hash=?").bind(secret).first();
      requireValue(row,429,"The family pilot is full.");
    }
    requireValue(!row.deleting,409,"Space removal is in progress.");return answer({familyID:row.id,familyName:row.name});
  }
  const family=await storyteller(req,db), fid=family.id;
  if(m==="DELETE" && p==="/v1/storytellers") {
    await db.prepare("UPDATE families SET deleting=1 WHERE id=?").bind(fid).run();
    await removeAudio(env.BUCKET, fid+"/");
    await db.batch(["versions","memories","codes","listeners","families"].map(t=>db.prepare("DELETE FROM "+t+" WHERE "+(t==="families"?"id":"family")+"=?").bind(fid)));
    return answer();
  }
  requireValue(!family.deleting,409,"Space removal is in progress.");
  if(m==="POST" && p==="/v1/storytellers/code") {
    const {code}=await body(req);requireValue(typeof code==="string"&&/^\d{6}$/.test(code),400,"Choose six digits.");
    await limit(db,"issue",fid,30,600);
    const expiry=now()+30*60;
    try {
      await db.batch([
        db.prepare("DELETE FROM invite_redemptions WHERE expires<=unixepoch()"),
        db.prepare("DELETE FROM codes WHERE expires<=unixepoch() OR family=?").bind(fid),
        db.prepare("INSERT INTO codes(code_hash,family,expires) VALUES (?,?,?)").bind(await hash(code),fid,expiry)
      ]);
    } catch (e) {if(/UNIQUE|invite already redeemed/i.test(e.message))throw new Problem(409,"Generate another code.");throw e;}
    return answer({code,expiresAt:new Date(expiry*1000).toISOString().replace(".000Z","Z")});
  }
  if(m==="GET" && p==="/v1/storytellers/listeners") {
    const result=await db.prepare("SELECT id,name FROM listeners WHERE family=? ORDER BY name,id").bind(fid).all();return answer({listeners:result.results});
  }
  if(m==="DELETE" && p.startsWith("/v1/storytellers/listeners/")) {
    const id=p.split("/").pop();requireValue(uuid.test(id),404,"Unknown listener.");
    await db.batch([db.prepare("DELETE FROM listeners WHERE family=? AND id=?").bind(fid,id),db.prepare("DELETE FROM codes WHERE family=?").bind(fid)]);return answer();
  }
  if(m==="POST" && p==="/v1/transcripts") {
    const {recordings,known={}}=await body(req,24576); requireValue(recordings && typeof recordings==="object" && !Array.isArray(recordings)&&Object.keys(recordings).length<=64,400,"Invalid recordings.");
    const result={};
    for(const [id,fp] of Object.entries(recordings)) {
      requireValue(uuid.test(id)&&typeof fp==="string"&&/^[a-f0-9]{64}$/.test(fp),400,"Invalid recording.");
      const rows=await db.prepare("SELECT v.target,v.state,v.language,v.text,v.title FROM versions v JOIN memories m ON m.family=v.family AND m.id=v.memory AND m.fingerprint=v.fingerprint WHERE v.family=? AND v.memory=? AND v.fingerprint=?").bind(fid,id.toLowerCase(),fp).all();
      if(!rows.results.length)continue;
      result[id]={}; for(const v of rows.results) {
        const ready=v.state==="ready"&&!(Array.isArray(known?.[id])&&known[id].includes(v.target));
        result[id][v.target]=ready?{state:v.state,language:v.language,text:v.text,suggestedTitle:v.title}:{state:v.state};
      }
    }
    return answer({recordings:result});
  }
  const match=/^\/v1\/memories\/([^/]+)(?:\/(text|versions))?$/.exec(p);
  requireValue(match && uuid.test(match[1]),404,"Unknown recording.");const id=match[1].toLowerCase();
  if(m==="DELETE" && !match[2]) return removeRecording(env,fid,id);
  if(m==="PUT" && !match[2]) return upload(req,env,fid,id,ctx);
  requireValue(m==="POST" && match[2],404,"Unknown recording action.");
  const input=await body(req,300000);const mem=await db.prepare("SELECT fingerprint FROM memories WHERE family=? AND id=?").bind(fid,id).first();
  requireValue(mem && mem.fingerprint===input.fingerprint,404,"Recording has not synced.");
  const target=input.target || "original";requireValue(target==="original"||targets.has(target),400,"Unsupported translation language.");
  if(match[2]==="versions") {await requestVersion(db,fid,id,mem.fingerprint,target);return answer({},202);}
  requireValue(typeof input.text==="string" && input.text.trim() && input.text.length<=200000,400,"Invalid transcript text.");
  requireValue(typeof input.language==="string" && /^[a-z]{2,3}([_-][a-zA-Z]{2,8})*$/.test(input.language),400,"Invalid transcript language.");
  requireValue(target==="original" || input.language.split(/[-_]/)[0]===target,400,"Translation language does not match.");
  const title=target==="original" && typeof input.suggestedTitle==="string"?input.suggestedTitle.trim().slice(0,140):null;
  const write=await db.prepare("INSERT INTO versions SELECT family,id,fingerprint,?,'ready',?,?,? FROM memories WHERE family=? AND id=? AND fingerprint=? ON CONFLICT(family,memory,fingerprint,target) DO UPDATE SET state='ready',language=excluded.language,text=excluded.text,title=excluded.title").bind(target,input.language,input.text.trim(),title,fid,id,mem.fingerprint).run();
  requireValue(write.meta.changes===1,404,"Recording has not synced.");
  return answer();
}
async function requestVersion(db,fid,id,fp,target) {
  requireValue(target==="original"||targets.has(target),400,"Unsupported translation language.");
  if(target!=="original") {
    const original=await db.prepare("SELECT state FROM versions WHERE family=? AND memory=? AND fingerprint=? AND target='original'").bind(fid,id,fp).first();
    requireValue(original?.state==="ready",409,"Wait for the original transcript.");
  }
  await db.prepare("INSERT OR IGNORE INTO versions SELECT family,id,fingerprint,?,?,NULL,NULL,NULL FROM memories WHERE family=? AND id=? AND fingerprint=?").bind(target,target==="original"?"awaiting-device":"requested",fid,id,fp).run();
}
async function upload(req,env,fid,id,ctx) {
  const db=env.DB, size=Number(req.headers.get("Content-Length")), encoded=req.headers.get("X-Mementa-Metadata")||"";
  requireValue(Number.isSafeInteger(size)&&size>0&&size<=64*1024*1024 && req.body,413,"A pilot recording can be up to 64 MB.");
  requireValue(encoded.length<=16000,400,"Recording metadata is too large.");let meta;
  try {meta=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))));} catch {throw new Problem(400,"Invalid recording metadata.");}
  requireValue(meta&&String(meta.id).toLowerCase()===id&&Number.isFinite(meta.duration)&&meta.duration>=0&&typeof meta.created==="string"&&Number.isFinite(Date.parse(meta.created))&&Array.isArray(meta.tags)&&meta.tags.length<=100&&meta.tags.every(t=>typeof t==="string"&&t.length<=120)&&(meta.title==null || typeof meta.title==="string"&&meta.title.length<=500),400,"Invalid recording metadata.");
  meta={id,title:meta.title||null,tags:meta.tags,created:meta.created,duration:meta.duration};
  const deleted = () => db.prepare("SELECT 1 FROM deleted_recordings WHERE family=? AND memory=?").bind(fid,id).first();
  requireValue(!await deleted(),410,"The storyteller deleted this recording.");
  const existing=await db.prepare("SELECT object_key,fingerprint,bytes FROM memories WHERE family=? AND id=?").bind(fid,id).first();
  await limit(db,"upload",fid,240,3600);
  const used=await db.prepare("SELECT SUM(bytes) AS used FROM memories WHERE family=?").bind(fid).first();
  requireValue(Number(used.used||0)+size-Number(existing?.bytes||0)<=64*1024*1024,413,"Your family’s pilot storage is full.");
  const object=fid+"/"+id+"/"+crypto.randomUUID(), [toR2,toDigest]=req.body.tee();
  const digest=new crypto.DigestStream("SHA-256");
  const fixed=new FixedLengthStream(size);
  const [stored,,,fp]=await Promise.all([env.BUCKET.put(object,fixed.readable,{httpMetadata:{contentType:"audio/mp4"}}),toR2.pipeTo(fixed.writable),toDigest.pipeTo(digest),digest.digest.then(hex)]);
  try {
    requireValue(stored.size===size,400,"Transfer was interrupted.");
    const keep=existing?.fingerprint===fp?existing.object_key:object;
    const capacity="(SELECT COALESCE(SUM(bytes),0) FROM memories WHERE family=? AND id<>?)+?<=67108864 AND EXISTS(SELECT 1 FROM families WHERE id=? AND deleting=0) AND NOT EXISTS(SELECT 1 FROM deleted_recordings WHERE family=? AND memory=?)";
    const sql=existing?
      "UPDATE memories SET metadata=?,fingerprint=?,object_key=?,bytes=? WHERE family=? AND id=? AND object_key=? AND "+capacity:
      "INSERT OR IGNORE INTO memories(metadata,fingerprint,object_key,bytes,family,id) SELECT ?,?,?,?,?,? WHERE "+capacity;
    const args=[JSON.stringify(meta),fp,keep,size,fid,id];if(existing)args.push(existing.object_key);args.push(fid,id,size,fid,fid,id);
    const result=await db.batch([db.prepare(sql).bind(...args), db.prepare("INSERT OR IGNORE INTO versions SELECT family,id,fingerprint,'original','awaiting-device',NULL,NULL,NULL FROM memories WHERE family=? AND id=? AND fingerprint=?").bind(fid,id,fp)]);
    if (!result[0].meta.changes) {
      requireValue(!await deleted(),410,"The storyteller deleted this recording.");
      throw new Problem(409,"The recording changed. Retry upload.");
    }
    if(keep!==object)await env.BUCKET.delete(object);
    else if(existing && existing.object_key!==object)await env.BUCKET.delete(existing.object_key);
  } catch(e) {
    const active=await db.prepare("SELECT object_key FROM memories WHERE family=? AND id=?").bind(fid,id).first();
    if(active?.object_key!==object)await env.BUCKET.delete(object);throw e;
  }
  if (!existing && ctx?.waitUntil && pushConfigured(env))ctx.waitUntil(drainMemoryPush(env));
  return answer();
}
// The outer recording is aliased as m. Bind the authenticated membership for each query.
const personalTagsColumn = `(SELECT json_group_array(tag) FROM
  (SELECT tag FROM personal_tags WHERE listener=? AND family=m.family AND memory=m.id ORDER BY position)) AS personal_tags`;

const personalTagKey = tag => tag.normalize("NFC").toLowerCase().normalize("NFC");

async function changePersonalTag(req, db, listener, family, id) {
  const {action, tag:raw} = await body(req);
  requireValue(action==="add" || action==="remove",400,"Choose add or remove.");
  const tag = typeof raw==="string" ? raw.trim() : "";
  requireValue(tag && Array.from(tag).length<=60,400,"Use a tag with 1 to 60 characters.");
  const key = personalTagKey(tag);
  const add = db.prepare(`INSERT OR IGNORE INTO personal_tags(listener,family,memory,tag_key,tag)
    SELECT l.id,m.family,m.id,?,? FROM memories m JOIN listeners l ON l.family=m.family
    WHERE l.id=? AND m.family=? AND m.id=?
      AND (SELECT COUNT(*) FROM personal_tags WHERE listener=l.id AND family=m.family AND memory=m.id)<32`)
    .bind(key,tag,listener,family,id);
  const remove = db.prepare("DELETE FROM personal_tags WHERE listener=? AND family=? AND memory=? AND tag_key=?")
    .bind(listener,family,id,key);
  const read = db.prepare(`SELECT ${personalTagsColumn} FROM memories m JOIN listeners l ON l.family=m.family
    WHERE l.id=? AND m.family=? AND m.id=?`).bind(listener,listener,family,id);
  const [,snapshot] = await db.batch([action==="add"?add:remove,read]);
  requireValue(snapshot.results.length,404,"Recording is unavailable.");
  const personalTags = JSON.parse(snapshot.results[0].personal_tags);
  if (action==="add") {
    requireValue(personalTags.some(value=>personalTagKey(value)===key),409,
      "You can add up to 32 personal tags to a recording.");
  }
  return answer({personalTags});
}

async function website(req,env,url) {
  const db=env.DB,p=url.pathname,m=req.method;
  const viewer=await identity(req,env);
  if(m!=="GET"&&m!=="HEAD")memberAction(req);
  if(p.startsWith("/api/entitlement") || p==="/api/account")return billingRoutes(req,env,url,viewer);
  if(p==="/api/demo" && m==="POST") {
    await db.prepare("INSERT OR IGNORE INTO listeners(id,family,account,name) SELECT ?,id,?,? FROM families WHERE id=? AND deleting=0")
      .bind(crypto.randomUUID(),viewer.user,viewer.name,demoFamilyID).run();
    const demo=await db.prepare("SELECT f.id AS familyID,f.name AS familyName FROM families f JOIN listeners l ON l.family=f.id WHERE f.id=? AND l.account=? AND f.deleting=0")
      .bind(demoFamilyID,viewer.user).first();
    requireValue(demo,503,"The demo space is temporarily unavailable.");
    return answer({...demo,isDemo:true});
  }
  if(p==="/api/session" && m==="GET") {
    const rows=await db.prepare("SELECT f.id,f.name FROM listeners l JOIN families f ON f.id=l.family WHERE l.account=? AND f.deleting=0 ORDER BY f.name,f.id").bind(viewer.user).all();
    return answer({name:viewer.name,families:rows.results.map(f=>f.id===demoFamilyID?{...f,isDemo:true}:f)});
  }
  if(p==="/api/redeem" && m==="POST") {
    await limit(db,"redeem-account",viewer.user,6,600);await limit(db,"redeem-ip",callerIP(req),24,600);
    const {code}=await body(req);requireValue(typeof code==="string"&&/^\d{6}$/.test(code),400,"Enter the six-digit code from the storyteller’s iPhone.");
    const codeHash=await hash(code);
    // D1 commits membership, receipt and consumption together. A retry reads the same receipt
    // even if another relative has since received a different code.
    const [,,,receipt]=await db.batch([
      db.prepare(`INSERT OR IGNORE INTO listeners(id,family,account,name)
        SELECT ?,c.family,?,? FROM codes c JOIN families f ON f.id=c.family
        WHERE c.code_hash=? AND c.expires>unixepoch() AND f.deleting=0`)
        .bind(crypto.randomUUID(),viewer.user,viewer.name,codeHash),
      db.prepare(`INSERT INTO invite_redemptions(code_hash,listener,expires)
        SELECT c.code_hash,l.id,c.expires FROM codes c JOIN listeners l ON c.family=l.family
        JOIN families f ON f.id=c.family
        WHERE c.code_hash=? AND l.account=? AND c.expires>unixepoch() AND f.deleting=0`)
        .bind(codeHash,viewer.user),
      db.prepare("DELETE FROM codes WHERE code_hash=? AND EXISTS(SELECT 1 FROM invite_redemptions WHERE code_hash=codes.code_hash)").bind(codeHash),
      db.prepare(`SELECT l.family FROM invite_redemptions r JOIN listeners l ON l.id=r.listener
        JOIN families f ON f.id=l.family
        WHERE r.code_hash=? AND r.expires>unixepoch() AND l.account=? AND f.deleting=0`)
        .bind(codeHash,viewer.user)
    ]);
    requireValue(receipt.results.length,403,"Ask the storyteller for a new code. This code may have expired or already been used.");
    return answer({familyID:receipt.results[0].family});
  }
  const match=/^\/api\/families\/([^/]+)\/memories(?:\/([^/]+)(?:\/(audio|versions|visibility|seen|tags))?)?$/.exec(p);
  requireValue(match&&uuid.test(match[1]),404,"Unknown space.");const [,fid,rawID,action]=match;
  const membership=await db.prepare("SELECT l.id FROM listeners l JOIN families f ON f.id=l.family WHERE family=? AND account=? AND f.deleting=0").bind(fid,viewer.user).first();
  requireValue(membership,404,"This space is unavailable.");
  // Rank across the whole space before applying a listener's trash, search or pagination.
  const latest = "(SELECT newest.id FROM memories newest WHERE newest.family=m.family ORDER BY julianday(json_extract(newest.metadata,'$.created')) DESC,newest.id LIMIT 1)";
  if(!rawID&&m==="GET") {
    const access=await entitlement(env,viewer.user,undefined,fid);
    const unlock=access.hasFullAccess?"1":"m.id="+latest;
    const offset=Number(url.searchParams.get("offset")||0);requireValue(Number.isSafeInteger(offset)&&offset>=0,400,"Invalid page.");
    const deleted = url.searchParams.get("deleted") || "0";
    requireValue(deleted==="0" || deleted==="1",400,"Invalid recording filter.");
    const query = (url.searchParams.get("q") || "").trim();
    requireValue(Array.from(query).length<=200,400,"Use a shorter search.");
    const sharedSearch = query.toLowerCase();
    const search = query ? ` AND (
      instr(lower(COALESCE(json_extract(m.metadata,'$.title'),v.title,'')),?)>0
      OR EXISTS(SELECT 1 FROM json_each(m.metadata,'$.tags') WHERE instr(lower(value),?)>0)
      OR ((${unlock}) AND instr(lower(substr(COALESCE(v.text,''),1,800)),?)>0)
      OR EXISTS(SELECT 1 FROM personal_tags WHERE listener=? AND family=m.family AND memory=m.id AND instr(tag_key,?)>0))` : "";
    const searchArgs = query ? [sharedSearch,sharedSearch,sharedSearch,membership.id,personalTagKey(query)] : [];
    const result=await db.prepare(`SELECT m.metadata,v.title,CASE WHEN ${unlock} THEN substr(v.text,1,800) END AS text,(${unlock}) AS unlocked,s.seen,${personalTagsColumn} FROM memories m
      LEFT JOIN versions v ON v.family=m.family AND v.memory=m.id AND v.fingerprint=m.fingerprint AND v.target='original'
      LEFT JOIN listener_recordings s ON s.listener=? AND s.family=m.family AND s.memory=m.id
      WHERE m.family=? AND COALESCE(s.deleted,0)=?${search} ORDER BY julianday(json_extract(m.metadata,'$.created')) DESC,m.id LIMIT 41 OFFSET ?`)
      .bind(membership.id,membership.id,fid,Number(deleted),...searchArgs,offset).all();
    return answer({memories:result.results.slice(0,40).map(r=>{const meta=JSON.parse(r.metadata);return {...meta,isLocked:!r.unlocked,personalTags:JSON.parse(r.personal_tags),isNew:!r.seen,title:meta.title||r.title,excerpt:(r.text||"").slice(0,800)};}),nextOffset:result.results.length>40?offset+40:null});
  }
  requireValue(rawID && uuid.test(rawID),404,"Recording is unavailable.");const id=rawID.toLowerCase();
  const memory=await db.prepare("SELECT m.*,m.id="+latest+" AS newest,s.seen,s.deleted FROM memories m LEFT JOIN listener_recordings s ON s.listener=? AND s.family=m.family AND s.memory=m.id WHERE m.family=? AND m.id=?").bind(membership.id,fid,id).first();
  requireValue(memory,404,"Recording is unavailable.");
  if(m==="POST" && action==="tags")return changePersonalTag(req,db,membership.id,fid,id);
  if (m==="POST" && (action==="visibility" || action==="seen")) {
    const column = action==="seen" ? "seen" : "deleted";
    const value = action==="seen" ? true : (await body(req)).deleted;
    requireValue(typeof value==="boolean",400,"Choose whether to move this recording to deleted recordings.");
    const result = await db.prepare(`INSERT INTO listener_recordings(listener,family,memory,${column})
      SELECT l.id,m.family,m.id,? FROM memories m JOIN listeners l ON l.family=m.family
      WHERE l.id=? AND m.family=? AND m.id=?
      ON CONFLICT(listener,family,memory) DO UPDATE SET ${column}=excluded.${column}`)
      .bind(Number(value),membership.id,fid,id).run();
    requireValue(result.meta.changes===1,404,"Recording is unavailable.");
    return answer();
  }
  if(!memory.newest && !(await entitlement(env,viewer.user,undefined,fid)).hasFullAccess)
    return answer({code:"subscription_required",error:"A Mementa listener subscription unlocks earlier recordings."},402);
  if(action==="audio" && (m==="GET"||m==="HEAD")) {
    let start=0,end=memory.bytes-1,range=req.headers.get("Range");
    if(range) {
      const r=/^bytes=(\d*)-(\d*)$/.exec(range);
      if(!r||(!r[1]&&!r[2])) return new Response(null,{status:416,headers:{...common,"Content-Range":"bytes */"+memory.bytes}});
      if(r[1]) {start=Number(r[1]);if(r[2])end=Math.min(end,Number(r[2]));} else start=Math.max(0,memory.bytes-Number(r[2]));
      if(start>end || start>=memory.bytes) return new Response(null,{status:416,headers:{...common,"Content-Range":"bytes */"+memory.bytes}});
    }
    const headers={...common,"Content-Type":"audio/mp4","Accept-Ranges":"bytes","Content-Length":String(end-start+1)};
    if(range)headers["Content-Range"]="bytes "+start+"-"+end+"/"+memory.bytes;
    if(m==="HEAD")return new Response(null,{status:range?206:200,headers});
    if(fid===demoFamilyID) {
      const encoded=demoAudio[memory.object_key];
      requireValue(encoded,404,"Demo audio unavailable.");
      const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
      return new Response(bytes.slice(start,end+1),{status:range?206:200,headers});
    }
    const object=await env.BUCKET.get(memory.object_key,range?{range:{offset:start,length:end-start+1}}:undefined);
    requireValue(object,404,"Audio unavailable.");return new Response(object.body,{status:range?206:200,headers});
  }
  if(action==="versions"&&m==="POST") {
    const {target}=await body(req);await requestVersion(db,fid,id,memory.fingerprint,target);return answer({state:"requested"},202);
  }
  requireValue(!action&&m==="GET",404,"Unknown recording action.");
  const [versions,tags]=await Promise.all([
    db.prepare("SELECT target,state,text,language,title FROM versions WHERE family=? AND memory=? AND fingerprint=?").bind(fid,id,memory.fingerprint).all(),
    db.prepare("SELECT tag FROM personal_tags WHERE listener=? AND family=? AND memory=? ORDER BY position").bind(membership.id,fid,id).all()
  ]);
  const meta=JSON.parse(memory.metadata);
  return answer({...meta,isLocked:false,personalTags:tags.results.map(row=>row.tag),isNew:!memory.seen,deleted:!!memory.deleted,title:meta.title||versions.results.find(v=>v.target==="original")?.title,versions:Object.fromEntries(versions.results.map(v=>[v.target,v]))});
}
export default {
  async scheduled(_controller,env) { await drainMemoryPush(env); },
  async fetch(req,env,ctx) {
    try {
      const url=new URL(req.url),p=url.pathname;
      if((req.method==="GET"||req.method==="HEAD") && Object.hasOwn(assets,p)) {
        const [type,encoded]=assets[p];
        return new Response(req.method==="HEAD"?null:Uint8Array.from(atob(encoded),c=>c.charCodeAt(0)),{headers:{...common,"Content-Type":type,"Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'; form-action 'self' https://appleid.apple.com; base-uri 'none'; frame-ancestors 'none'","Cache-Control":p==="/"?"no-store":"public,max-age=300"}});
      }
      if(p.startsWith("/auth/"))return await authRoutes(req,env,url);
      if(p.startsWith("/v1/"))return await deviceRoutes(req,env,url,ctx);
      if(p.startsWith("/api/push/devices/"))return await pushRegistration(req,env,url);
      if(p.startsWith("/api/"))return await website(req,env,url);
      return answer({error:"Page not found."},404);
    } catch(e) {return answer({error:e instanceof Problem?e.message:"The space is temporarily unavailable."},e instanceof Problem?e.status:503);}
  }
};
