// 公共小工具。所有用户内容都用 textContent 写进页面，不用 innerHTML。
// 下面 ICONS 里的 SVG 是写死的常量，不含任何用户内容。
"use strict";

async function api(path, { method = "GET", body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = "Bearer " + token;
  let res;
  try {
    res = await fetch(path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "omit", cache: "no-store",
    });
  } catch (_) {
    const err = new Error("网络好像断了，稍后再试"); err.status = 0; throw err;
  }
  const mine = document.documentElement.dataset.version, now = mine && res.headers.get("X-Page-Version");
  if (mine && now && mine !== now) staleNotice();
  let data = null;
  try { data = await res.json(); } catch (_) { /* 空响应 */ }
  if (!res.ok) {
    let msg = "出错了（" + res.status + "）";
    if (data && typeof data.detail === "string") msg = data.detail;
    else if (res.status === 422) msg = "内容太长或格式不对";
    else if (res.status === 429) msg = "操作太频繁了，歇一会儿再试";
    const err = new Error(msg); err.status = res.status; throw err;
  }
  return data;
}

// 这个页面开着的时候网站更新了。不自动刷新，免得冲掉没写完的字
function staleNotice() {
  if (document.querySelector(".stale")) return;
  document.body.append(el("button", { type: "button", class: "stale", text: "网页更新了，点这里刷新", onclick: () => location.reload() }));
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  more: '<circle cx="12" cy="5" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="19" r="1.8" fill="currentColor"/>',
  send: '<path d="M12 19V5M6 11l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
  chev: '<path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" fill="none" stroke="currentColor" stroke-width="1.8"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15Z M10 20.5a2.2 2.2 0 0 0 4 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  globe: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3Z" fill="none" stroke="currentColor" stroke-width="1.8"/>',
};

function icon(name, cls = "") {
  const t = document.createElement("template");
  t.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" class="' + cls + '">' + ICONS[name] + "</svg>";
  return t.content.firstChild;
}

// 绝对时间，精确到分钟
function fmtTime(ts) {
  if (!ts) return "";
  return new Date(ts * 1000).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

// "刚刚 / 5 分钟前 / 昨天 14:30 / 3月2日"
function relTime(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000), now = new Date();
  const diff = (now - d) / 1000;
  if (diff < 90) return "刚刚";
  if (diff < 3600) return Math.round(diff / 60) + " 分钟前";
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (d >= day) return "今天 " + hm;
  if (d >= new Date(day - 86400000)) return "昨天 " + hm;
  if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + "月" + d.getDate() + "日";
  return d.getFullYear() + "年" + (d.getMonth() + 1) + "月" + d.getDate() + "日";
}

// 聊天气泡。viewer 是 "member"、"admin" 或 "wall"（回复墙）。自己发的在右边，墙上管理员在右边。
function renderChat(container, messages, viewer) {
  container.replaceChildren();
  for (const m of messages) {
    const mine = (viewer !== "member") === (m.sender === "admin");
    let who;
    if (m.sender === "admin") who = viewer === "admin" ? "我" : "管理员";
    else who = viewer === "member" ? "我" : "匿名队员";
    container.append(el("div", { class: "bubble " + (mine ? "me" : "them") },
      el("span", { class: "meta", text: m.created_at ? who + " · " + relTime(m.created_at) + (m.edited ? " · 改过" : "") : who }),
      document.createTextNode(m.body)));
  }
}

// 一条帖子的正文：管理员自己发的就是一段字，对话上墙的是气泡
function postBody(messages) {
  if (messages.length === 1 && messages[0].sender === "admin")
    return el("div", { class: "post-text" }, el("span", { class: "meta", text: "管理员" }), messages[0].body);
  const chat = el("div", { class: "chat" });
  renderChat(chat, messages, "wall");
  return chat;
}

function commentView(c) {
  const edited = !c.edited ? "" : c.sender === "admin" ? " · 改过" : " · 管理员改过";
  return el("div", { class: "comment " + c.sender + (c.approved === false ? " pending" : "") },
    el("span", { class: "meta", text: (c.sender === "admin" ? "管理员" : "匿名队员") + " · " + relTime(c.created_at) + edited }),
    el("div", { class: "text", text: c.body }));
}

// 一行输入框 + 发送按钮。submit(文字) 成功后清空
function sayBox(placeholder, maxlength, submit) {
  const ta = el("textarea", { autocomplete: "off", placeholder, maxlength, rows: "1" });
  const fit = autoGrow(ta);
  const btn = el("button", { type: "button", class: "send-icon", "aria-label": "发送", disabled: true }, icon("send"));
  ta.addEventListener("input", () => { btn.disabled = !ta.value.trim(); });
  btn.addEventListener("click", async () => {
    const body = ta.value.trim(); if (!body) return;
    btn.disabled = true;
    try { await submit(body); ta.value = ""; fit(); }
    catch (e) { toast(e.message); btn.disabled = false; }
  });
  enterToSend(ta, btn);
  return el("div", { class: "reply-box" }, ta, btn);
}

// ---- 点开的对话：电脑上铺在右边，手机上铺满整屏，一次只开一条（布局在 style.css）
const wide = window.matchMedia ? window.matchMedia("(min-width: 900px)") : { matches: false };

// 点开一条就收起别的。列表刷新重建卡片时 card 还没放进页面，这时不动，免得把正在看的那条关掉
function closeOthers(card) {
  if (!card.isConnected) return;
  for (const c of document.querySelectorAll("#threads .thread.open"))
    if (c !== card) c.querySelector(".thread-head").click();
}
function toBottom(detail) {
  requestAnimationFrame(() => { detail.scrollTop = detail.scrollHeight; });
}

// 手机上点开对话时往浏览记录里塞一步，这样按手机的返回键是退回列表，不是离开网站
function enterThread() {
  if (!wide.matches) history.pushState({ thread: true }, "");
}
function closeThread() { document.querySelector("#threads .thread.open .thread-head")?.click(); }
window.addEventListener("popstate", () => { if (!wide.matches && !history.state?.thread) closeThread(); });

// 对话最上面那条：手机上左边是返回、右边是 ⋯，中间放 children
function threadTop(detail, ...children) {
  return el("div", { class: "thread-top" },
    el("button", { type: "button", class: "round only-m", "aria-label": "返回",
      onclick: () => history.state?.thread ? history.back() : closeThread() }, icon("back")),
    ...children,
    el("button", { type: "button", class: "round only-m more-btn", "aria-label": "更多", onclick: () => detail.classList.toggle("more") }, icon("more")));
}
document.addEventListener("click", e => {
  if (e.target.closest(".more-btn, .thread-foot, .thread-top .actions .switch")) return;
  for (const d of document.querySelectorAll(".thread-detail.more")) d.classList.remove("more");
});

// 电脑上回车发送，Shift+回车换行；输入法选字时的回车不算。手机上回车还是换行。
function enterToSend(ta, btn) {
  ta.addEventListener("keydown", e => {
    if (!wide.matches || e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (!btn.disabled) btn.click();
  });
}

// 单选标签：再点一次取消。返回 { get value, set value }
function chipGroup(container, options, onChange) {
  let value = "";
  const buttons = options.map(([val, label]) => {
    const b = el("button", { type: "button", class: "chip", "aria-pressed": "false", "data-value": val, text: label });
    b.addEventListener("click", () => { set(value === val ? "" : val); if (onChange) onChange(value); });
    return b;
  });
  container.replaceChildren(...buttons);
  function set(v) {
    value = v;
    for (const b of buttons) b.setAttribute("aria-pressed", String(b.dataset.value === v));
  }
  return { get value() { return value; }, set value(v) { set(v); } };
}

// 输入框随内容长高
function autoGrow(ta, max = 160) {
  const fit = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight + 2, max) + "px"; };
  ta.addEventListener("input", fit);
  return fit;
}

// 底部提示条
let toastTimer = null;
function toast(text) {
  let t = document.querySelector(".toast");
  if (!t) { t = el("div", { class: "toast", role: "status", "aria-live": "polite" }); document.body.append(t); }
  t.textContent = text;
  requestAnimationFrame(() => t.classList.add("on"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), 2200);
}

// 弹出层。build(关闭函数) 返回里面的内容；点外面或按 Esc 等于 false
function openSheet(build) {
  return new Promise(resolve => {
    const done = v => { bg.remove(); document.removeEventListener("keydown", onKey); resolve(v); };
    const onKey = e => { if (e.key === "Escape") done(false); };
    const bg = el("div", { class: "sheet-bg" }, build(done));
    bg.addEventListener("click", e => { if (e.target === bg) done(false); });
    document.addEventListener("keydown", onKey);
    document.body.append(bg);
    bg.querySelector("input, .btn").focus();
  });
}

// 页内确认框，代替 confirm()（微信里 confirm 会显示网址，很难看）
function askConfirm({ title, text, ok = "确定", danger = false }) {
  return openSheet(done => el("div", { class: "sheet", role: "dialog", "aria-modal": "true" },
    el("div", { class: "panel" },
      el("div", { class: "msg" }, title ? el("h3", { text: title }) : null, el("p", { text })),
      el("button", { type: "button", class: "btn " + (danger ? "danger solid" : "primary"), text: ok, onclick: () => done(true) })),
    el("button", { type: "button", class: "btn ghost", text: "取消", onclick: () => done(false) })));
}

// 复制（微信内置浏览器里 clipboard API 不一定能用，准备退路）
async function copyText(text, selectEl) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; }
  } catch (_) { /* 走退路 */ }
  if (!ok) {
    const ta = el("textarea", { readonly: "" }); ta.value = text; ta.className = "offscreen";
    document.body.append(ta); ta.select();
    try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
    ta.remove();
  }
  if (ok) toast("已复制取件码");
  else {
    if (selectEl) window.getSelection().selectAllChildren(selectEl);
    toast("没能自动复制，长按取件码手动复制");
  }
  return ok;
}

function setLoading(btn, on) { btn.classList.toggle("loading", on); btn.disabled = on; }

// ---- 左上角的菜单
(() => {
  const btn = document.getElementById("menuBtn");
  if (!btn) return;
  const menu = document.getElementById("menu");
  const scrim = el("div", { class: "menu-scrim" });
  document.body.append(scrim);
  const set = on => { document.body.classList.toggle("menu-open", on); btn.setAttribute("aria-expanded", String(on)); };
  btn.addEventListener("click", () => set(!document.body.classList.contains("menu-open")));
  scrim.addEventListener("click", () => set(false));
  menu.addEventListener("click", e => { if (e.target.closest("a")) set(false); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") set(false); });
})();

// ---- 取件码输入框（队员的每个页面都有）。在别的页面输的，回首页打开
const OPEN_KEY = "anonmb.open";
(() => {
  const form = document.getElementById("codeBox");
  if (!form) return;
  const input = document.getElementById("codeInput"), btn = document.getElementById("codeBtn"), msg = document.getElementById("codeMsg");
  const tidy = v => v.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8).replace(/^(.{4})(.)/, "$1-$2");
  input.addEventListener("input", e => {
    msg.textContent = "";
    if (e.isComposing || input.selectionStart !== input.value.length) return;  // 在中间改字时不动光标
    input.value = tidy(input.value);
  });
  form.addEventListener("submit", async e => {
    e.preventDefault();
    const code = tidy(input.value);
    if (code.length !== 9) { msg.textContent = "取件码是 8 位，比如 7K3Q-9XPA"; input.focus(); return; }
    setLoading(btn, true);
    try {
      await api("/api/thread/view", { method: "POST", body: { code } });
      input.value = ""; msg.textContent = "";
      if (typeof openCode === "function") { await openCode(code); return; }
      // 取件码不放进网址，免得留在浏览记录里
      sessionStorage.setItem(OPEN_KEY, code);
      const a = el("a", { href: "/#mine" }); document.body.append(a); a.click();
    } catch (e) { msg.textContent = e.message; }
    finally { setLoading(btn, false); }
  });
})();

// ---- 更新提醒：版本号只存在本机，服务器不知道谁看过
const VERSION_KEY = "anonmb.version";

function newerThan(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

function showUpdate(version, items) {
  return openSheet(done => el("div", { class: "sheet update", role: "dialog", "aria-modal": "true" },
    el("div", { class: "panel" },
      el("div", { class: "msg" },
        el("h3", { text: "有新版本" }),
        el("div", { class: "ver", text: version }),
        el("ul", { class: "changes" }, ...items.slice(0, 4).map(t => el("li", { text: t })))),
      el("button", { type: "button", class: "btn primary", text: "看看改了什么", onclick: () => done(true) })),
    el("button", { type: "button", class: "btn ghost", text: "知道了", onclick: () => done(false) })));
}

async function checkUpdate() {
  let store;
  try { store = window.localStorage; store.getItem(VERSION_KEY); } catch (_) { return; }
  let log;
  try { log = await api("/api/changelog"); } catch (_) { return; }
  const seen = store.getItem(VERSION_KEY);
  try { store.setItem(VERSION_KEY, log.version); } catch (_) {}
  if (!seen || !newerThan(log.version, seen)) return;   // 第一次来不弹，只记下版本
  const items = [];
  for (const e of log.entries) {
    if (!newerThan(e.version, seen)) break;
    items.push(...e.items);
  }
  if (await showUpdate(log.version, items)) location.href = window.MB_CHANGELOG_URL || "/changelog";
}

if (document.body && !document.body.hasAttribute("data-no-update")) checkUpdate();
