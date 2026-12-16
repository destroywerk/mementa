"use strict";
const $ = id => document.getElementById(id);
const el = (tag, content, name) => {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (name) node.className = name;
  return node;
};
const languages = {en:"English", pl:"Polish", es:"Spanish", fr:"French", de:"German"};
const state = {user:null, items:[], current:null, memory:null, target:"original", tags:new Set(), signature:"", timer:0, epoch:0};
let firstOwner = false;
const invite = new URLSearchParams(location.hash.slice(1)).get("join");
if (invite) history.replaceState(null, "", location.pathname);
function globalError(error) { $("global-error").textContent = error?.message || ""; }
async function api(path, method="GET", payload) {
  const response = await fetch("/api/" + path, {
    method, credentials:"same-origin", cache:"no-store",
    headers: method === "GET" ? {} : {"Content-Type":"application/json","X-Mementa-Action":"portal"},
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && state.user) showLogin();
    throw new Error(result.error || "The space could not complete that request.");
  }
  return result;
}
function showLogin() {
  state.user = null; state.epoch++; state.signature = ""; state.current = null; state.memory = null; state.items = []; state.tags.clear();
  clearTimeout(state.timer);
  $("player").pause(); $("player").removeAttribute("src"); $("player").load();
  $("collection").hidden = true; $("nav").hidden = true; $("auth").hidden = false;
  if ($("dialog").open) $("dialog").close();
  if (invite || firstOwner) {
    $("auth-title").textContent = firstOwner ? "Set up your family space" : "Join your family space";
    $("auth-description").textContent = firstOwner ? "Create the owner account for this space on your Mac. Use a password of at least 12 characters." : "Choose an email address and a password of at least 12 characters to accept your invitation.";
    $("password").autocomplete = "new-password"; $("password").minLength = 12;
    $("auth-button").textContent = firstOwner ? "Create space" : "Join space";
  }
}
async function openArchive() {
  const {member, family} = await api("session");
  state.user = member;
  $("family-name").textContent = family === "Family archive" ? "Family space" : family;
  $("auth").hidden = true; $("nav").hidden = false; $("collection").hidden = false;
  for (const node of document.querySelectorAll(".admin")) node.hidden = member.role !== "admin";
  await refresh();
}
$("auth-form").onsubmit = async event => {
  event.preventDefault();
  $("auth-button").disabled = true; $("auth-error").textContent = "";
  try {
    await api(firstOwner ? "setup" : invite ? "join" : "login", "POST", {email:$("email").value,password:$("password").value,invite});
    $("password").value = ""; firstOwner = false; await openArchive();
  } catch (error) { $("auth-error").textContent = error.message; }
  finally { $("auth-button").disabled = false; }
};
$("logout").onclick = async () => {
  try { await api("logout", "POST"); location.assign("/"); } catch (e) { globalError(e); }
};
const dateOf = item => {
  const date = new Date(item.created);
  return Number.isNaN(date.valueOf()) ? "Date unavailable" :
    new Intl.DateTimeFormat(undefined,{day:"numeric",month:"long",year:"numeric"}).format(date);
};
const titleOf = item => item.title?.trim() || "Memory · " + dateOf(item);
function duration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (total >= 3600) return Math.floor(total/3600) + ":" + String(Math.floor(total/60)%60).padStart(2,"0") + ":" + String(total%60).padStart(2,"0");
  return Math.floor(total/60) + ":" + String(total%60).padStart(2,"0");
}
function filterRows() {
  const needle = $("search").value.trim().toLocaleLowerCase();
  return state.items.filter(item => {
    const text = [titleOf(item), ...item.tags, item.versions.original?.text || ""].join(" ").toLocaleLowerCase();
    return text.includes(needle) && [...state.tags].every(tag => item.tags.includes(tag));
  });
}
for (const mode of ["list", "grid"]) {
  $(mode + "-view").onclick = () => {
    $("list").classList.toggle("grid", mode === "grid");
    $("list-view").setAttribute("aria-pressed", String(mode === "list"));
    $("grid-view").setAttribute("aria-pressed", String(mode === "grid"));
  };
}
function drawList() {
  const found = filterRows();
  $("list").replaceChildren();
  document.querySelector(".view-switch").hidden = !state.items.length;
  $("count").textContent = found.length + (found.length === 1 ? " recording" : " recordings");
  const needle = $("search").value.trim().toLocaleLowerCase();
  for (const item of found) {
    const button = el("button",undefined,"record");
    button.type = "button"; button.setAttribute("aria-current", String(item.id === state.current));
    const crop = parseInt(item.id.slice(-1), 16) % 4;
    const cover = el("span", undefined, "cover crop-" + crop);
    cover.setAttribute("aria-hidden","true");
    button.append(cover, el("strong",titleOf(item)), el("span",dateOf(item) + " · " + duration(item.duration),"meta"));
    const transcript = item.versions.original?.text || "";
    const match = needle && transcript.toLocaleLowerCase().indexOf(needle);
    if (needle && match >= 0) {
      const snippet = el("span",undefined,"snippet");
      snippet.append(document.createTextNode(transcript.slice(Math.max(0,match-26),match)),
        el("mark",transcript.slice(match,match+needle.length)),
        document.createTextNode(transcript.slice(match+needle.length,match+needle.length+35)));
      button.append(snippet);
    }
    button.onclick = () => chooseMemory(item.id, true).catch(globalError);
    $("list").append(button);
  }
  if (!found.length && state.items.length) $("list").append(el("p","No memories match your search.","status"));
}
function drawFilters() {
  const tags = new Set(state.items.flatMap(item => item.tags));
  for (const tag of state.tags) if (!tags.has(tag)) state.tags.delete(tag);
  $("filters").replaceChildren();
  for (const tag of [...tags].sort()) {
    const button = el("button",tag,"filter");
    button.type="button"; button.setAttribute("aria-pressed", String(state.tags.has(tag)));
    button.onclick = () => {
      if (state.tags.has(tag)) state.tags.delete(tag); else state.tags.add(tag);
      button.setAttribute("aria-pressed",String(state.tags.has(tag))); drawList();
    };
    $("filters").append(button);
  }
}
function schedulePoll() {
  clearTimeout(state.timer);
  if (state.user) state.timer = setTimeout(() => refresh().catch(error => { globalError(error); schedulePoll(); }), 8000);
}
async function refresh() {
  const epoch = state.epoch;
  const {memories} = await api("memories");
  if (!state.user || epoch !== state.epoch) return;
  globalError(null);
  const signature = JSON.stringify(memories);
  if (state.signature === signature) { schedulePoll(); return; }
  state.items = memories; drawFilters(); drawList();
  const active = memories.find(item => item.id === state.current) || memories[0];
  if (active) await chooseMemory(active.id, false);
  else {
    state.current = null; state.memory = null;
    $("player").pause(); $("player").removeAttribute("src"); $("player").load();
    $("reader").hidden = true; $("empty").hidden = false;
  }
  state.signature = signature;
  schedulePoll();
}
$("refresh").onclick = () => refresh().catch(globalError);
$("search").oninput = drawList;
async function chooseMemory(id, userAction) {
  const changed = id !== state.current;
  if (changed) { state.target = "original"; $("player").pause(); }
  state.current = id;
  const item = await api("memories/" + id);
  if (state.current !== id || !state.user) return;
  state.memory = item; drawList();
  $("reader").hidden = false; $("empty").hidden = true;
  $("title").textContent = titleOf(item);
  $("date").textContent = dateOf(item);
  $("duration").textContent = duration(item.duration);
  $("memory-tags").replaceChildren(...item.tags.map(tag => el("span",tag,"tag")));
  const audioURL = "/api/memories/" + id + "/audio";
  if ($("player").getAttribute("src") !== audioURL) $("player").src = audioURL;
  $("download").href = audioURL;
  $("download").download = titleOf(item).replace(/[^\p{L}\p{N} _-]/gu,"").slice(0,70) + ".m4a";
  drawTranscript();
  if (userAction) {
    const needle = $("search").value.trim().toLocaleLowerCase();
    const hit = needle && item.versions.original?.segments?.find(s => s.text.toLocaleLowerCase().includes(needle));
    if (hit) seek(hit.start, false);
    $("title").focus({preventScroll:true});
    if (window.matchMedia("(max-width:620px)").matches) {
      $("reader").scrollIntoView({block:"start"});
    }
  }
}
function syncTransport() {
  const audio = $("player");
  const playing = !audio.paused && !audio.ended;
  const total = Number.isFinite(audio.duration) ? audio.duration : state.memory?.duration || 0;
  $("play").classList.toggle("is-playing", playing);
  $("play").setAttribute("aria-label", playing ? "Pause recording" : "Play recording");
  $("seek").disabled = !Number.isFinite(audio.duration);
  $("seek").max = String(Math.max(1, total));
  $("seek").value = String(audio.currentTime || 0);
  $("seek").setAttribute("aria-valuetext", duration(audio.currentTime) + " of " + duration(total));
  $("elapsed").textContent = duration(audio.currentTime);
  $("duration").textContent = duration(total);
}
for (const event of ["loadedmetadata", "durationchange", "timeupdate", "pause", "play", "ended", "emptied"]) {
  $("player").addEventListener(event, syncTransport);
}
$("play").onclick = () => {
  if ($("player").paused) $("player").play().catch(globalError);
  else $("player").pause();
};
$("seek").oninput = event => {
  if (Number.isFinite($("player").duration)) $("player").currentTime = Number(event.target.value);
};
function seek(seconds, play) {
  const audio = $("player");
  const change = () => { audio.currentTime = seconds; if (play) audio.play().catch(globalError); };
  if (audio.readyState > 0) change(); else audio.addEventListener("loadedmetadata",change,{once:true});
}
function drawTranscript() {
  const item = state.memory, original = item.versions.original;
  const select = $("translation");
  const choices = [new Option("Original" + (original?.language ? " · " + (languages[original.language] || original.language) : ""), "original")];
  if (original?.state === "ready") {
    for (const [code,label] of Object.entries(languages)) if (code !== original.language) choices.push(new Option(label, code));
  }
  if (!choices.some(choice => choice.value === state.target)) state.target = "original";
  select.replaceChildren(...choices); select.value = state.target; select.disabled = choices.length <= 1;
  const version = item.versions[state.target];
  $("transcript").replaceChildren(); $("process").hidden = true; $("print").hidden = version?.state !== "ready";
  const status = $("transcript-status");
  if (!version || version.state === "setup" || version.state === "failed") {
    status.textContent = version?.message || "Generate a translation of the original transcript.";
    $("process").textContent = version ? "Retry processing" : "Translate into " + languages[state.target];
    $("process").hidden = false;
  } else if (version.state !== "ready") {
    status.textContent = version.state === "running" ? "Processing the recording…" : "Queued for processing.";
  } else {
    const hasWords = version.segments?.some(s => s.words?.length);
    status.textContent = version.segments?.length ? (hasWords ? "Select a word to hear it in the recording." : "Select a timestamp to listen to that passage.") : "No speech was detected.";
    for (const segment of version.segments || []) {
      const passage = el("div",undefined,"passage");
      const time = el("button",duration(segment.start),"time"); time.type="button";
      time.setAttribute("aria-label","Play from " + duration(segment.start)); time.onclick=() => seek(segment.start,true);
      const p = el("p");
      if (segment.words?.length) {
        for (const word of segment.words) {
          const control = el("button",word.text.trim(),"word"); control.type = "button";
          control.onclick = () => seek(word.at,true);
          p.append(document.createTextNode(word.text.match(/^\s*/)[0]),control);
        }
      } else p.textContent = segment.text;
      passage.append(time,p); $("transcript").append(passage);
    }
  }
}
$("translation").onchange = event => {
  state.target = event.target.value;
  drawTranscript();
  if (state.target !== "original" && !state.memory.versions[state.target]) $("process").click();
};
$("process").onclick = async () => {
  $("process").disabled = true;
  const id = state.current;
  try { await api("memories/"+id+"/versions","POST",{target:state.target}); if (id === state.current) await chooseMemory(id,false); }
  catch (e) { globalError(e); } finally { $("process").disabled = false; }
};
$("print").onclick = () => window.print();
function modal(title) {
  $("dialog-title").textContent = title;
  $("dialog-content").replaceChildren();
  $("dialog").showModal();
  return $("dialog-content");
}
$("pair").onclick = async () => {
  try {
    const result = await api("pairing","POST");
    const content = modal("Pair an iPhone");
    content.append(el("p","In Mementa, open Settings, choose Connect family space and enter these six digits."),
      el("strong",result.code,"code"), el("p","This code works once and expires in 10 minutes."));
    if (location.protocol === "http:") {
      content.append(el("p","Keep your iPhone and this Mac on the same Wi-Fi while pairing.","status"));
    }
  } catch (e) { globalError(e); }
};
$("invite").onclick = async () => {
  try {
    const {invite:token} = await api("invitations","POST");
    const content = modal("Invite a listener");
    const input = el("input"); input.readOnly=true; input.setAttribute("aria-label","Invitation link");
    input.value=location.origin+"/#join="+encodeURIComponent(token);
    const copy = el("button","Copy invite link","outline");
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(input.value); copy.textContent = "Copied"; }
      catch { input.focus(); input.select(); }
    };
    content.append(el("p","Share this link with one family member. They can listen, read and translate memories. The link expires in 48 hours."),input,copy);
  } catch (e) { globalError(e); }
};
$("delete").onclick = () => {
  const id=state.current, content=modal("Delete this recording?");
  const confirm=el("button","Delete from space","solid");
  content.append(el("p", "“"+titleOf(state.memory)+"” and its transcripts will be permanently removed from this family space. The recording stays on the iPhone."),confirm);
  confirm.onclick = async () => {
    confirm.disabled=true;
    try { await api("memories/"+id,"DELETE"); $("dialog").close(); await refresh(); }
    catch (e) { content.append(el("p",e.message,"error")); confirm.disabled=false; }
  };
};
async function start() {
  if (invite) { showLogin(); return; }
  try { await openArchive(); }
  catch (error) {
    if (location.protocol === "http:" && ["localhost","127.0.0.1"].includes(location.hostname)) {
      try { firstOwner = (await api("setup")).available; } catch { firstOwner = false; }
    }
    showLogin();
    if (!error.message.startsWith("Sign in")) globalError(error);
  }
}
start();
