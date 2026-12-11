"use strict";

// ---- 本机保存的取件码（只在这个浏览器里，服务器不知道）
const STORE_KEY = "anonmb.codes";
let memoryStore = []; // localStorage 不可用时（如无痕模式）的退路

function loadCodes() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || "[]"); }
  catch (_) { return memoryStore; }
}
function saveCodes(list) {
  memoryStore = list;
  try { localStorage.setItem(STORE_KEY, JSON.stringify(list)); } catch (_) { /* 忽略 */ }
}
function addCode(code, seen = 0) {
  const list = loadCodes().filter(x => x.code !== code);
  list.unshift({ code, seen });
  saveCodes(list.slice(0, 20));
}
function setSeen(code, seen) {
  saveCodes(loadCodes().map(x => x.code === code ? { ...x, seen } : x));
}
function removeCode(code) {
  saveCodes(loadCodes().filter(x => x.code !== code));
}

const $ = id => document.getElementById(id);
let maxLen = 2000;
let team = null, category = null;

// ---- 配置：组别、类别、人机验证（可选，服务器配了才出现）
let turnstileWidget = null;
async function setupConfig() {
  const cfg = await api("/api/config");
  maxLen = cfg.max_len || maxLen;
  $("body").maxLength = maxLen; updateCounter();
  team = optGroup("teamChips", cfg.teams || []);
  category = optGroup("catChips", cfg.categories || []);
  if (!cfg.turnstile_sitekey) return;
  const box = $("turnstile");
  box.hidden = false;
  const s = document.createElement("script");
  s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  s.async = true;
  s.onload = () => { turnstileWidget = window.turnstile.render(box, { sitekey: cfg.turnstile_sitekey }); };
  document.head.append(s);
}

function updateCounter() {
  const n = $("body").value.length;
  $("counter").textContent = n + " / " + maxLen;
  $("counter").classList.toggle("near", n > maxLen * 0.9);
}
$("body").addEventListener("input", updateCounter);
const fitBody = autoGrow($("body"), 360);

function sendMsg(text, isError) {
  $("sendMsg").textContent = text;
  $("sendMsg").classList.toggle("error", !!isError);
}

// ---- 写新留言
$("send").addEventListener("click", async () => {
  const body = $("body").value.trim();
  if (!body) { sendMsg("先写点什么吧", true); $("body").focus(); return; }
  let token = "";
  if (turnstileWidget !== null) {
    token = window.turnstile.getResponse(turnstileWidget) || "";
    if (!token) { sendMsg("等人机验证完成再发", true); return; }
  }
  setLoading($("send"), true); sendMsg("");
  try {
    const res = await api("/api/threads", {
      method: "POST",
      body: { body, allow_public: $("allowPublic").checked, urgent: $("urgent").checked, team: team ? team.value : "",
              category: category ? category.value : "", turnstile_token: token },
    });
    const remember = !$("noRemember").checked;
    if (remember) addCode(res.code, 0);
    $("savedNote").hidden = !remember; $("notSavedNote").hidden = remember;
    $("body").value = ""; updateCounter(); fitBody();
    $("allowPublic").checked = false; $("noRemember").checked = false; $("urgent").checked = false; syncUrgent();
    if (team) team.value = ""; if (category) category.value = "";
    $("newCode").textContent = res.code;
    $("write").hidden = true;
    $("sent").hidden = false;
    $("sent").scrollIntoView({ behavior: "smooth", block: "center" });
    await refreshMine();
  } catch (e) {
    sendMsg(e.message, true);
  } finally {
    setLoading($("send"), false);
    if (turnstileWidget !== null) window.turnstile.reset(turnstileWidget);
  }
});

$("copy").addEventListener("click", () => copyText($("newCode").textContent, $("newCode")));

// 发完后可以再写一封
$("sent").append(el("button", { class: "btn ghost", text: "再写一封", onclick: () => {
  $("sent").hidden = true; $("write").hidden = false; $("body").focus();
} }));

// ---- 我的对话
const expanded = new Set();

function adminCount(item) {
  return item.messages.filter(m => m.sender === "admin").length;
}

// 催一催：把这条在管理员那边顶到最前面，一天一次。没什么实际作用，主要是让人心里舒服点。
function nudgeButton(item) {
  const btn = el("button", { type: "button", class: "nudge" }, icon("bell"), el("span"));
  const label = btn.lastChild;
  const set = (can) => {
    btn.disabled = !can;
    label.textContent = can ? "催一催" : "今天催过了";
  };
  set(item.can_nudge !== false);
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await api("/api/thread/nudge", { method: "POST", body: { code: item.code } });
      item.can_nudge = false; set(false);
      btn.classList.remove("shake"); void btn.offsetWidth; btn.classList.add("shake");
      toast("催到了，管理员那边会先看到这条");
    } catch (e) { set(item.can_nudge !== false); toast(e.message); }
  });
  return el("div", { class: "nudge-row" }, btn);
}

function threadCard(item, seen) {
  const replies = adminCount(item);
  const unread = replies - seen > 0;
  const first = item.messages[0] ? item.messages[0].body : "";
  const last = item.messages[item.messages.length - 1];

  const meta = el("div", { class: "thread-meta" });
  const statusPill = unread ? el("span", { class: "pill new", text: "有新回复" })
    : replies === 0 ? el("span", { class: "pill wait", text: "等管理员回复" })
    : el("span", { class: "pill", text: "已回复" });
  meta.append(statusPill);
  if (item.urgent) meta.append(el("span", { class: "pill urgent", text: "加急" }));
  if (item.published) meta.append(el("span", { class: "pill pub", text: "已上回复墙" }));
  if (item.closed) meta.append(el("span", { class: "pill done", text: "已结束" }));
  meta.append(el("span", { class: "time", text: last ? relTime(last.created_at) : "" }), icon("chev", "chev"));

  const card = el("div", { class: "card thread" });
  const head = el("button", { type: "button", class: "thread-head", "aria-expanded": "false" },
    meta, el("div", { class: "preview", text: first }));
  const detail = el("div", { class: "thread-detail" });
  detail.hidden = true;
  card.append(head, detail);

  const open = () => {
    expanded.add(item.code);
    detail.hidden = false; card.classList.add("open"); head.setAttribute("aria-expanded", "true");
    closeOthers(card); toBottom(detail);
    if (unread) {
      setSeen(item.code, replies);
      statusPill.className = "pill"; statusPill.textContent = "已回复"; syncDot();
    }
  };
  const close = () => {
    expanded.delete(item.code);
    detail.hidden = true; card.classList.remove("open"); head.setAttribute("aria-expanded", "false");
  };
  head.addEventListener("click", () => { if (detail.hidden) { open(); enterThread(); } else close(); });

  const codeSpan = el("span", { class: "codetext", text: item.code });
  detail.append(threadTop(detail, el("div", { class: "title", text: first }),
    el("span", { class: "label", text: "取件码" }), codeSpan,
    el("button", { type: "button", class: "btn sm", text: "复制", onclick: () => copyText(item.code, codeSpan) })));

  const chat = el("div", { class: "chat" });
  renderChat(chat, item.messages, "member");
  if (replies === 0) chat.append(el("div", { class: "typing", text: "管理员还没回复，回复后这里会出现" }));
  detail.append(chat);

  const dock = el("div", { class: "dock" }), foot = el("div", { class: "thread-foot" });
  detail.append(dock);
  if (!item.closed) {
    dock.append(sayBox("继续说…", String(maxLen), async body => {
      await api("/api/thread/reply", { method: "POST", body: { code: item.code, body } });
      await refreshMine();
    }));
    dock.append(nudgeButton(item));
  } else {
    dock.append(el("div", { class: "closed-note", text: "管理员已经结束了这条对话。有新的事可以再写一封。" }));
  }
  dock.append(foot);

  const consent = el("input", { type: "checkbox", class: "switch" });
  consent.checked = item.allow_public;
  consent.addEventListener("change", async () => {
    try {
      await api("/api/thread/consent", { method: "POST", body: { code: item.code, allow_public: consent.checked } });
      toast(consent.checked ? "已允许公开，管理员审核后才可能上墙" : (item.published ? "已从回复墙撤下" : "已改为不公开"));
      await refreshMine();
    } catch (e) { consent.checked = !consent.checked; toast(e.message); }
  });
  foot.append(el("label", { class: "inline-switch" },
    el("span", {}, "可以公开",
      el("small", { text: item.published ? "关掉会立刻从回复墙撤下，下面的评论一起删" : "管理员审核后，可能把这里的几句原话放到回复墙" })),
    consent),
    el("button", { type: "button", class: "btn danger sm", text: "从本机移除", onclick: async () => {
      const ok = await askConfirm({
        title: "从这台设备移除？",
        text: "移除后这台设备上就看不到这条对话了。对话本身还在，记下取件码的话还能找回。",
        ok: "移除", danger: true });
      if (ok) { removeCode(item.code); expanded.delete(item.code); await refreshMine(); toast("已移除"); }
    } }));

  if (expanded.has(item.code)) open();
  return card;
}

// 底部「看回复」上的小圆点
function syncDot() { $("tabMine").classList.toggle("dot", !!document.querySelector("#threads .pill.new")); }

async function refreshMine() {
  const saved = loadCodes();
  if (!saved.length) { $("mine").hidden = true; return; }
  let res;
  try {
    res = await api("/api/threads/mine", { method: "POST", body: { codes: saved.map(x => x.code) } });
  } catch (e) {
    $("mine").hidden = false;
    $("threads").replaceChildren(el("div", { class: "card empty error", text: e.message }));
    return;
  }
  const seenOf = Object.fromEntries(saved.map(x => [x.code, x.seen || 0]));
  // 管理员删掉的对话，本机也一起清掉
  const gone = res.items.filter(x => !x.found).map(x => x.code);
  if (gone.length) saveCodes(saved.filter(x => !gone.includes(x.code)));
  const items = res.items.filter(x => x.found);
  // 管理员撤回过回复的话，已读数跟着降，不然下一条新回复不会提醒
  for (const x of items) if (adminCount(x) < seenOf[x.code]) { seenOf[x.code] = adminCount(x); setSeen(x.code, seenOf[x.code]); }
  // 有新回复的排最前
  items.sort((a, b) => (adminCount(b) - seenOf[b.code] > 0) - (adminCount(a) - seenOf[a.code] > 0));
  $("threads").replaceChildren(...items.map(it => threadCard(it, seenOf[it.code])));
  $("mine").hidden = items.length === 0;
  syncDot();
}

// ---- 用取件码打开一条对话
async function openCode(code) {
  addCode(code, 0);
  expanded.clear(); expanded.add(code);
  if (!wide.matches) location.hash = "mine";
  await refreshMine();
  enterThread();
  document.querySelector("#threads .thread.open")?.scrollIntoView({ block: "nearest" });
}

// ---- 手机上「写信」和「看回复」是两屏，看回复的网址是 /#mine
function showView() {
  const mine = location.hash === "#mine";
  document.body.classList.toggle("view-mine", mine);
  $("topTitle").textContent = mine ? "看回复" : "匿名信箱";
  for (const a of document.querySelectorAll('a[href="/"], a[href="/#mine"]'))
    if ((a.getAttribute("href") === "/#mine") === mine) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
}
window.addEventListener("hashchange", () => { showView(); window.scrollTo(0, 0); });
showView();

$("forgetAll").addEventListener("click", async () => {
  const ok = await askConfirm({
    title: "清除这台设备上的记录？",
    text: "这台设备上不再显示这些对话。服务器上的对话还在，记下了取件码就能找回。",
    ok: "清除", danger: true });
  if (!ok) return;
  saveCodes([]); expanded.clear();
  $("sent").hidden = true; $("write").hidden = false;
  await refreshMine();
  toast("已清除本机记录");
});

// 切回这个页面时（比如从微信聊天切回来）自动刷新一次；回复写到一半就不刷，免得把字弄没
document.addEventListener("visibilitychange", () => {
  const typing = [...document.querySelectorAll("#threads textarea")].some(t => t.value.trim());
  if (!document.hidden && !typing) refreshMine();
});

// 已经在首页时点「写信」：回到写信的地方，不整页刷新（草稿还在）
for (const a of document.querySelectorAll('a[href="/"]')) a.addEventListener("click", e => {
  e.preventDefault();
  if (wide.matches) document.querySelector("#threads .thread.open .thread-head")?.click();
  $("sent").hidden = true; $("write").hidden = false;
  if (location.hash) { history.pushState(null, "", location.pathname); showView(); }
  window.scrollTo(0, 0);
});

// 电脑端：组别、类别收在小菜单里
for (const btn of document.querySelectorAll(".pop-btn")) btn.addEventListener("click", () => btn.parentNode.classList.toggle("on"));
const closePops = keep => { for (const o of document.querySelectorAll(".opt.on")) if (o !== keep) o.classList.remove("on"); };
document.addEventListener("click", e => closePops(e.target.closest(".opt")));
document.addEventListener("keydown", e => { if (e.key === "Escape") closePops(); });

function optGroup(id, list) {
  const opt = $(id).closest(".opt"), btn = opt.querySelector(".pop-btn");
  const sync = () => { btn.textContent = g.value || btn.dataset.name; btn.setAttribute("aria-pressed", String(!!g.value)); };
  const g = chipGroup($(id), list.map(x => [x, x]), () => { sync(); opt.classList.remove("on"); });
  return { get value() { return g.value; }, set value(v) { g.value = v; sync(); } };
}

setupConfig().catch(() => {});
let pending = null;
try { pending = sessionStorage.getItem(OPEN_KEY); sessionStorage.removeItem(OPEN_KEY); } catch (_) { /* 忽略 */ }
if (pending) openCode(pending); else refreshMine();

// 加急打开时整行变成强调色（老浏览器不支持 :has，所以用 class）
function syncUrgent() {
  const sw = document.getElementById("urgent");
  if (sw) sw.closest(".urgent-row").classList.toggle("on", sw.checked);
}
document.getElementById("urgent")?.addEventListener("change", syncUrgent);
