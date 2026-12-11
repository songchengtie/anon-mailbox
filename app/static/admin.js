"use strict";

const $ = id => document.getElementById(id);
// 口令只放在这个标签页的 sessionStorage 里；浏览器不让用时就只放内存
const session = {
  get() { try { return sessionStorage.getItem("anonmb.admin") || ""; } catch (_) { return ""; } },
  set(v) { try { sessionStorage.setItem("anonmb.admin", v); } catch (_) { /* 忽略 */ } },
  clear() { try { sessionStorage.removeItem("anonmb.admin"); } catch (_) { /* 忽略 */ } },
};
let token = session.get();
const expanded = new Set();

async function adminApi(path, opts = {}) {
  try { return await api(path, { ...opts, token }); }
  catch (e) {
    if (e.status === 401) { logout(); $("loginMsg").textContent = "口令失效，请重新输入"; }
    throw e;
  }
}

function logout() {
  token = ""; session.clear();
  $("panel").hidden = true; $("login").hidden = false;
  document.body.classList.remove("in");
  $("threads").replaceChildren();  // 电脑端右边可能还开着一条对话，退出时一起收掉
}

$("loginBtn").addEventListener("click", async () => {
  token = $("token").value.trim();
  if (!token) { $("loginMsg").textContent = "先输入口令"; return; }
  setLoading($("loginBtn"), true);
  try {
    await api("/api/admin/threads", { token });
    session.set(token);
    $("token").value = ""; $("loginMsg").textContent = "";
    showPanel();
  } catch (e) { $("loginMsg").textContent = e.message; token = ""; }
  finally { setLoading($("loginBtn"), false); }
});
$("token").addEventListener("keydown", e => { if (e.key === "Enter") $("loginBtn").click(); });
$("logout").addEventListener("click", logout);
$("refresh").addEventListener("click", async () => {
  setLoading($("refresh"), true);
  try { await refresh(); toast("已刷新"); } catch (e) { toast(e.message); }
  finally { setLoading($("refresh"), false); }
});

$("filterBtn").addEventListener("click", () => {
  const open = $("filters").hidden;
  $("filters").hidden = !open; $("filterBtn").setAttribute("aria-expanded", String(open));
});

let allItems = [], posts = [];
let tab = "letters";
let fTeam = null, fCategory = null;

async function loadFilters() {
  if (fTeam) return;
  const cfg = await api("/api/config");
  const opts = list => [["", "全部"], ...list.map(x => [x, x]), ["-", "没填"]];
  fTeam = chipGroup($("fTeam"), opts(cfg.teams), () => render());
  fCategory = chipGroup($("fCategory"), opts(cfg.categories), () => render());
  fTeam.value = ""; fCategory.value = "";
}

function matches(value, filter) {
  if (!filter) return true;
  if (filter === "-") return !value;
  return value === filter;
}

function showPanel() {
  $("login").hidden = true; $("panel").hidden = false;
  document.body.classList.add("in");
  loadFilters().then(render).catch(() => {});
  refresh().catch(e => toast(e.message));
}

function countUnread() {
  $("statUnread").textContent = allItems.filter(x => x.unread).length;
}

async function refresh() {
  const [letters, board] = await Promise.all([adminApi("/api/admin/threads"), adminApi("/api/admin/posts")]);
  allItems = letters.items; posts = board.items;
  countUnread();
  $("statAll").textContent = allItems.length;
  $("statPub").textContent = allItems.filter(x => x.published).length;
  render();
}

function emptyState(title, text) {
  const t = document.createElement("template");
  t.innerHTML = '<svg viewBox="0 0 120 96" aria-hidden="true"><rect x="14" y="30" width="92" height="58" rx="12" fill="currentColor" opacity=".08"/><rect x="26" y="18" width="68" height="50" rx="8" fill="currentColor" opacity=".14"/><path d="M14 48 60 74l46-26v28a12 12 0 0 1-12 12H26a12 12 0 0 1-12-12Z" fill="currentColor" opacity=".2"/></svg>';
  return el("div", { class: "card empty" }, t.content.firstChild, el("b", { text: title }), text);
}

function countPending() {
  const n = posts.flatMap(p => p.comments).filter(c => !c.approved).length;
  $("tabPosts").textContent = n ? `帖子 · ${n} 条待审` : "帖子";
}

for (const [id, name] of [["tabLetters", "letters"], ["tabPosts", "posts"]])
  $(id).addEventListener("click", () => { tab = name; render(); });

function render() {
  $("letters").hidden = $("filterBtn").hidden = tab !== "letters"; $("composer").hidden = tab !== "posts";
  $("tabLetters").setAttribute("aria-pressed", String(tab === "letters"));
  $("tabPosts").setAttribute("aria-pressed", String(tab === "posts"));
  countPending();
  if (tab === "posts") {
    $("summary").textContent = "没通过的评论只有你能看到";
    $("threads").replaceChildren(...posts.map(postCard));
    if (!posts.length) $("threads").append(emptyState("还没有帖子", "发一条，或者从信件里选一段对话上墙。"));
    return;
  }
  const tv = fTeam ? fTeam.value : "", cv = fCategory ? fCategory.value : "";
  // 筛选的时候"全部"那颗也亮着更直观
  for (const [g, v] of [[$("fTeam"), tv], [$("fCategory"), cv]]) {
    const all = g.querySelector('[data-value=""]');
    if (all) all.setAttribute("aria-pressed", String(!v));
  }
  $("filterBtn").textContent = ["筛选", ...[tv, cv].filter(Boolean).map(v => v === "-" ? "没填" : v)].join(" · ");
  const items = allItems.filter(t => matches(t.team, tv) && matches(t.category, cv));
  $("summary").textContent = (tv || cv) ? `筛出 ${items.length} 条` : `新留言和加急的排在前面`;
  $("threads").replaceChildren(...items.map(threadCard));
  if (!allItems.length) $("threads").append(emptyState("还没有人写信", "把链接发到群里，队员就能匿名写给你了。"));
  else if (!items.length) $("threads").append(emptyState("没有符合筛选的对话", "换个组别或类别看看。"));
}

function threadCard(t) {
  const meta = el("div", { class: "thread-meta" });
  meta.append(t.unread ? el("span", { class: "pill new", text: "新留言" }) : el("span", { class: "pill wait", text: "已读" }));
  if (t.urgent) meta.append(el("span", { class: "pill urgent", text: "加急" }));
  if (t.nudges > 0) meta.append(el("span", { class: "pill nudged", text: `被催 ${t.nudges} 次` }));
  if (t.published) meta.append(el("span", { class: "pill pub", text: "已上墙" }));
  else if (t.allow_public) meta.append(el("span", { class: "pill ok", text: "同意公开" }));
  if (t.closed) meta.append(el("span", { class: "pill done", text: "已结束" }));
  if (t.team) meta.append(el("span", { class: "pill tag", text: t.team + "组" }));
  if (t.category) meta.append(el("span", { class: "pill tag", text: t.category }));
  meta.append(el("span", { class: "time", text: `${t.count} 条 · ${relTime(t.last_member_at)}` }), icon("chev", "chev"));

  return listCard(t.id, meta, t.preview, async detail => {
    detail.replaceChildren(el("div", { class: "msg-line", text: "加载中…" }));
    try {
      fillDetail(detail, await adminApi(`/api/admin/threads/${t.id}`)); toBottom(detail);
      const dot = meta.querySelector(".pill.new");  // 看过了，列表上也马上变已读
      if (dot) { t.unread = false; dot.className = "pill wait"; dot.textContent = "已读"; countUnread(); }
    }
    catch (e) { detail.replaceChildren(el("div", { class: "msg-line error", text: e.message })); }
  });
}

// 列表里的一条，点开时用 load 往右边（手机上是下面）填内容
function listCard(key, meta, preview, load) {
  const card = el("div", { class: "card thread" });
  const head = el("button", { type: "button", class: "thread-head", "aria-expanded": "false" },
    meta, el("div", { class: "preview", text: preview }));
  const detail = el("div", { class: "thread-detail" }); detail.hidden = true;
  card.append(head, detail);
  const open = () => {
    expanded.add(key); detail.hidden = false; card.classList.add("open"); head.setAttribute("aria-expanded", "true");
    closeOthers(card);
    load(detail);
  };
  const close = () => {
    expanded.delete(key); detail.hidden = true; card.classList.remove("open"); head.setAttribute("aria-expanded", "false");
  };
  head.addEventListener("click", () => { if (detail.hidden) { open(); enterThread(); } else close(); });
  if (expanded.has(key)) open();
  return card;
}

// ---- 帖子和评论（试用）

autoGrow($("newPost"), 300);
$("newPost").addEventListener("input", () => { $("publishPost").disabled = !$("newPost").value.trim(); });
$("publishPost").addEventListener("click", async () => {
  setLoading($("publishPost"), true);
  try {
    await adminApi("/api/admin/posts", { method: "POST", body: { body: $("newPost").value.trim() } });
    $("newPost").value = ""; toast("已发布"); await refresh();
  } catch (e) { toast(e.message); }
  finally { setLoading($("publishPost"), false); $("publishPost").disabled = !$("newPost").value.trim(); }
});

function postCard(p) {
  const meta = el("div", { class: "thread-meta" });
  const drawMeta = () => {
    const wait = p.comments.filter(c => !c.approved).length, shown = p.comments.length - wait;
    meta.replaceChildren(
      wait ? el("span", { class: "pill new", text: `${wait} 条待审` }) : el("span", { class: "pill wait", text: shown ? `${shown} 条评论` : "没有评论" }),
      el("span", { class: "pill tag", text: p.thread_id ? "对话" : "我发的" }),
      ...(p.comments_open ? [] : [el("span", { class: "pill done", text: "评论已关" })]),
      el("span", { class: "time", text: relTime(p.created_at) }), icon("chev", "chev"));
  };
  drawMeta();
  return listCard("post" + p.id, meta, p.messages[0].body, detail => fillPost(detail, p, () => { drawMeta(); countPending(); }));
}

function fillPost(detail, p, changed) {
  // 审一条只改这一条，不整页刷新，连着审的时候位置不会跳
  const redraw = () => { changed(); fillPost(detail, p, changed); };
  const api = (path, method, body) => adminApi("/api/admin/" + path, { method, body });
  const list = p.comments.map(c => {
    const view = commentView(c);
    view.append(withTools(view.querySelector(".text"), { text: c.body, max: "500",
      save: async v => { await api(`comments/${c.id}`, "PUT", { body: v }); c.body = v; c.edited = true; redraw(); },
      before: c.approved ? [] : [toolBtn("通过", async () => { await api(`comments/${c.id}/approve`, "POST"); c.approved = true; redraw(); }, "yes")],
      after: [toolBtn("删掉", async () => { await api(`comments/${c.id}`, "DELETE"); p.comments = p.comments.filter(x => x !== c); redraw(); })] }));
    return view;
  });
  const bar = topBar(detail, p.messages[0].body,
    toolBtn(p.comments_open ? "关闭评论" : "打开评论", async () => {
      await api(`posts/${p.id}/open?comments=${!p.comments_open}`, "POST"); p.comments_open = !p.comments_open; redraw();
    }, "btn sm"),
    el("button", { type: "button", class: "btn danger sm", onclick: async () => {
      const ok = await askConfirm({ title: p.thread_id ? "从回复墙撤下？" : "删除这条帖子？",
        text: p.thread_id ? "下面的评论会一起删掉，原来的对话还在。" : "下面的评论会一起删掉，删了就找不回来。", ok: p.thread_id ? "撤下" : "删除", danger: true });
      if (!ok) return;
      try { await api(`posts/${p.id}`, "DELETE"); expanded.delete("post" + p.id); toast(p.thread_id ? "已撤下" : "已删除"); await refresh(); }
      catch (e) { toast(e.message); }
    } }, icon("trash"), p.thread_id ? "从墙上撤下" : "删除帖子"));
  detail.replaceChildren(bar,
    el("div", { class: "card qa" }, postEditor(p.id, p.messages, redraw), el("div", { class: "date", text: fmtTime(p.created_at) })),
    el("div", { class: "comments" }, ...(list.length ? list : [el("div", { class: "closed-note", text: "还没有人评论" })])),
    el("div", { class: "dock" }, sayBox("以管理员身份评论，直接公开", "500", async body => {
      p.comments.push(await api(`posts/${p.id}/comments`, "POST", { body }));
      redraw();
    })));
}

// ---- 「改」「去掉」这些小按钮

function toolBtn(text, run, cls) {
  const b = el("button", { type: "button", class: cls, text });
  b.addEventListener("click", async () => {
    b.disabled = true;
    try { await run(); } catch (e) { toast(e.message); }
    finally { b.disabled = false; }
  });
  return b;
}

// 给一段文字（气泡、评论、帖子）配一排按钮，点「改」就地变成输入框。save(新文字) 负责存和重画
function withTools(node, { text, save, max = "2000", right, before = [], after = [], onEdit = () => {} }) {
  const tools = el("div", { class: "bubble-tools" + (right ? " right" : "") });
  const idle = () => tools.replaceChildren(...before, toolBtn("改", edit), ...after);
  function edit() {
    const ta = el("textarea", { class: "bubble-edit", rows: "1", maxlength: max });
    ta.value = text;
    const fit = autoGrow(ta, 400);
    node.replaceWith(ta); fit(); ta.focus(); onEdit();
    tools.replaceChildren(
      toolBtn("改好了", async () => {
        if (!ta.value.trim()) throw new Error("不能是空的");
        await save(ta.value.trim());
      }, "yes"),
      toolBtn("不改了", () => { ta.replaceWith(node); idle(); onEdit(); }));
  }
  idle();
  return tools;
}

// 墙上的一条帖子，每一句都能直接改、直接去掉
function postEditor(postId, messages, redraw) {
  const body = postBody(messages), box = el("div", {}, body);
  const put = (index, text) => adminApi(`/api/admin/posts/${postId}`, { method: "PUT", body: { index, body: text } });
  const bubbles = body.matches(".chat");
  (bubbles ? [...body.children] : [body]).forEach((node, i) => node.after(withTools(node, {
    text: messages[i].body, right: bubbles && messages[i].sender === "admin",
    save: async v => { await put(i, v); messages[i].body = v; redraw(); },
    after: messages.length < 2 ? [] : [toolBtn("去掉", async () => { await put(i, ""); messages.splice(i, 1); redraw(); })],
  })));
  return box;
}

// 标题和几个操作。手机上操作收在 ⋯ 里
function topBar(detail, title, ...actions) {
  return threadTop(detail, el("div", { class: "title", text: title }), el("div", { class: "actions" }, ...actions));
}

function fillDetail(detail, d) {
  detail.replaceChildren(topBar(detail, d.messages[0] ? d.messages[0].body : "",
    el("button", { type: "button", class: "btn sm", text: d.closed ? "重新打开对话" : "结束对话", onclick: async () => {
      await adminApi(`/api/admin/threads/${d.id}/close?closed=${!d.closed}`, { method: "POST" });
      toast(d.closed ? "已重新打开" : "已结束对话"); await refresh();
    } }),
    el("button", { type: "button", class: "btn danger sm", onclick: async () => {
      const ok = await askConfirm({ title: `删除 #${d.id} 整条对话？`,
        text: "删了就找不回来，提问人那边也会消失。", ok: "删除", danger: true });
      if (!ok) return;
      await adminApi(`/api/admin/threads/${d.id}`, { method: "DELETE" }); expanded.delete(d.id);
      toast("已删除"); await refresh();
    } }, icon("trash"), "删除")));
  const chat = el("div", { class: "chat" });
  renderChat(chat, d.messages, "admin");
  [...chat.children].forEach((b, i) => {
    const m = d.messages[i], path = `/api/admin/messages/${m.id}`;
    if (m.sender !== "admin") return;
    b.after(withTools(b, { text: m.body, right: true,
      save: async v => {
        await adminApi(path, { method: "PUT", body: { body: v } });
        m.body = v; m.edited = true; fillDetail(detail, d);
      },
      after: [toolBtn("撤回", async () => {
        if (!await askConfirm({ title: "撤回这条回复？", text: "提问人那边也会消失。", ok: "撤回", danger: true })) return;
        await adminApi(path, { method: "DELETE" }); toast("已撤回"); await refresh();
      })] }));
  });
  detail.append(chat);

  detail.append(wallBox(detail, d));

  // 回复
  detail.append(el("div", { class: "dock" }, d.closed
    ? el("div", { class: "closed-note", text: "这条对话已结束，提问人不能再追加。重新打开后才能继续回复。" })
    : sayBox("回复（只有提问人能看到）", "2000", async body => {
      await adminApi(`/api/admin/threads/${d.id}/reply`, { method: "POST", body: { body } });
      toast("已回复"); await refresh();
    })));
}

// ---- 上墙：选气泡 → 预览（可以改公开的那份文字）→ 发布

const wallOpen = new Set();  // 哪几条的「改文字」是展开的，刷新后保持

function wallBox(detail, d) {
  if (!d.allow_public)
    return el("div", { class: "publish locked", text: "提问人没有打开「可以公开」，这条只能私聊回复。" });
  const box = el("div", { class: "publish" }, el("h3", {}, icon("globe"), d.published ? "已在回复墙上" : "提问人同意公开，要不要上墙由你决定"));
  const row = el("div", { class: "row" });
  const pick = () => wallPicker(detail, d);
  if (d.published) {
    const editor = postEditor(d.post_id, d.public_items, refresh);
    editor.hidden = !wallOpen.has(d.id);
    const fold = el("button", { type: "button", class: "btn primary sm", onclick: () => {
      editor.hidden ? wallOpen.add(d.id) : wallOpen.delete(d.id);
      editor.hidden = !editor.hidden; label(); toBottom(detail);
    } });
    const label = () => { fold.textContent = editor.hidden ? "改文字" : "收起"; };
    label();
    row.append(fold, el("button", { type: "button", class: "btn tinted sm", text: "重新选", onclick: pick }), el("span", { class: "spacer" }),
      el("button", { type: "button", class: "btn danger sm", text: "从墙上撤下", onclick: async () => {
        const ok = await askConfirm({ title: "从回复墙撤下？", text: "下面的评论会一起删掉，原来的对话还在。", ok: "撤下", danger: true });
        if (!ok) return;
        try { await adminApi(`/api/admin/threads/${d.id}/unpublish`, { method: "POST" }); toast("已撤下"); await refresh(); }
        catch (e) { toast(e.message); }
      } }));
    box.append(editor);
  } else {
    box.append(el("div", { class: "notice", text: "骂人、影响团结、点名或针对具体队员的内容不要公开，私聊处理就好。" }));
    row.append(el("button", { type: "button", class: "btn primary sm", text: "选几句上墙", onclick: pick }));
  }
  box.append(row);
  return box;
}

function wallPicker(detail, d) {
  const ids = new Set(d.messages.map(m => m.id));
  // 选中的消息编号 → 公开的文字（默认是原话，预览里可以改）
  const picked = new Map(d.public_items.filter(x => ids.has(x.id)).map(x => [x.id, x.body]));

  function choose() {
    const chat = el("div", { class: "chat picking" });
    renderChat(chat, d.messages, "admin");
    const bubbles = [...chat.children];
    const all = el("button", { type: "button", class: "btn sm", onclick: () => {
      const clear = picked.size === d.messages.length;
      for (const m of d.messages) clear ? picked.delete(m.id) : picked.has(m.id) || picked.set(m.id, m.body);
      sync();
    } });
    const next = el("button", { type: "button", class: "btn primary", onclick: preview });
    const sync = () => {
      bubbles.forEach((b, i) => b.setAttribute("aria-checked", String(picked.has(d.messages[i].id))));
      all.textContent = picked.size === d.messages.length ? "全不选" : "全选";
      next.textContent = picked.size ? `预览 ${picked.size} 句` : "点气泡来选";
      next.disabled = !picked.size;
    };
    bubbles.forEach((b, i) => {
      const m = d.messages[i];
      const toggle = () => { picked.delete(m.id) || picked.set(m.id, m.body); sync(); };
      b.setAttribute("role", "checkbox"); b.tabIndex = 0;
      b.addEventListener("click", toggle);
      b.addEventListener("keydown", e => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); toggle(); } });
    });
    detail.replaceChildren(chat, el("div", { class: "pick-bar" },
      el("button", { type: "button", class: "btn sm", text: "取消", onclick: () => fillDetail(detail, d) }),
      all, el("span", { class: "spacer" }), next));
    sync();
  }

  function preview() {
    const items = d.messages.filter(m => picked.has(m.id));
    if (!items.length) { choose(); return; }
    const chat = el("div", { class: "chat" });
    renderChat(chat, items.map(m => ({ sender: m.sender, body: picked.get(m.id) })), "wall");
    [...chat.children].forEach((b, i) => {
      const m = items[i];
      b.after(withTools(b, { text: picked.get(m.id), right: m.sender === "admin",
        onEdit: () => { pub.disabled = !!chat.querySelector(".bubble-edit"); },  // 没改完不让发
        save: v => { picked.set(m.id, v); preview(); },
        after: [toolBtn("去掉", () => { picked.delete(m.id); preview(); })] }));
    });
    const pub = el("button", { type: "button", class: "btn primary", text: d.published ? "更新回复墙" : "发布到回复墙", onclick: async () => {
      setLoading(pub, true);
      try {
        await adminApi(`/api/admin/threads/${d.id}/publish`, { method: "POST", body: {
          items: items.map(m => picked.get(m.id) === m.body ? { id: m.id } : { id: m.id, body: picked.get(m.id) }) } });
        toast(d.published ? "回复墙已更新" : "已发布到回复墙"); await refresh();
      } catch (e) { toast(e.message); setLoading(pub, false); }
    } });
    detail.replaceChildren(
      el("div", { class: "notice", text: "别人在回复墙上看到的就是下面这样。有名字、能认出是谁的地方点「改」，只改公开的这份，原对话不变。" }),
      el("div", { class: "card qa" }, chat),
      el("div", { class: "pick-bar" },
        el("button", { type: "button", class: "btn sm", text: "回去重选", onclick: choose }),
        el("span", { class: "spacer" }), pub));
  }

  choose();
}

if (token) showPanel();
