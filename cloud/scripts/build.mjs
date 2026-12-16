import { readFile, mkdir, writeFile, copyFile } from "node:fs/promises";
const mode = process.argv[2] || "sites";
if (!["sites", "standalone"].includes(mode)) throw Error("Choose sites or standalone.");
const apple = mode === "standalone";
const output = apple ? "dist/standalone" : "dist/server";
const assets = {};
const types = {"index.html":"text/html; charset=utf-8","portal.css":"text/css; charset=utf-8","cloud.js":"text/javascript; charset=utf-8","wordmark.svg":"image/svg+xml","pastel-light.jpg":"image/jpeg","pastel-dark.jpg":"image/jpeg"};
for (const [filename, type] of Object.entries(types)) {
  let data = await readFile("assets/" + filename);
  if (filename === "index.html") {
    const html = data.toString("utf8")
      .replace("{{SIGN_IN_PATH}}", apple ? "/auth/apple" : "/signin-with-chatgpt?return_to=%2F")
      .replace("{{SIGN_IN_LABEL}}", apple ? "Sign in with Apple" : "Sign in with ChatGPT")
      .replace("{{DELETE_PATH}}", apple ? "/auth/apple/delete" : "/api/account")
      .replace("{{SIGN_OUT}}", apple
        ? '<form method="post" action="/auth/logout"><button class="outline" type="submit">Sign out</button></form>'
        : '<a class="outline" target="_top" href="/signout-with-chatgpt?return_to=%2F">Sign out</a>');
    data = Buffer.from(html);
  }
  assets[filename === "index.html" ? "/" : "/" + filename] = [type, data.toString("base64")];
}
assets["/demo"]=assets["/"];
for (const page of ["terms","privacy"]) {
  const source=await readFile("../docs/"+page+".html","utf8");
  const html=source.replace(/<style>[\s\S]*?<\/style>/,'<link rel="stylesheet" href="/portal.css">')
    .replace("<body>",'<body class="legal">').replaceAll('href="./"','href="/"')
    .replaceAll('href="terms.html"','href="/terms"').replaceAll('href="privacy.html"','href="/privacy"');
  assets["/"+page]=["text/html; charset=utf-8",Buffer.from(html).toString("base64")];
}
await mkdir(output, {recursive:true});
const demoAudio={};
for(const name of ["demo-garden","demo-station"])demoAudio[name]=(await readFile("fixtures/"+name+".m4a")).toString("base64");
const provider = await readFile(apple ? "worker/apple-auth.js" : "worker/sites-auth.js", "utf8");
const push = apple ? await readFile("worker/push.js","utf8") : "";
const billing = await readFile("worker/billing.js","utf8");
const application = await readFile("worker/index.js", "utf8");
await writeFile(output + "/index.js", "const assets=" + JSON.stringify(assets) + ";\nconst demoAudio=" + JSON.stringify(demoAudio) + ";\n" + provider + "\n" + push + "\n" + billing + "\n" + application);
if (!apple) {
  await mkdir("dist/.openai", {recursive:true});
  await copyFile(".openai/hosting.json", "dist/.openai/hosting.json");
}
