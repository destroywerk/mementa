// Apple's App Store Server API is the authority. A listener can submit only a numeric lookup ID.
// Read signed fields exclusively from the fixed Apple HTTPS API response, never from client JWS.
const monthlyProduct = "app.mementa.listener.monthly";
const storeBundle = "app.mementa.recorder";
const storeOrigins = {Production:"https://api.storekit.apple.com", Sandbox:"https://api.storekit-sandbox.apple.com"};
const storeID = /^[1-9][0-9]{0,24}$/;
const encodeURL = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=/g,"").replace(/\+/g,"-").replace(/\//g,"_");
const demoFamilyID = "8917d1bc-0f81-4fad-9a22-e22f6de00001";

async function storeAssertion(env) {
  const {STOREKIT_ISSUER_ID:issuer,STOREKIT_KEY_ID:kid,STOREKIT_PRIVATE_KEY:pem} = env;
  requireValue(issuer && kid && pem,503,"App Store verification needs configuration.");
  const stamp=now(), encode = value => encodeURL(utf8.encode(JSON.stringify(value)));
  const input=encode({alg:"ES256",kid,typ:"JWT"})+"."+encode({iss:issuer,iat:stamp,exp:stamp+300,aud:"appstoreconnect-v1",bid:storeBundle});
  const der = pem.trim().replace(/\\n/g,"\n").match(/^-----BEGIN PRIVATE KEY-----([\sA-Za-z0-9+/=]+)-----END PRIVATE KEY-----$/);
  requireValue(der,503,"App Store verification needs configuration.");
  const key=await crypto.subtle.importKey("pkcs8",Uint8Array.from(atob(der[1].replace(/\s+/g,"")),c=>c.charCodeAt(0)),
    {name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  return input+"."+encodeURL(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,utf8.encode(input)));
}

async function fromStore(environment,path,bearer) {
  const r = await fetch(storeOrigins[environment]+"/inApps/v1/"+path,
    {headers:{Authorization:"Bearer "+bearer, Accept:"application/json"},redirect:"manual",signal:AbortSignal.timeout(8000)});
  if (r.status===404) throw new Problem(422,"Apple could not find this purchase.");
  requireValue(r.ok,503,"App Store verification is temporarily unavailable.");
  return r.json();
}

function storePayload(value) {
  // These compact JWS values are delivered inside the authenticated, TLS-origin-checked response.
  try {
    const parts=value.split(".");
    if (parts.length!==3 || !parts.every(s=>s.length && /^[A-Za-z0-9_-]+$/.test(s))) throw Error();
    const unpack = part => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0))));
    if (unpack(parts[0]).alg!=="ES256") throw Error();
    return unpack(parts[1]);
  } catch {throw new Problem(503,"Apple returned an unreadable purchase record.");}
}

async function billingAccount(db,account) {
  const read=()=>db.prepare(`SELECT b.account_token, EXISTS(SELECT 1 FROM pilot_access WHERE account=b.account) AS pilot FROM listener_billing b WHERE b.account=?`).bind(account).first();
  const known=await read();
  if (known)return known;
  // A namespaced UUIDv8 allows the same Apple subject to restore after deleting its local account,
  // without keeping a receipt or personal data after deletion. This identifier never authenticates a user.
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",utf8.encode("app.mementa.recorder.storekit.v1\0"+account)));
  bytes[6]=(bytes[6]&15)|128; bytes[8]=(bytes[8]&63)|128;
  const raw=hex(bytes.slice(0,16));
  const token=[raw.slice(0,8),raw.slice(8,12),raw.slice(12,16),raw.slice(16,20),raw.slice(20)].join("-");
  await db.prepare("INSERT OR IGNORE INTO listener_billing VALUES (?,?)").bind(account,token).run();
  return read();
}
function eligible(tx,token,environment) {
  return tx.bundleId===storeBundle && tx.environment===environment && tx.productId===monthlyProduct &&
    tx.type==="Auto-Renewable Subscription" && tx.inAppOwnershipType==="PURCHASED" &&
    typeof tx.appAccountToken==="string" && tx.appAccountToken.toLowerCase()===token && typeof tx.originalTransactionId==="string" && storeID.test(tx.originalTransactionId);
}

async function verifySubscription(env,account,billing,environment,id,initial) {
  const bearer=await storeAssertion(env);
  let original=id;
  if (initial) {
    const record=await fromStore(environment,"transactions/"+id,bearer);
    const tx=storePayload(record.signedTransactionInfo);
    requireValue(tx.transactionId===id && eligible(tx,billing.account_token,environment),403,"This purchase does not belong to this listener.");
    original=tx.originalTransactionId;
  }
  const verified=Date.now();
  const status=await fromStore(environment,"subscriptions/"+original,bearer);
  requireValue(status.environment===environment && status.bundleId===storeBundle && Array.isArray(status.data),503,"Apple returned an unexpected subscription record.");
  let until=0;
  for (const group of status.data) {
    for (const last of group.lastTransactions || []) {
      if (last.originalTransactionId!==original)continue;
      const tx=storePayload(last.signedTransactionInfo);
      if (!eligible(tx,billing.account_token,environment) || tx.originalTransactionId!==original || tx.revocationDate || tx.isUpgraded)continue;
      if (last.status===1 && Number.isSafeInteger(tx.expiresDate)) until=Math.max(until,tx.expiresDate);
      if (last.status===4 && last.signedRenewalInfo) {
        const renewal=storePayload(last.signedRenewalInfo);
        if (renewal.originalTransactionId===original && renewal.environment===environment && renewal.productId===monthlyProduct &&
            Number.isSafeInteger(renewal.gracePeriodExpiresDate)) until=Math.max(until,renewal.gracePeriodExpiresDate);
      }
    }
  }
  const row=await env.DB.prepare(`INSERT INTO store_subscriptions(environment,original_id,account,verified_at,valid_until)
    SELECT ?,?,?,?,? FROM listener_billing WHERE account=? AND account_token=?
    ON CONFLICT(environment,original_id) DO UPDATE SET verified_at=excluded.verified_at,valid_until=excluded.valid_until
    WHERE store_subscriptions.account=excluded.account AND store_subscriptions.verified_at<=excluded.verified_at`)
    .bind(environment,original,account,verified,until,account,billing.account_token).run();
  if (!row.meta.changes) {
    const existing=await env.DB.prepare("SELECT account FROM store_subscriptions WHERE environment=? AND original_id=?").bind(environment,original).first();
    requireValue(existing?.account===account,403,"This purchase does not belong to this listener.");
  }
}

async function entitlement(env,account,transaction,familyID=null) {
  const db=env.DB,billing=await billingAccount(db,account),demo=familyID===demoFamilyID;
  if (transaction!==undefined) {
    try {await verifySubscription(env,account,billing,"Production",transaction,true);}
    catch(error) {
      // A genuine Apple Sandbox purchase is accepted only while evaluating the built-in demo.
      if(!demo || !(error instanceof Problem && error.status===422))throw error;
      await verifySubscription(env,account,billing,"Sandbox",transaction,true);
    }
  }
  const result=source=>({appAccountToken:billing.account_token,hasFullAccess:source!=="free",source,expiresAt:null,scope:"account"});
  if (billing.pilot && !demo)return result("pilot");
  const read=()=>db.prepare("SELECT environment,original_id,valid_until,verified_at FROM store_subscriptions WHERE account=? AND (environment='Production' OR (?=1 AND environment='Sandbox')) ORDER BY environment ASC, valid_until DESC")
    .bind(account,Number(demo)).all();
  let rows=(await read()).results;
  const stamp=Date.now(), fresh=15*60000;
  // Check active subscriptions and previously expired lineages on demand, including web-only use.
  const stale=rows.filter(r=>r.verified_at<=stamp-fresh || (r.valid_until>r.verified_at && r.valid_until<=stamp));
  for (const row of stale) {
    try {await verifySubscription(env,account,billing,row.environment,row.original_id,false);}
    catch(e) {if (!(e instanceof Problem && e.status===422)) continue;
      await db.prepare("UPDATE store_subscriptions SET valid_until=0,verified_at=? WHERE account=? AND environment=? AND original_id=? AND verified_at=?")
        .bind(stamp,account,row.environment,row.original_id,row.verified_at).run();
    }
  }
  if (stale.length)rows=(await read()).results;
  const active=rows.find(r=>r.valid_until>Date.now() && r.verified_at>Date.now()-fresh);
  return active?{...result("subscription"),scope:active.environment==="Sandbox"?"demo":"account",expiresAt:new Date(active.valid_until).toISOString()}:result("free");
}

async function eraseListener(db,account) {
  await db.batch([
    db.prepare("DELETE FROM listeners WHERE account=?").bind(account),
    db.prepare("DELETE FROM listener_billing WHERE account=?").bind(account),
    db.prepare("DELETE FROM pilot_access WHERE account=?").bind(account),
    db.prepare("DELETE FROM apple_delete_flows WHERE delete_account=?").bind(account),
    db.prepare("DELETE FROM apple_sessions WHERE account=?").bind(account)
  ]);
}

async function billingRoutes(req,env,url,viewer) {
  const account=viewer.user;
  const verifySpace=async id=>{
    if(id===null || id===undefined)return null;
    requireValue(typeof id==="string" && uuid.test(id),400,"Invalid family space.");
    const family=id.toLowerCase();
    const paired=await env.DB.prepare("SELECT 1 FROM listeners l JOIN families f ON f.id=l.family WHERE l.account=? AND l.family=? AND f.deleting=0").bind(account,family).first();
    requireValue(paired,404,"This space is unavailable.");
    return family;
  };
  if (url.pathname==="/api/entitlement" && req.method==="GET")
    return answer(await entitlement(env,account,undefined,await verifySpace(url.searchParams.get("familyID"))));
  if (url.pathname==="/api/entitlement/storekit" && req.method==="POST") {
    await limit(env.DB,"store-check",account,24,600);
    const {transactionID,familyID} = await body(req);
    requireValue(typeof transactionID==="string" && storeID.test(transactionID),400,"Use the Apple transaction ID.");
    return answer(await entitlement(env,account,transactionID,await verifySpace(familyID)));
  }
  if (url.pathname==="/api/account" && req.method==="DELETE")return deleteAccount(req,env,viewer);
  throw new Problem(404,"Account action unavailable.");
}
