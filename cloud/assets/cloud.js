"use strict";
const $=id=>document.getElementById(id);
let sessionActive=false;
const demoLanding=location.pathname==="/demo";
const demoIntent="mementa-join-demo";
const labels={en:"English",pl:"Polish",fr:"French",de:"German",es:"Spanish"};
const model={deleted:false,family:null,records:[],memory:null,target:"original",next:null,generation:0,translation:0,timer:0,searchTimer:0};
const create=(tag,text,css)=>{const node=document.createElement(tag);node.textContent=text;if(css)node.className=css;return node;};
async function api(path,method="GET",data) {
  const r=await fetch(path,{method,credentials:"same-origin",headers:method==="GET"?{}:{"Content-Type":"application/json","X-Mementa-Action":"portal"},body:data?JSON.stringify(data):undefined});
  const result=await r.json();if(!r.ok){const e=new Error(result.error||"Please try again.");e.status=r.status;throw e;}return result;
}
const report=e=>{$("error").textContent=e.message;};
async function init(familyID) {
  try {
    const session=await api("/api/session");
    sessionActive=true;
    if(sessionStorage.getItem(demoIntent)==="yes") {
      sessionStorage.removeItem(demoIntent);
      const demo=await api("/api/demo","POST",{});
      return init(demo.familyID);
    }
    model.families=session.families;$("nav").hidden=false;$("signin").hidden=true;
    const families = session.families.map(family => ({
      ...family, name: family.name === "Family archive" ? "Family space" : family.name
    }));
    const counts = new Map();
    const seen = new Map();
    for (const family of families) counts.set(family.name, (counts.get(family.name) || 0) + 1);
    const options = families.map(({ name, id }) => {
      const index = (seen.get(name) || 0) + 1;
      seen.set(name, index);
      return new Option(counts.get(name) > 1 ? name + " " + index : name, id);
    });
    $("family").replaceChildren(...options);
    $("archive-switcher").hidden = families.length < 2;
    if(demoLanding && !familyID){
      $("entry").hidden=false;$("collection").hidden=true;$("redeem").hidden=true;
      $("entry").querySelector("h1").textContent="Try the demo space";
      $("intro").textContent="Listen to a sample recording and read it in your language.";
    } else if(session.families.length){$("family").value=familyID||session.families[0].id;await openFamily();}
    else join();
  } catch(e) {
    if(e.status===401 && new URLSearchParams(location.search).get("account")==="deleted"){$("intro").textContent="Your listener account was deleted.";$("signin").hidden=false;}else if(e.status===401){$("signin").hidden=false;$("redeem").hidden=true;$("intro").textContent=demoLanding?"Sign in to explore the demo space.":"Sign in to join a family space or explore the demo.";}else report(e);
  }
}
function stopAudio(){const audio=$("player");audio.pause();audio.removeAttribute("src");audio.load();}
function join() {
  model.generation++;model.translation++;clearTimeout(model.timer);stopAudio();$("collection").hidden=true;$("entry").hidden=false;$("signin").hidden=true;$("redeem").hidden=false;$("intro").textContent="Ask the storyteller for the six digits shown in Mementa on their iPhone.";$("code").focus();
}
$("connect").onclick=join;
if(demoLanding)$("signin").onclick=()=>sessionStorage.setItem(demoIntent,"yes");
$("demo-button").onclick=async()=>{
  if(!sessionActive) {
    sessionStorage.setItem(demoIntent,"yes");
    location.assign($("signin").href);
    return;
  }
  const btn=$("demo-button");btn.disabled=true;$("entry-error").textContent="";
  try {const demo=await api("/api/demo","POST",{});await init(demo.familyID);}
  catch(e){$("entry-error").textContent=e.message;}finally{btn.disabled=false;}
};
$("redeem").onsubmit=async e=>{e.preventDefault();const btn=e.submitter;btn.disabled=true;$("entry-error").textContent="";try{const r=await api("/api/redeem","POST",{code:$("code").value});$("code").value="";await init(r.familyID);}catch(e){$("entry-error").textContent=e.message;}finally{btn.disabled=false;}};
const root=()=>"/api/families/"+model.family+"/memories";
function clearReader() {
  ++model.generation;++model.translation;clearTimeout(model.timer);clearTimeout(model.searchTimer);stopAudio();model.memory=null;
  $("text").textContent="";$("download").removeAttribute("href");$("reader").hidden=true;$("locked").hidden=true;$("empty").hidden=false;
}
async function openFamily(deleted=false) {
  clearReader();model.deleted=deleted;
  $("inbox").setAttribute("aria-pressed",String(!deleted));
  $("trash").setAttribute("aria-pressed",String(deleted));
  $("empty").querySelector("h2").textContent=deleted?"No deleted recordings":"No recordings yet";
  $("empty").querySelector("p").textContent=deleted?"Recordings you move here can be restored.":"Recordings shared from the storyteller’s iPhone will appear here.";
  $("visibility").textContent=deleted?"Restore recording":"Move to deleted";
  model.family=$("family").value;model.records=[];
  $("demo-note").hidden=!model.families?.find(f=>f.id===model.family)?.isDemo;
  $("search").value="";$("text").textContent="";$("reader").hidden=true;$("empty").hidden=false;$("entry").hidden=true;$("collection").hidden=false;$("error").textContent="";draw();
  await load(0);
}
async function load(offset) {
  const generation=model.generation;const result=await api(root()+"?offset="+offset+"&q="+encodeURIComponent($("search").value.trim())+(model.deleted?"&deleted=1":""));if(model.generation!==generation)return;
  model.records=offset?model.records.concat(result.memories):result.memories;model.next=result.nextOffset;$("more").hidden=model.next===null;draw();
  const selection=model.records.find(m=>m.id===model.memory?.id)||model.records[0];if(selection)await read(selection.id);else clearReader();
}
function day(raw){return new Intl.DateTimeFormat(undefined,{year:"numeric",month:"long",day:"numeric"}).format(new Date(raw));}
function title(m){return m.title||"Memory · "+day(m.created);}
function draw() {
  const needle=$("search").value.trim();const shown=model.records;
  $("count").textContent=shown.length+(shown.length===1?" recording":" recordings");$("records").replaceChildren();
  for(const m of shown){const b=create("button","","record");b.setAttribute("aria-current",String(model.memory?.id===m.id));b.append(create("span","","cover crop-"+(parseInt(m.id.slice(-1),16)%4)),create("strong",title(m)),create("span",(m.isLocked?"Subscription · ":m.isNew?"New · ":"")+day(m.created),"meta"));b.onclick=()=>read(m.id,true).catch(report);$("records").append(b);}
  if(needle&&!shown.length)$("records").append(create("p","No matching memories.","status"));
}
async function read(id,focus=false) {
  const serial=++model.generation;clearTimeout(model.timer);
  const row=model.records.find(r=>r.id===id);
  function showLock(){
    clearReader();model.memory=row||{id};model.memory.isLocked=true;
    if(row)row.excerpt="";
    $("locked-tools").append($("personal-tools"),$("visibility"));
    drawPersonalTags(row?.personalTags||[]);$("tag-error").textContent="";$("personal-tag-input").value="";
    $("empty").hidden=true;$("locked").hidden=false;$("locked-title").textContent=row?title(row):"Earlier recording";draw();
    if(focus)$("locked-title").focus();
  }
  if(row?.isLocked){showLock();return;}
  let m;
  try {m=await api(root()+"/"+id);} catch(e) {
    if(serial!==model.generation)return;
    if(e.status===402){showLock();return;}
    if(e.status===404){clearReader();model.records=model.records.filter(r=>r.id!==id);draw();}
    throw e;
  }
  if(serial!==model.generation)return;
  if(m.deleted!==undefined && m.deleted!==model.deleted){await load(0);return;}
  const changed=m.id!==model.memory?.id || model.memory?.isLocked;$("locked").hidden=true;if(changed){model.target="original";++model.translation;$("tag-error").textContent="";$("personal-tag-input").value="";}
  model.memory=m;draw();$("empty").hidden=true;$("reader").hidden=false;$("title").textContent=title(m);$("date").textContent=day(m.created);
  $("reader").querySelector(".transcript-head").before($("personal-tools"));
  $("reader").querySelector(".audio-actions").append($("visibility"));
  drawPersonalTags(m.personalTags||[]);
  $("tags").replaceChildren(...m.tags.map(t=>create("span",t,"tag")));
  if(changed){$("player").src=root()+"/"+id+"/audio";$("download").href=$("player").src;$("download").download=title(m)+".m4a";}
  const original=m.versions.original;const choices=[new Option("Original","original")];
  if(original?.state==="ready")for(const [key,label] of Object.entries(labels))if(key!==original.language?.split(/[-_]/)[0])choices.push(new Option(label,key));
  $("language").replaceChildren(...choices);$("language").disabled=choices.length===1;$("language").value=model.target;renderText();
  if(focus){await markSeen();if(serial!==model.generation)return;$("title").focus({preventScroll:true});if(matchMedia("(max-width:720px)").matches)$("reader").scrollIntoView({block:"start"});}
  if(m.versions[model.target]?.state!=="ready")model.timer=setTimeout(()=>read(id).catch(report),12000);
}
function drawPersonalTags(tags) {
  $("personal-tag-list").replaceChildren(...tags.map(tag=>{
    const remove=create("button",tag+" ×");
    remove.type="button";
    remove.setAttribute("aria-label","Remove personal tag "+tag);
    remove.onclick=()=>editPersonalTag(tag,"remove");
    return remove;
  }));
}
let editingTag=false;
async function editPersonalTag(tag,action) {
  const memory=model.memory, family=model.family;
  if(!memory || editingTag)return;
  if(!tag.trim() || Array.from(tag.trim()).length>60){$("tag-error").textContent="Use a tag with 1 to 60 characters.";return;}
  editingTag=true;
  const controls=[...$("personal-tag-list").querySelectorAll("button"),...$("personal-tag-form").elements];
  controls.forEach(control=>control.disabled=true);
  $("tag-error").textContent="";
  try {
    const result=await api(root()+"/"+memory.id+"/tags","POST",{tag,action});
    if(family!==model.family || memory.id!==model.memory?.id)return;
    model.memory.personalTags=result.personalTags;
    const row=model.records.find(r=>r.id===memory.id);
    if(row)row.personalTags=result.personalTags;
    if(action==="add")$("personal-tag-input").value="";
    drawPersonalTags(result.personalTags);
    if($("search").value.trim())await load(0);
  }catch(error){if(memory.id===model.memory?.id && family===model.family)$("tag-error").textContent=error.message;}
  finally{editingTag=false;controls.forEach(control=>control.disabled=false);}
}
$("personal-tag-form").onsubmit=e=>{e.preventDefault();editPersonalTag($("personal-tag-input").value,"add");};
async function markSeen() {
  const memory=model.memory;
  if(!memory?.isNew)return;
  await api(root()+"/"+memory.id+"/seen","POST");
  if(memory!==model.memory)return;
  memory.isNew=false;
  const row=model.records.find(r=>r.id===memory.id);if(row)row.isNew=false;
  draw();
}
$("player").addEventListener("play",()=>markSeen().catch(report));
$("inbox").onclick=()=>openFamily(false).catch(report);
$("trash").onclick=()=>openFamily(true).catch(report);
$("visibility").onclick=async()=>{
  const button=$("visibility"),family=model.family,deleted=model.deleted,memory=model.memory;
  if(!memory)return;
  button.disabled=true;
  try {
    await api(root()+"/"+memory.id+"/visibility","POST",{deleted:!deleted});
    if(model.family===family && model.deleted===deleted)await openFamily(deleted);
  }catch(e){report(e);}finally{button.disabled=false;}
};
document.addEventListener("visibilitychange",()=>{
  if(!document.hidden && !$("collection").hidden)load(0).catch(report);
});
function renderText(){
  const v=model.memory?.versions[model.target];$("text").textContent=v?.state==="ready"?v.text:"";$("print").hidden=v?.state!=="ready";
  $("status").textContent=v?.state==="ready"?"":model.target==="original"?"Waiting for the storyteller’s iPhone to sync the transcript.":"Waiting for the storyteller’s iPhone to sync this translation.";
}
$("language").onchange=async e=>{
  const m=model.memory,target=e.target.value,serial=++model.translation;model.target=target;clearTimeout(model.timer);renderText();if(m.versions[target]?.state==="ready")return;
  $("status").textContent="Preparing your translation…";
  try {
    const sourceLanguage=m.versions.original.language.split(/[-_]/)[0];const options={sourceLanguage,targetLanguage:target};
    if("Translator" in self && await Translator.availability(options)!=="unavailable") {
      const translator=await Translator.create(options);
      try {const translation=await translator.translate(m.versions.original.text);if(serial===model.translation){$("text").textContent=translation;$("status").textContent="Translated on this device.";$("print").hidden=false;}return;}finally{translator.destroy();}
    }
  } catch { /* The phone can fulfil this request if local translation is unavailable. */ }
  if(serial!==model.translation)return;
  try {await api(root()+"/"+m.id+"/versions","POST",{target});if(serial===model.translation)await read(m.id);}catch(e){if(serial===model.translation)report(e);}
};
$("family").onchange=()=>openFamily().catch(report);$("refresh").onclick=()=>load(0).catch(report);$("more").onclick=()=>load(model.next).catch(report);$("search").oninput=()=>{
  ++model.generation;clearTimeout(model.timer);clearTimeout(model.searchTimer);
  model.searchTimer=setTimeout(()=>load(0).catch(report),180);
};
for(const mode of ["list","grid"])$(mode+"-view").onclick=()=>{$("records").classList.toggle("grid",mode==="grid");for(const m of ["list","grid"])$(m+"-view").setAttribute("aria-pressed",String(m===mode));};
$("print").onclick=()=>window.print();
async function accountDialog() {
  const dlg=$("account-dialog");
  if(!dlg.open)dlg.showModal();
  $("account-plan").textContent="Checking your plan…";$("account-error").textContent="";
  try {
    const access=await api("/api/entitlement"+(model.family?"?familyID="+encodeURIComponent(model.family):""));
    $("account-plan").textContent=access.source==="pilot"?"Your private pilot account includes every recording in the family spaces your relatives share with you.":
      access.scope==="demo"?"Your sandbox subscription unlocks the fictional demo recordings.":access.source==="subscription"?"Your listener subscription includes every recording in your paired family spaces.":
      "Free plan · Listen to the latest recording in each family space.";
    $("buy-help").hidden=access.hasFullAccess;
  } catch(e){$("account-plan").textContent="";$("account-error").textContent=e.message;}
}
$("account-button").onclick=accountDialog;$("unlock").onclick=accountDialog;
$("account-close").onclick=()=>$("account-dialog").close();
$("delete-form").onsubmit=async e=>{
  if(new URL(e.target.action).pathname!=="/api/account")return;
  e.preventDefault();
  try{await api("/api/account","DELETE",{confirm:true});location.assign("/?account=deleted");}
  catch(err){$("account-error").textContent=err.message;}
};
init();
