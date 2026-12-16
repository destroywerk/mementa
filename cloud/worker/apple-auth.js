// Included only in the standalone Worker. Sites builds use sites-auth.js.
const appleIssuer = "https://appleid.apple.com";
const nativeAudience = "app.mementa.recorder";
const flowCookie = "__Host-mementa-apple-flow";
const sessionCookie = "__Host-mementa-session";
const flowAge = 600;
const sessionAge = 7 * 86400;
let appleKeys = { expires: 0, keys: [] };

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodePart(part) {
  requireValue(/^[a-zA-Z0-9_-]+$/.test(part), 401, "Apple sign-in could not be verified.");
  return Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0));
}

function randomToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

function readCookie(req, name) {
  const matches = (req.headers.get("Cookie") || "").split(";").map(s => s.trim()).filter(s => s.startsWith(name + "="));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(name.length + 1);
  return /^[a-zA-Z0-9_-]{43}$/.test(value) ? value : null;
}

function cookie(name, value, age) {
  // Only the short-lived transaction cookie must accompany Apple's top-level cross-site POST.
  const policy = name === flowCookie ? "None" : "Lax";
  return name + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=" + policy + "; Max-Age=" + age;
}

function redirectTo(location, cookies = []) {
  const headers = new Headers({...common, Location:location});
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, {status:303, headers});
}

async function identity(req, env) {
  const token = readCookie(req, sessionCookie);
  const row = token && await env.DB.prepare("SELECT account AS user, name FROM apple_sessions WHERE token_hash=? AND expires>?")
    .bind(await hash(token), now()).first();
  requireValue(row, 401, "Sign in with Apple to listen to a family space.");
  return row;
}

function appleReturnURL(env, requestURL) {
  requireValue(requestURL.protocol === "https:" && requestURL.origin === env.PUBLIC_ORIGIN, 400, "Open the space at its registered address.");
  requireValue(env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY, 503, "Apple sign-in needs configuration.");
  return env.PUBLIC_ORIGIN + "/auth/apple/callback";
}

async function startApple(req, env, returnURL, deleteAccountID=null) {
  await limit(env.DB, "apple-start", callerIP(req), 40, 600);
  const state = randomToken(), browser = randomToken(), nonce = randomToken();
  const stamp = now();
  const flowValues=[await hash(state),await hash(browser),nonce,stamp+flowAge];
  const insert=deleteAccountID ? env.DB.prepare("INSERT INTO apple_delete_flows VALUES (?,?,?,?,?)").bind(...flowValues,deleteAccountID)
    : env.DB.prepare("INSERT INTO apple_flows VALUES (?,?,?,?)").bind(...flowValues);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM apple_delete_flows WHERE expires<=?").bind(stamp),
    env.DB.prepare("DELETE FROM apple_flows WHERE expires<=?").bind(stamp),
    env.DB.prepare("DELETE FROM apple_sessions WHERE expires<=?").bind(stamp),
    insert
  ]);
  const params = new URLSearchParams({client_id:env.APPLE_CLIENT_ID, redirect_uri:returnURL, response_type:"code",
    response_mode:"form_post", scope:"email", state, nonce});
  return redirectTo(appleIssuer + "/auth/authorize?" + params, [cookie(flowCookie, browser, flowAge)]);
}

async function clientSecret(env,clientID=env.APPLE_CLIENT_ID) {
  const encode = obj => base64url(utf8.encode(JSON.stringify(obj)));
  const stamp = now();
  const signingInput = encode({alg:"ES256", kid:env.APPLE_KEY_ID, typ:"JWT"}) + "." +
    encode({iss:env.APPLE_TEAM_ID, sub:clientID, aud:appleIssuer, iat:stamp, exp:stamp + 300});
  const pem = env.APPLE_PRIVATE_KEY.trim().replace(/\\n/g, "\n");
  const match = /^-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----$/.exec(pem);
  requireValue(match, 503, "Apple sign-in needs configuration.");
  const der = Uint8Array.from(atob(match[1].replace(/\s+/g, "")), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, {name:"ECDSA", namedCurve:"P-256"}, false, ["sign"]);
  const signature = await crypto.subtle.sign({name:"ECDSA", hash:"SHA-256"}, key, utf8.encode(signingInput));
  return signingInput + "." + base64url(signature);
}

async function applePublicKey(kid) {
  let jwk = appleKeys.keys.find(k => k.kid === kid);
  if (!jwk || now() >= appleKeys.expires) {
    const response = await fetch(appleIssuer + "/auth/keys", {redirect:"manual"});
    requireValue(response.ok, 503, "Apple sign-in is temporarily unavailable.");
    const {keys} = await response.json();
    requireValue(Array.isArray(keys), 503, "Apple sign-in is temporarily unavailable.");
    appleKeys = {expires:now() + 3600, keys};
    jwk = keys.find(k => k.kid === kid);
  }
  requireValue(jwk?.kty === "RSA" && jwk.use === "sig" && jwk.alg === "RS256", 401, "Apple sign-in could not be verified.");
  return crypto.subtle.importKey("jwk", jwk, {name:"RSASSA-PKCS1-v1_5", hash:"SHA-256"}, false, ["verify"]);
}

async function appleClaims(token, audience, nonce) {
  const denied = "Apple sign-in could not be verified.";
  requireValue(typeof token === "string" && token.length <= 16384, 401, denied);
  const parts = token.split(".");
  requireValue(parts.length === 3, 401, denied);
  let header, claims, signature;
  try {
    const decoder = new TextDecoder("utf-8", {fatal:true});
    header = JSON.parse(decoder.decode(decodePart(parts[0])));
    claims = JSON.parse(decoder.decode(decodePart(parts[1])));
    signature = decodePart(parts[2]);
  } catch { throw new Problem(401, denied); }
  requireValue(header?.alg === "RS256" && typeof header.kid === "string" && !header.crit, 401, denied);
  const key = await applePublicKey(header.kid);
  requireValue(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, utf8.encode(parts[0] + "." + parts[1])), 401, denied);
  const stamp = now();
  requireValue(claims?.iss === appleIssuer && claims.aud === audience && claims.nonce === nonce &&
    Number.isSafeInteger(claims.iat) && claims.iat <= stamp + 60 && claims.iat >= stamp - flowAge - 60 &&
    Number.isSafeInteger(claims.exp) && claims.exp > stamp && claims.exp > claims.iat &&
    (claims.nbf === undefined || (Number.isSafeInteger(claims.nbf) && claims.nbf <= stamp + 60)) &&
    typeof claims.sub === "string" && claims.sub.length > 0 && claims.sub.length <= 255, 401, denied);
  return claims;
}

async function callbackFields(req) {
  requireValue(req.headers.get("Content-Type")?.split(";")[0].trim() === "application/x-www-form-urlencoded", 415, "Invalid Apple sign-in response.");
  const reader = req.body?.getReader();
  requireValue(reader, 400, "Missing Apple sign-in response.");
  const decoder = new TextDecoder();
  let size = 0, text = "";
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 16384) { await reader.cancel(); throw new Problem(413, "Apple sign-in response is too large."); }
    text += decoder.decode(value, {stream:true});
  }
  return new URLSearchParams(text + decoder.decode());
}

async function finishApple(req, env, returnURL, diagnostic) {
  diagnostic.step = "form";
  const fields = await callbackFields(req);
  diagnostic.step = "browser";
  const browser = readCookie(req, flowCookie), state = fields.get("state");
  requireValue(browser && fields.getAll("state").length === 1 && /^[a-zA-Z0-9_-]{43}$/.test(state), 400, "Start Apple sign-in again.");
  diagnostic.step = "transaction";
  const transaction=[await hash(state),await hash(browser),now()];
  const flow = await env.DB.prepare("DELETE FROM apple_flows WHERE state_hash=? AND browser_hash=? AND expires>? RETURNING nonce").bind(...transaction).first()
    || await env.DB.prepare("DELETE FROM apple_delete_flows WHERE state_hash=? AND browser_hash=? AND expires>? RETURNING nonce,delete_account").bind(...transaction).first();
  requireValue(flow, 400, "Start Apple sign-in again.");
  const cookies = [cookie(flowCookie, "", 0)];
  if (fields.get("error") === "user_cancelled_authorize" || fields.get("error") === "access_denied") return redirectTo("/", cookies);
  diagnostic.step = "authorization";
  const code = fields.get("code");
  requireValue(!fields.has("error") && fields.getAll("code").length === 1 && code && code.length <= 4096, 400, "Start Apple sign-in again.");
  diagnostic.step = "client-key";
  const assertion = await clientSecret(env);
  diagnostic.step = "exchange";
  const response = await fetch(appleIssuer + "/auth/token", {method:"POST", redirect:"manual", headers:{"Content-Type":"application/x-www-form-urlencoded", Accept:"application/json"}, body:new URLSearchParams({
    grant_type:"authorization_code", code, client_id:env.APPLE_CLIENT_ID, client_secret:assertion, redirect_uri:returnURL
  }).toString()});
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    diagnostic.step = "exchange-http-" + response.status;
    if (["invalid_client","invalid_grant","invalid_request","temporarily_unavailable"].includes(failure.error)) {
      diagnostic.step = "exchange-" + failure.error;
    }
    throw new Problem(response.status >= 500 ? 503 : 401, "Apple sign-in could not be completed.");
  }
  const tokens = await response.json();
  diagnostic.step = "identity";
  const claims = await appleClaims(tokens.id_token, env.APPLE_CLIENT_ID, flow.nonce);
  if(flow.delete_account) {
    requireValue(flow.delete_account==="apple:"+claims.sub,403,"Sign in to the account you want to delete.");
    diagnostic.step="revoke";
    await revokeAuthorization(env,env.APPLE_CLIENT_ID,tokens);
    await eraseListener(env.DB,flow.delete_account);
    return redirectTo("/?account=deleted",[...cookies,cookie(sessionCookie,"",0)]);
  }
  diagnostic.step = "session";
  const session = await issueAppleSession(req, env, claims);
  cookies.push(cookie(sessionCookie, session, sessionAge));
  return redirectTo("/", cookies);
}

async function revokeAuthorization(env,clientID,tokens) {
  const token=tokens.refresh_token || tokens.access_token;
  requireValue(typeof token==="string" && token,503,"Apple did not return an authorization to revoke.");
  const response=await fetch(appleIssuer+"/auth/revoke",{method:"POST",redirect:"manual",
    headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({client_id:clientID,client_secret:await clientSecret(env,clientID),token,
      token_type_hint:tokens.refresh_token?"refresh_token":"access_token"}).toString()});
  requireValue(response.ok,503,"Apple could not revoke access. Please try again.");
}

async function deleteAccount(req,env,viewer) {
  appleReturnURL(env,new URL(req.url));
  await limit(env.DB,"account-delete",viewer.user,10,600);
  const {confirm,challenge,authorizationCode}=await body(req);
  requireValue(confirm===true && typeof challenge==="string" && /^[a-zA-Z0-9_-]{43}$/.test(challenge) &&
    typeof authorizationCode==="string" && authorizationCode.length>0 && authorizationCode.length<=4096,400,"Confirm deletion and sign in to Apple again.");
  const flow=await env.DB.prepare("DELETE FROM apple_native_challenges WHERE challenge_hash=? AND expires>? RETURNING nonce")
    .bind(await hash(challenge),now()).first();
  requireValue(flow,401,"Start Apple authorization again.");
  const r=await fetch(appleIssuer+"/auth/token",{method:"POST",redirect:"manual",headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({grant_type:"authorization_code",client_id:nativeAudience,client_secret:await clientSecret(env,nativeAudience),code:authorizationCode}).toString()});
  requireValue(r.ok,r.status>=500?503:401,"Apple could not verify this authorization.");
  const tokens=await r.json(), claims=await appleClaims(tokens.id_token,nativeAudience,flow.nonce);
  requireValue(viewer.user==="apple:"+claims.sub,403,"Sign in to the account you want to delete.");
  await revokeAuthorization(env,nativeAudience,tokens);
  await eraseListener(env.DB,viewer.user);
  return answer({deleted:true});
}

async function issueAppleSession(req, env, claims) {
  const validEmail = claims.email_verified === true || claims.email_verified === "true";
  const name = validEmail && typeof claims.email === "string" ? claims.email.slice(0,160) : "Apple listener";
  const session = randomToken(), previous = readCookie(req, sessionCookie);
  const changes = [env.DB.prepare("INSERT INTO apple_sessions VALUES (?,?,?,?)").bind(await hash(session), "apple:" + claims.sub, name, now() + sessionAge)];
  if (previous) changes.push(env.DB.prepare("DELETE FROM apple_sessions WHERE token_hash=?").bind(await hash(previous)));
  await env.DB.batch(changes);
  return session;
}

async function nativeSignIn(req, env, url) {
  requireValue(req.method === "POST", 405, "Use POST to sign in.");
  requireValue(url.protocol === "https:" && url.origin === env.PUBLIC_ORIGIN, 400, "Open the registered space.");
  const db = env.DB;
  if (url.pathname === "/auth/native/challenge") {
    await limit(db, "apple-native-start", callerIP(req), 40, flowAge);
    const challenge = randomToken(), nonce = randomToken(), stamp = now();
    await db.batch([
      db.prepare("DELETE FROM apple_native_challenges WHERE expires<=?").bind(stamp),
      db.prepare("DELETE FROM apple_sessions WHERE expires<=?").bind(stamp),
      db.prepare("INSERT INTO apple_native_challenges (challenge_hash,nonce,expires) VALUES (?,?,?)")
        .bind(await hash(challenge), nonce, stamp + flowAge)
    ]);
    return answer({challenge, nonce});
  }
  await limit(db, "apple-native-finish", callerIP(req), 60, flowAge);
  const {challenge, identityToken} = await body(req, 18000);
  requireValue(typeof challenge === "string" && /^[a-zA-Z0-9_-]{43}$/.test(challenge), 400, "Start Apple sign-in again.");
  const row = await db.prepare("DELETE FROM apple_native_challenges WHERE challenge_hash=? AND expires>? RETURNING nonce")
    .bind(await hash(challenge), now()).first();
  requireValue(row, 401, "Start Apple sign-in again.");
  const claims = await appleClaims(identityToken, nativeAudience, row.nonce);
  const token = await issueAppleSession(req, env, claims);
  return answer({token});
}

async function authRoutes(req, env, url) {
  if (url.pathname === "/auth/native/challenge" || url.pathname === "/auth/native/session") {
    return nativeSignIn(req, env, url);
  }
  if (url.pathname === "/auth/logout" && req.method === "POST") {
    requireValue(url.origin === env.PUBLIC_ORIGIN && req.headers.get("Origin") === url.origin, 403, "Sign out from the family website.");
    const token = readCookie(req, sessionCookie);
    if (token) await env.DB.prepare("DELETE FROM apple_sessions WHERE token_hash=?").bind(await hash(token)).run();
    return redirectTo("/", [cookie(sessionCookie, "", 0), cookie(flowCookie, "", 0)]);
  }
  const returnURL = appleReturnURL(env, url);
  if (url.pathname === "/auth/apple/delete" && req.method==="POST") {
    requireValue(req.headers.get("Origin")===url.origin,403,"Delete your account from the family website.");
    const viewer=await identity(req,env), fields=await callbackFields(req);
    requireValue(fields.get("confirm")==="yes",400,"Confirm account deletion.");
    return startApple(req,env,returnURL,viewer.user);
  }
  if (url.pathname === "/auth/apple" && req.method === "GET") return startApple(req, env, returnURL);
  if (url.pathname === "/auth/apple/callback" && req.method === "POST") {
    const diagnostic = {step:"callback"};
    try { return await finishApple(req, env, returnURL, diagnostic); }
    catch (error) {
      const status = error instanceof Problem ? error.status : 503;
      const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Apple sign-in · Mementa</title><link rel="stylesheet" href="/portal.css"><main><h1>Sign-in could not be completed</h1><p>Start a fresh sign-in in this browser.</p><a href="/auth/apple">Try Sign in with Apple again</a><p><small>Support reference: ' + diagnostic.step + '</small></p></main></html>';
      return new Response(html, {status, headers:{...common, "Content-Type":"text/html; charset=utf-8",
        "Content-Security-Policy":"default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'"}});
    }
  }
  return answer({error:"Page not found."},404);
}
