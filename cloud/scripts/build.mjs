import { readFile, mkdir, writeFile, copyFile } from "node:fs/promises";
const assets = {};
for (const [filename,type] of Object.entries({"index.html":"text/html; charset=utf-8","portal.css":"text/css; charset=utf-8","cloud.js":"text/javascript; charset=utf-8","wordmark.svg":"image/svg+xml","pastel-light.jpg":"image/jpeg","pastel-dark.jpg":"image/jpeg"})) {
  const data = await readFile("assets/"+filename);
  assets[filename==="index.html"?"/":"/"+filename]=[type,data.toString("base64")];
}
await mkdir("dist/server",{recursive:true}); await mkdir("dist/.openai",{recursive:true});
await writeFile("dist/server/index.js","const assets="+JSON.stringify(assets)+";\n"+await readFile("worker/index.js","utf8"));
await copyFile(".openai/hosting.json","dist/.openai/hosting.json");
