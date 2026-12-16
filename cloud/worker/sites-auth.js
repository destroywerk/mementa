function identity(req) {
  const user=req.headers.get("oai-authenticated-user-id"), email=req.headers.get("oai-authenticated-user-email");
  requireValue(user && email,401,"Sign in to listen to a family space.");
  let name=req.headers.get("oai-authenticated-user-full-name");
  if(name && req.headers.get("oai-authenticated-user-full-name-encoding")==="percent-encoded-utf-8"){try{name=decodeURIComponent(name);}catch{name=null;}}
  return {user,name:(name||email).slice(0,160)};
}
function authRoutes() { return answer({error:"Page not found."},404); }

function pushConfigured() { return false; }
function pushRegistration() { return answer({error:"Page not found."},404); }
async function drainMemoryPush() {}

async function deleteAccount(req,env,viewer) {
  requireValue((await body(req)).confirm===true,400,"Confirm account deletion.");
  await eraseListener(env.DB,viewer.user);
  return answer({deleted:true});
}
