// 预览专用：用假数据代替服务器。真部署时不会用到这个文件。
"use strict";
(function () {
  const ALPHA = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  const TEAMS = ["机械", "算法", "电控", "运营", "硬件"];
  const CATS = ["训练安排", "管理与沟通", "技术方向", "资源与经费", "人际关系", "其他"];
  const MEMBER_CODES = ["7K3Q-9XPA", "M4TR-2HWE"];
  const CHANGELOG = /*CHANGELOG*/null;
  const PAGE = location.pathname.split("/").pop();
  window.MB_CHANGELOG_URL = "changelog.html";

  let msgId = 0;
  function makeDb() {
    const now = Math.floor(Date.now() / 60000) * 60;
    const H = 3600, D = 86400;
    const t = (id, code, o, msgs) => ({ id, code, team: "", category: "", allow_public: false, closed: false,
      unread: false,
      urgent: false, nudges: 0, last_nudge_at: null, ...o,
      messages: msgs.map(([sender, body, ago]) => ({ id: ++msgId, sender, body, created_at: now - ago })) });
    const qa = (q, a) => [{ sender: "member", body: q }, { sender: "admin", body: a }];
    const post = (id, thread_id, ago, messages, comments = []) => ({ id, thread_id, messages, comments_open: true, created_at: now - ago,
      comments: comments.map(([sender, body, ago, approved]) => ({ id: ++msgId, sender, body, approved, created_at: now - ago })) });
    return { nextId: 15, nextPost: 4, posts: [
      post(3, null, 2 * H, [{ sender: "admin", body: "周日早上的训练想改到下午两点，大家觉得行不行？" }], [
        ["member", "支持，周六调车太晚了。", H, true], ["admin", "那先试两周。", 50 * 60, true], ["member", "下午我有课……", 20 * 60, false]]),
      post(2, 11, 3 * D, qa("往年的视觉识别代码能不能开放给新人参考？",
        "可以。下周会把往年的识别代码和说明文档整理好放进队内网盘，组长会在群里通知。")),
      post(1, 9, 6 * D, qa("实验室的工具总是找不到，能不能管一下？",
        "从这周起工具墙按编号归位，每晚值日的同学检查一次。缺了什么直接在群里说。")),
    ], threads: [
      t(14, "M4TR-2HWE", { category: "资源与经费", unread: true, urgent: true }, [
        ["member", "报销流程太慢了，垫的钱一个多月还没回来。能不能每两周统一报一次？", 3 * H]]),
      t(13, "Q8NE-5BKW", { team: "机械", category: "管理与沟通", unread: true, allow_public: true,
        nudges: 1, last_nudge_at: now - 10 * 60 }, [
        ["member", "新生考核的任务说明太简略了，很多人第一周都不知道从哪开始。能不能出个入门清单？", 40 * 60]]),
      t(12, "7K3Q-9XPA", { team: "电控", category: "训练安排", allow_public: true }, [
        ["member", "训练能不能别排在周日早上？好多人周六晚上调车到很晚，第二天根本起不来。", 2 * D],
        ["admin", "收到，这个确实是问题。下周开始周日训练改到下午两点，周六晚上十一点前收工。", 1 * D]]),
      t(10, "HX7M-3RVD", { team: "运营", category: "人际关系" }, [
        ["member", "有个学长开会总是当众批评人，说话很冲，大家都不太敢发言了。", 26 * H],
        ["admin", "谢谢你说出来。我会私下找他聊，不会提到是谁反映的。之后如果还这样，再来这里说。", 20 * H]]),
      t(11, "B2WJ-8TQS", { team: "算法", category: "技术方向", allow_public: true }, [
        ["member", "视觉组能不能开放一下往年的代码？自己从零写太慢了", 4 * D],
        ["admin", "可以，下周整理好放网盘。", 3 * D]]),
      t(9, "R6PC-4YGN", { category: "资源与经费", allow_public: true, closed: true }, [
        ["member", "螺丝刀扳手天天找不到，到底谁拿走了不放回？？", 7 * D],
        ["admin", "这周就把工具墙弄起来，按编号放。", 6 * D]]),
    ] };
  }

  const err = (status, detail) => ({ status, data: { detail } });
  const ok = data => ({ status: 200, data });
  const canNudge = t => !t.closed && (t.last_nudge_at == null || Math.floor(Date.now() / 1000) - t.last_nudge_at >= 86400);
  const postOf = (db, t) => db.posts.find(p => p.thread_id === t.id);
  const pub = (db, t) => ({ messages: t.messages, allow_public: t.allow_public, closed: t.closed, published: !!postOf(db, t),
    public_items: postOf(db, t)?.messages || [], post_id: postOf(db, t)?.id, urgent: !!t.urgent, can_nudge: canNudge(t) });
  const norm = c => String(c || "").toUpperCase().replace(/[^0-9A-Z]/g, "");

  function handle(db, method, path, body, token) {
    const now = Math.floor(Date.now() / 60000) * 60;
    const byCode = c => db.threads.find(t => norm(t.code) === norm(c));
    const byId = id => db.threads.find(t => t.id === id);
    const clean = s => String(s || "").trim();
    if (path === "/api/config") return ok({ turnstile_sitekey: "", max_len: 2000, teams: TEAMS, categories: CATS });
    if (path === "/api/wall") return ok({ items: [...db.posts].sort((a, b) => b.created_at - a.created_at)
      .map(p => ({ ...p, comments: p.comments.filter(c => c.approved) })) });
    const comment = path.match(/^\/api\/posts\/(\d+)\/comments$/);
    if (comment) {
      const p = db.posts.find(x => x.id === Number(comment[1])), text = clean(body.body);
      if (!p) return err(404, "这条帖子已经撤下了");
      if (!p.comments_open) return err(409, "这条帖子的评论已经关了");
      p.comments.push({ id: ++msgId, sender: "member", body: text, approved: false, created_at: now });
      return ok({ ok: true });
    }
    if (path === "/api/threads" && method === "POST") {
      const text = clean(body.body);
      if (!text) return err(400, "内容不能为空");
      let code = "";
      for (let i = 0; i < 8; i++) code += ALPHA[Math.floor(Math.random() * ALPHA.length)];
      code = code.slice(0, 4) + "-" + code.slice(4);
      db.threads.unshift({ id: db.nextId++, code, team: body.team || "", category: body.category || "",
        allow_public: !!body.allow_public, closed: false, unread: true, urgent: !!body.urgent, nudges: 0, last_nudge_at: null,
        messages: [{ id: ++msgId, sender: "member", body: text, created_at: now }] });
      return ok({ code });
    }
    if (path === "/api/thread/view") { const t = byCode(body.code); return t ? ok(pub(db, t)) : err(404, "取件码不对，检查一下有没有抄错"); }
    if (path === "/api/threads/mine") return ok({ items: (body.codes || []).map(c => {
      const t = byCode(c); return t ? { code: c, found: true, ...pub(db, t) } : { code: c, found: false }; }) });
    if (path === "/api/thread/reply") {
      const t = byCode(body.code); if (!t) return err(404, "取件码不对，检查一下有没有抄错");
      if (t.closed) return err(409, "这条对话已经被管理员结束了，有新的事可以再写一封");
      const text = clean(body.body); if (!text) return err(400, "内容不能为空");
      t.messages.push({ id: ++msgId, sender: "member", body: text, created_at: now }); t.unread = true;
      return ok({ ok: true });
    }
    if (path === "/api/thread/nudge") {
      const t = byCode(body.code); if (!t) return err(404, "取件码不对，检查一下有没有抄错");
      if (t.closed) return err(409, "这条对话已经被管理员结束了，有新的事可以再写一封");
      if (!canNudge(t)) return err(429, "今天已经催过了，明天再催吧");
      t.nudges += 1; t.last_nudge_at = now; t.unread = true;
      return ok({ ok: true });
    }
    if (path === "/api/thread/consent") {
      const t = byCode(body.code); if (!t) return err(404, "取件码不对，检查一下有没有抄错");
      t.allow_public = !!body.allow_public;
      if (!t.allow_public) db.posts = db.posts.filter(p => p.thread_id !== t.id);
      return ok({ ok: true });
    }
    if (path.startsWith("/api/admin/")) {
      if (!token) return err(401, "管理口令不对");
      const lastMember = t => [...t.messages].reverse().find(m => m.sender === "member");
      if (path === "/api/admin/threads") return ok({ items: [...db.threads]
        .sort((a, b) => (b.unread - a.unread) || ((b.urgent || b.nudges > 0) - (a.urgent || a.nudges > 0))
          || (lastMember(b).created_at - lastMember(a).created_at))
        .map(t => ({ id: t.id, created_at: t.messages[0].created_at, last_member_at: lastMember(t).created_at,
          allow_public: t.allow_public, closed: t.closed, published: !!postOf(db, t), team: t.team, category: t.category,
          unread: t.unread, urgent: !!t.urgent, nudges: t.nudges, count: t.messages.length, preview: t.messages[t.messages.length - 1].body.slice(0, 60) })) });
      if (path === "/api/admin/posts" && method === "GET") return ok({ items: [...db.posts].sort((a, b) => b.created_at - a.created_at) });
      if (path === "/api/admin/posts") {
        db.posts.push({ id: db.nextPost++, thread_id: null, comments_open: true, comments: [], created_at: now,
          messages: [{ sender: "admin", body: clean(body.body) }] });
        return ok({ ok: true });
      }
      const pm = path.match(/^\/api\/admin\/posts\/(\d+)(\/\w+)?/);
      if (pm) {
        const p = db.posts.find(x => x.id === Number(pm[1]));
        if (!p) return err(404, "这条帖子已经撤下了");
        if (method === "DELETE") { db.posts = db.posts.filter(x => x !== p); return ok({ ok: true }); }
        if (method === "PUT") {
          if (clean(body.body)) p.messages[body.index].body = clean(body.body);
          else if (p.messages.length > 1) p.messages.splice(body.index, 1);
          else return err(400, "只剩这一句了，不想放就把整条撤下");
          return ok({ ok: true });
        }
        if (pm[2] === "/open") { p.comments_open = /comments=true/.test(path); return ok({ ok: true }); }
        const c = { id: ++msgId, sender: "admin", body: clean(body.body), approved: true, created_at: now };
        p.comments.push(c); return ok(c);
      }
      const cm = path.match(/^\/api\/admin\/comments\/(\d+)/);
      if (cm) {
        for (const p of db.posts) {
          const c = p.comments.find(x => x.id === Number(cm[1]));
          if (!c) continue;
          if (method === "DELETE") p.comments = p.comments.filter(x => x !== c);
          else if (method === "PUT") { c.body = clean(body.body); c.edited = true; }
          else c.approved = true;
        }
        return ok({ ok: true });
      }
      const mm = path.match(/^\/api\/admin\/messages\/(\d+)$/);
      if (mm) {
        for (const t of db.threads) {
          const x = t.messages.find(x => x.id === Number(mm[1]) && x.sender === "admin");
          if (!x) continue;
          if (method === "DELETE") t.messages = t.messages.filter(y => y !== x); else Object.assign(x, { body: clean(body.body), edited: true });
        }
        return ok({ ok: true });
      }
      const m = path.match(/^\/api\/admin\/threads\/(\d+)(\/\w+)?/);
      const t = m && byId(Number(m[1]));
      if (!t) return err(404, "没有这条对话");
      const action = m[2] || "";
      if (!action && method === "GET") { t.unread = false; return ok({ id: t.id, team: t.team, category: t.category, nudges: t.nudges, ...pub(db, t) }); }
      if (!action && method === "DELETE") { db.threads = db.threads.filter(x => x !== t); db.posts = db.posts.filter(p => p.thread_id !== t.id); return ok({ ok: true }); }
      if (action === "/reply") {
        const text = clean(body.body); if (!text) return err(400, "内容不能为空");
        t.messages.push({ id: ++msgId, sender: "admin", body: text, created_at: now }); t.nudges = 0; return ok({ ok: true });
      }
      if (action === "/publish") {
        if (!t.allow_public) return err(409, "提问人没有打开「可以公开」，这条只能私聊回复");
        const picked = new Map(body.items.map(x => [x.id, x.body]));
        const items = t.messages.filter(x => picked.has(x.id))
          .map(x => ({ id: x.id, sender: x.sender, body: picked.get(x.id) ?? x.body }));
        if (!items.length) return err(400, "选中的内容不在这条对话里，刷新后再试");
        const old = postOf(db, t);
        if (old) old.messages = items;
        else db.posts.push({ id: db.nextPost++, thread_id: t.id, messages: items, comments_open: true, comments: [], created_at: now });
        return ok({ ok: true });
      }
      if (action === "/unpublish") { db.posts = db.posts.filter(p => p.thread_id !== t.id); return ok({ ok: true }); }
      if (action === "/close") { t.closed = /closed=true/.test(path); return ok({ ok: true }); }
    }
    return err(404, "预览里没有这个接口");
  }

  // ---- 预览外壳：保存假数据，替各个页面应答
  if (window.__MB_HOST) {
    const db = makeDb(), done = new Map(); // 同一个请求重发时只处理一次
    window.addEventListener("message", e => {
      const m = e.data;
      if (!m || m.mb !== "req") return;
      if (!done.has(m.id)) done.set(m.id, JSON.parse(JSON.stringify(handle(db, m.method, m.path, m.body || {}, m.token))));
      const r = done.get(m.id);
      // 有的浏览器不给 e.source，就发给所有页面，靠请求 id 对上号
      const targets = e.source ? [e.source] : [...document.querySelectorAll("iframe")].map(f => f.contentWindow);
      for (const t of targets) try { t.postMessage({ mb: "res", id: m.id, status: r.status, data: r.data }, "*"); } catch (_) {}
    });
    return;
  }

  // ---- 页面里：把 fetch 换成假的
  let localDb = null, mode = window.parent !== window ? "parent" : "local", seq = 0;
  const tag = Math.random().toString(36).slice(2);
  const waiting = new Map();
  window.addEventListener("message", e => {
    const m = e.data;
    if (m && m.mb === "res" && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    if (m && m.mb === "refresh") {
      try { if (typeof refreshMine === "function") refreshMine(); } catch (_) {}
      try { if (typeof refresh === "function" && token) refresh(); } catch (_) {}
      if (document.getElementById("items")) location.reload();
    }
  });
  function ask(req) {
    if (mode === "parent") {
      return new Promise(resolve => {
        const id = tag + ":" + (++seq);
        let tries = 0, timer = null;
        const give_up = () => { clearTimeout(timer); waiting.delete(id); mode = "local"; resolve(ask(req)); };
        const send = () => {
          // 外壳还没准备好时多发几次，3 秒都没回音才改用页面自己的假数据
          if (++tries > 10) return give_up();
          try { window.parent.postMessage({ mb: "req", id, ...req }, "*"); } catch (_) { return give_up(); }
          timer = setTimeout(send, 300);
        };
        waiting.set(id, r => { clearTimeout(timer); waiting.delete(id); resolve(r); });
        send();
      });
    }
    localDb = localDb || makeDb();
    return Promise.resolve(JSON.parse(JSON.stringify(handle(localDb, req.method, req.path, req.body || {}, req.token))));
  }
  window.fetch = async (url, opts = {}) => {
    const u = new URL(url, "http://preview.local");
    if (u.pathname === "/api/changelog") {
      // 更新日志不用共享，页面自己答；预览里只让「队员看到的」那一页弹更新提醒，其他两页不抢
      const mine = PAGE === "member.html" || PAGE === "changelog.html" || PAGE === "index.html" && mode === "local";
      return { ok: mine, status: mine ? 200 : 404, json: async () => (mine ? CHANGELOG : { detail: "预览里只在队员页提醒" }) };
    }
    const auth = (opts.headers && opts.headers.Authorization) || "";
    const r = await ask({ method: opts.method || "GET", path: u.pathname + u.search,
      body: opts.body ? JSON.parse(opts.body) : {}, token: auth.replace(/^Bearer /, "") });
    await new Promise(res => setTimeout(res, 250)); // 像真的网络一样有一点延迟
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.data };
  };

  // 预览一打开就带两条"我的对话"
  const seed = JSON.stringify(MEMBER_CODES.map(code => ({ code, seen: 0 })));
  try {
    localStorage.setItem("anonmb.codes", seed);
    // 假装上次看的是 1.3.0，这样第一次打开预览能看到更新提醒（只弹一次）
    if (localStorage.getItem("anonmb.version") === null) localStorage.setItem("anonmb.version", "1.3.0");
  }
  catch (_) {
    const mem = { "anonmb.codes": seed };
    const fake = { getItem: k => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); },
      removeItem: k => { delete mem[k]; } };
    try { Object.defineProperty(window, "localStorage", { value: fake, configurable: true }); } catch (_) {}
    try { Object.defineProperty(window, "sessionStorage", { value: { ...fake }, configurable: true }); } catch (_) {}
  }

  document.addEventListener("DOMContentLoaded", () => {
    // 站内链接在预览里改成切换标签
    document.addEventListener("click", e => {
      if (e.defaultPrevented) return;
      const a = e.target.closest && e.target.closest("a[href]");
      if (!a) return;
      const href = a.getAttribute("href");
      if (href === "/#mine" && PAGE === "member.html") { e.preventDefault(); location.hash = "#mine"; return; }
      if (href === "/changelog") { e.preventDefault(); location.href = "changelog.html"; return; }
      const tab = href === "/wall" ? "wall" : href === "/" || href === "/#mine" ? "member" : null;
      if (!tab) return;
      e.preventDefault();
      if (mode === "parent") window.parent.postMessage({ mb: "goto", tab }, "*");
      else location.href = tab === "wall" ? "wall.html" : "member.html";
    });
    // 管理页自动用预览口令登录
    const tokenBox = document.getElementById("token");
    if (tokenBox && !document.getElementById("login").hidden) {
      tokenBox.value = "preview"; document.getElementById("loginBtn").click();
    }
  });
})();
