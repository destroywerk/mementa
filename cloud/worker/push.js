// The APNs topic is the signed listener app's bundle identifier.
const pushTopic = "app.mementa.recorder";
const pushLifetime = 86400;
const apnsHosts = {sandbox:"api.sandbox.push.apple.com", production:"api.push.apple.com"};
const providerTokenCache = new Map();

function providerCredentials(env, environment) {
  const production=environment==="production";
  return {team:env.APNS_TEAM_ID,
    kid:production?env.APNS_KEY_ID:env.APNS_SANDBOX_KEY_ID,
    pem:production?env.APNS_PRIVATE_KEY:env.APNS_SANDBOX_PRIVATE_KEY};
}

function pushConfigured(env, environment) {
  if (!environment) return pushConfigured(env,"production") || pushConfigured(env,"sandbox");
  const {team,kid,pem}=providerCredentials(env,environment);
  return !!(team && kid && pem);
}

async function pushRegistration(req, env, url) {
  const installation = url.pathname.slice("/api/push/devices/".length).toLowerCase();
  requireValue(uuid.test(installation) && (req.method==="PUT" || req.method==="DELETE"),404,"Unknown notification device.");
  const viewer = await identity(req,env);
  memberAction(req);
  const session = await hash(readCookie(req,sessionCookie));
  const db = env.DB;
  if (req.method==="DELETE") {
    await db.prepare("DELETE FROM push_devices WHERE installation=? AND session_hash=?").bind(installation,session).run();
    return answer();
  }
  const input = await body(req,2048);
  requireValue(input.environment==="production" || input.environment==="sandbox",400,"Invalid push environment.");
  requireValue(typeof input.token==="string" && /^(?:[0-9a-fA-F]{2}){16,256}$/.test(input.token),400,"Invalid device token.");
  const token=input.token.toLowerCase(), environment=input.environment;
  requireValue(pushConfigured(env,environment),503,"Push notifications are not configured for this build.");
  await limit(db,"push-register",viewer.user,120,3600);

  // Deleting changed registrations cascades their queued deliveries. A different account
  // can claim this installation only if it also knows its private APNs token.
  try {
    await db.batch([
      db.prepare(`DELETE FROM push_devices WHERE
        ((installation=? AND session_hash IN (SELECT token_hash FROM apple_sessions WHERE account=?))
         OR (environment=? AND token=?))
        AND NOT (installation=? AND session_hash=? AND environment=? AND token=?)`)
        .bind(installation,viewer.user,environment,token,installation,session,environment,token),
      db.prepare(`INSERT INTO push_devices(installation,session_hash,environment,token,registered_ms)
        VALUES (?,?,?,?,?) ON CONFLICT(installation) DO UPDATE SET registered_ms=excluded.registered_ms`)
        .bind(installation,session,environment,token,Date.now())
    ]);
  } catch(error) {
    if (/push session expired/.test(error.message)) throw new Problem(401,"Sign in to register for notifications.");
    if (/push installation in use|push device limit/.test(error.message)) throw new Problem(409,"This device could not register for notifications.");
    throw error;
  }
  return answer();
}

async function apnsProviderToken(env,environment) {
  const {team,kid,pem:privateKey}=providerCredentials(env,environment);
  const stamp=now(), cached=providerTokenCache.get(environment);
  if(cached && cached.team===team && cached.kid===kid && cached.pem===privateKey && stamp-cached.stamp<3000)return cached.pending;
  const pending = signAPNsToken(team,kid,privateKey,stamp);
  providerTokenCache.set(environment,{team,kid,pem:privateKey,stamp,pending});
  try { return await pending; }
  catch(error) {
    if(providerTokenCache.get(environment)?.pending===pending)providerTokenCache.delete(environment);
    throw error;
  }
}
async function signAPNsToken(team,kid,privateKey,stamp) {
  const pem=privateKey.trim().replace(/\\n/g,"\n");
  const match=/^-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----$/.exec(pem);
  if(!match)throw Error("Invalid APNs key configuration");
  const der=Uint8Array.from(atob(match[1].replace(/\s+/g,"")),c=>c.charCodeAt(0));
  const key=await crypto.subtle.importKey("pkcs8",der,{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  const encode=value=>base64url(utf8.encode(JSON.stringify(value)));
  const unsigned=encode({alg:"ES256",kid})+"."+encode({iss:team,iat:stamp});
  const signature=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,utf8.encode(unsigned));
  return unsigned+"."+base64url(signature);
}

async function deliverMemoryPush(env, job, lease) {
  const db=env.DB;
  // Recheck membership and session after claiming, immediately before handing off to Apple.
  const row=await db.prepare(`SELECT j.memory,j.family,j.created,j.attempts,d.installation,d.token,d.environment,d.registered_ms,s.expires
    FROM memory_push_jobs j JOIN push_devices d ON d.installation=j.installation
    JOIN apple_sessions s ON s.token_hash=d.session_hash AND s.expires>unixepoch()
    JOIN listeners l ON l.id=j.listener AND l.family=j.family AND l.account=s.account
    JOIN families f ON f.id=j.family AND f.deleting=0
    LEFT JOIN listener_recordings r ON r.listener=l.id AND r.family=j.family AND r.memory=j.memory
    WHERE j.id=? AND j.lease=? AND COALESCE(r.deleted,0)=0 AND COALESCE(r.seen,0)=0`).bind(job,lease).first();
  const finish=()=>db.prepare("DELETE FROM memory_push_jobs WHERE id=? AND lease=?").bind(job,lease).run();
  if(!row){await finish();return;}

  let retryAfter=0;
  try {
    const authorization=await apnsProviderToken(env,row.environment);
    const response=await fetch("https://"+apnsHosts[row.environment]+"/3/device/"+row.token,{
      method:"POST",redirect:"manual",signal:AbortSignal.timeout(10000),
      headers:{authorization:"bearer "+authorization,"content-type":"application/json","apns-topic":pushTopic,
        "apns-push-type":"alert","apns-priority":"10","apns-collapse-id":job,
        "apns-expiration":String(Math.min(row.expires,row.created+pushLifetime))},
      body:JSON.stringify({aps:{alert:{"loc-key":"A new memory is ready to listen to."},sound:"default"},
        type:"new-memory",familyID:row.family,memoryID:row.memory})
    });
    if(response.status===200){await finish();return;}
    const detail=await response.json().catch(()=>({}));
    if(response.status===410 || (response.status===400 && detail.reason==="BadDeviceToken")){
      // Apple timestamps are milliseconds; a newer registration may already be valid.
      const invalidAt=response.status===410 && Number.isFinite(detail.timestamp)?detail.timestamp:row.registered_ms;
      await db.prepare(`DELETE FROM push_devices WHERE installation=? AND environment=? AND token=? AND registered_ms<=?
        AND EXISTS(SELECT 1 FROM memory_push_jobs WHERE id=? AND lease=?)`)
        .bind(row.installation,row.environment,row.token,invalidAt,job,lease).run();
      await finish();return;
    }
    if(detail.reason==="ExpiredProviderToken")providerTokenCache.delete(row.environment);
    if(response.status===413 || detail.reason==="PayloadEmpty"){await finish();return;}
    const seconds=Number(response.headers.get("retry-after"));
    if(Number.isFinite(seconds))retryAfter=Math.min(pushLifetime,Math.max(0,seconds));
  } catch { /* Network failure or timeout. Leave the alert queued for another attempt. */ }
  const backoff=Math.min(3600,60 * 2**Math.min(row.attempts-1,6));
  await db.prepare("UPDATE memory_push_jobs SET lease=NULL,due=? WHERE id=? AND lease=?")
    .bind(now()+Math.max(backoff,retryAfter)+Math.floor(Math.random()*12),job,lease).run();
}

async function drainMemoryPush(env) {
  const db=env.DB;
  await db.prepare("DELETE FROM memory_push_jobs WHERE created<=?").bind(now()-pushLifetime).run();
  await db.prepare("DELETE FROM apple_sessions WHERE expires<=?").bind(now()).run();
  if(!pushConfigured(env))return;
  const any=await db.prepare("SELECT 1 FROM memory_push_jobs WHERE due<=? LIMIT 1").bind(now()).first();
  if(!any)return;
  const lease=crypto.randomUUID(), stamp=now();
  // Six sends fit the free Workers subrequest budget. Leases recover interrupted runs.
  const jobs=await db.prepare(`UPDATE memory_push_jobs SET lease=?,due=?,attempts=attempts+1 WHERE id IN
    (SELECT id FROM memory_push_jobs WHERE due<=? ORDER BY due,id LIMIT 6) RETURNING id`)
    .bind(lease,stamp+90,stamp).all();
  await Promise.all(jobs.results.map(({id})=>deliverMemoryPush(env,id,lease)));
}
