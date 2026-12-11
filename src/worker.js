// 战队匿名信箱的后端，跑在 Cloudflare Workers 上，数据放在 D1。
//
// 存什么、不存什么，以 migrations/ 里的建表语句为准：
//   存：留言正文、管理员回复、时间（精确到分钟）、是否同意公开、选填的组别和类别、回复墙上的帖子和评论、
//       取件码的 HMAC 哈希（不是取件码本身）。
//   不存：IP、User-Agent、Cookie、设备指纹、任何账号信息。
// 防刷的计数只在内存里（见最下面的 Limiter），键是拿每小时换一次的随机盐对 IP 做的 HMAC，从不写盘。

import { DurableObject } from "cloudflare:workers";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CHANGELOG, VERSION } from "../.build/meta.js";

// 选填的组别和类别。改这里就能改页面上的选项（页面从 /api/config 读取）。
const TEAMS = ["机械", "算法", "电控", "运营", "硬件"];
const CATEGORIES = ["训练安排", "管理与沟通", "技术方向", "资源与经费", "人际关系", "其他"];

const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // 去掉了 0 O 1 I L，免得抄错
const CODE_LEN = 8;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_COMMENT = 500;
const NUDGE_EVERY = 24 * 3600; // 同一条对话一天只能催一次

// 能在 wrangler.jsonc 的 vars 里改的数值
const DEFAULTS = {
  MAX_LEN: 2000,                // 一条留言最多多少字
  GLOBAL_NEW_PER_HOUR: 120,     // 全站每小时最多新建多少条，防止有人换着 IP 刷
  GLOBAL_REPLY_PER_HOUR: 600,   // 全站每小时最多多少条追问
  MAX_MESSAGES_PER_THREAD: 200, // 一条对话最多多少条消息
  RETENTION_DAYS: 180,          // 多少天没有新消息、也没上墙的对话自动删除，0 是不删
  COMMENTS_ON: 1,               // 填 0 就全站关掉评论
  MAX_PENDING_COMMENTS: 200,    // 最多攒多少条没审的评论
  MAX_COMMENTS_PER_POST: 300,   // 一条帖子最多多少条评论
};
const setting = (env, name) => Number(env[name] ?? DEFAULTS[name]);

class HttpError extends Error {
  constructor(status, detail) { super(detail); this.status = status; }
}
const nowMinute = () => Math.floor(Date.now() / 60000) * 60;

// ---------------------------------------------------------------- 入口

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol === "http:" && !env.LOCAL) {
      url.protocol = "https:";
      return Response.redirect(url.href, 301);
    }
    const isApi = url.pathname.startsWith("/api/");
    let res;
    if (isApi) {
      res = await handleApi(request, env, url);
    } else {
      res = await env.ASSETS.fetch(request);
      res = new Response(res.body, res);
      // 样式和脚本的网址带版本号，文件一改网址就变，可以放心让浏览器存着；页面每次都来问一下
      const versioned = url.pathname.startsWith("/static/") && url.searchParams.has("v") && res.ok;
      res.headers.set("Cache-Control", versioned ? "public, max-age=31536000, immutable" : "no-cache");
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    return res;
  },

  async scheduled(_event, env) {
    await purgeOld(env);
  },
};

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; " +
    "frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; " +
    "style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=31536000",
};

async function handleApi(request, env, url) {
  let status = 200, data;
  try {
    if (!env.SECRET_KEY) throw new HttpError(503, "服务器没有设置 SECRET_KEY");
    const { handler, args, admin } = route(request.method, url.pathname);
    const ctx = { env, db: env.DB, url, ip: request.headers.get("CF-Connecting-IP") || "unknown" };
    if (admin) await requireAdmin(ctx, request);
    ctx.body = request.method === "POST" || request.method === "PUT" ? await readBody(request) : {};
    data = await handler(ctx, ...args);
  } catch (err) {
    status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err.stack);
    data = { detail: err instanceof HttpError ? err.message : "服务器出错了，稍后再试" };
  }
  // 接口也报一下版本，开着没关的旧页面发现不一样会提示刷新
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Page-Version": VERSION } });
}

function route(method, path) {
  let known = false;
  for (const [m, pattern, handler] of ROUTES) {
    const hit = pattern.exec(path);
    if (!hit) continue;
    known = true;
    if (m === method) return { handler, args: hit.slice(1).map(Number), admin: path.startsWith("/api/admin/") };
  }
  throw new HttpError(known ? 405 : 404, "没有这个接口");
}

// 按实际收到的字节数拦，不只看 Content-Length（分块上传没有这个头）
async function readBody(request) {
  const declared = request.headers.get("Content-Length");
  if (declared && !(Number(declared) <= MAX_BODY_BYTES)) throw new HttpError(413, "内容太大了");
  let size = 0, text = "";
  const decoder = new TextDecoder();
  if (request.body) {
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, "内容太大了");
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
  }
  if (!text) return {};
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(422, "内容格式不对");
  return data;
}

// ---------------------------------------------------------------- 检查收到的内容

function str(data, name, { min = 0, max, optional = false }) {
  const v = data[name];
  if (v === undefined && optional) return "";
  const len = typeof v === "string" ? [...v].length : -1;
  if (len < min || len > max) throw new HttpError(422, len > max ? "内容太长了" : "内容格式不对");
  return v;
}
function bool(data, name, optional) {
  const v = data[name];
  if (v === undefined && optional) return false;
  if (typeof v !== "boolean") throw new HttpError(422, "内容格式不对");
  return v;
}
function list(data, name, min, max) {
  const v = data[name];
  if (!Array.isArray(v) || v.length < min || v.length > max) throw new HttpError(422, "内容格式不对");
  return v;
}
const tidy = text => text.replaceAll("\r\n", "\n").trim();
function words(data, max) {
  const text = tidy(str(data, "body", { min: 1, max }));
  if (!text) throw new HttpError(400, "内容不能为空");
  return text;
}
// 网址后面的 ?closed=true 这种开关，不写就是开
const flag = (url, name) => !["false", "0"].includes(url.searchParams.get(name) ?? "true");

// ---------------------------------------------------------------- 取件码

function newCode() {
  let raw = "";
  while (raw.length < CODE_LEN) {
    // 31 个字符除不尽 256，大于等于 248 的丢掉重抽，免得前几个字符更容易被抽到
    for (const n of randomBytes(16)) if (n < 248 && raw.length < CODE_LEN) raw += CODE_ALPHABET[n % 31];
  }
  return raw.slice(0, 4) + "-" + raw.slice(4);
}
function normalizeCode(code) {
  const cleaned = code.toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
  return /^[2-9A-HJKMNP-Z]{8}$/.test(cleaned) ? cleaned : null;
}
const hashCode = (env, normalized) => createHmac("sha256", env.SECRET_KEY).update(normalized).digest("hex");

// ---------------------------------------------------------------- 限流

async function limit({ env, ip }, bucket, count, seconds) {
  const limiter = env.LIMITER.get(env.LIMITER.idFromName("all"));
  if (!(await limiter.allow(bucket, ip, count, seconds))) throw new HttpError(429, "操作太频繁了，过一会儿再试");
}

// 全站一小时内的总数，直接数数据库，不涉及是谁
async function globalCap({ env, db }, table, name) {
  const since = nowMinute() - 3600;
  const n = await db.prepare(`SELECT COUNT(*) FROM ${table} WHERE created_at > ?`).bind(since).first("COUNT(*)");
  if (n >= setting(env, name)) throw new HttpError(429, "信箱这会儿太忙了，稍后再试");
}

// 可选的 Cloudflare Turnstile 人机验证。故意不把访客 IP 发过去。
async function turnstileOk(env, token) {
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token }),
    });
    return Boolean((await res.json()).success);
  } catch { return false; }
}

async function requireAdmin(ctx, request) {
  const token = ctx.env.ADMIN_TOKEN || "";
  if (token.length < 16) throw new HttpError(503, "服务器没有设置 ADMIN_TOKEN（至少 16 位），管理后台已关闭");
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer /, "").trim();
  const digest = s => createHash("sha256").update(s).digest();
  if (timingSafeEqual(digest(given), digest(token))) return;
  await limit(ctx, "admin-fail", 10, 600);
  await limit({ ...ctx, ip: "*" }, "admin-fail-global", 50, 600);
  throw new HttpError(401, "管理口令不对");
}

// ---------------------------------------------------------------- 数据库

// 删掉 RETENTION_DAYS 天都没有新消息、也没上墙的对话，每天跑一次
async function purgeOld(env) {
  const days = setting(env, "RETENTION_DAYS");
  if (!(days > 0)) return;
  await env.DB.prepare(
    `DELETE FROM threads WHERE id IN (
       SELECT thread_id FROM messages GROUP BY thread_id HAVING MAX(created_at) < ?)
     AND id NOT IN (SELECT thread_id FROM posts WHERE thread_id IS NOT NULL)`,
  ).bind(Math.floor(Date.now() / 1000) - days * 86400).run();
}

const findByCode = async ({ env, db }, normalized) =>
  db.prepare("SELECT * FROM threads WHERE code_hash = ?").bind(hashCode(env, normalized)).first();

async function threadByCode(ctx) {
  const normalized = normalizeCode(str(ctx.body, "code", { max: 32 }));
  const row = normalized && await findByCode(ctx, normalized);
  if (!row) throw new HttpError(404, "取件码不对，检查一下有没有抄错");
  return row;
}
async function threadById({ db }, id) {
  const row = await db.prepare("SELECT * FROM threads WHERE id = ?").bind(id).first();
  if (!row) throw new HttpError(404, "没有这条对话");
  return row;
}
async function postById({ db }, id) {
  const row = await db.prepare("SELECT * FROM posts WHERE id = ?").bind(id).first();
  if (!row) throw new HttpError(404, "这条帖子已经撤下了");
  return row;
}
const postOf = ({ db }, threadId) => db.prepare("SELECT * FROM posts WHERE thread_id = ?").bind(threadId).first();
const all = async statement => (await statement.all()).results;
const messagesOf = async ({ db }, threadId) =>
  (await all(db.prepare("SELECT id, sender, body, created_at, edited FROM messages WHERE thread_id = ? ORDER BY id").bind(threadId)))
    .map(m => ({ ...m, edited: Boolean(m.edited) }));
const publicLines = post => JSON.parse(post.items).map(({ sender, body }) => ({ sender, body }));

// 跑一句会改数据的 SQL，一行都没改到就报错
async function mustChange(statement, status, detail) {
  if (!(await statement.run()).meta.changes) throw new HttpError(status, detail);
  return { ok: true };
}

// ---------------------------------------------------------------- 队员

async function createThread(ctx) {
  const { env, db, body: data } = ctx;
  const body = str(data, "body", { min: 1, max: setting(env, "MAX_LEN") });
  const allowPublic = bool(data, "allow_public", true), urgent = bool(data, "urgent", true);
  const team = str(data, "team", { max: 50, optional: true }).trim() || null;
  const category = str(data, "category", { max: 50, optional: true }).trim() || null;
  const token = str(data, "turnstile_token", { max: 4096, optional: true });
  await limit(ctx, "new", 5, 3600);
  await globalCap(ctx, "threads", "GLOBAL_NEW_PER_HOUR");
  if (!(await turnstileOk(env, token))) throw new HttpError(400, "人机验证没通过，刷新页面再试一次");
  const text = tidy(body);
  if (!text) throw new HttpError(400, "内容不能为空");
  if (team && !TEAMS.includes(team)) throw new HttpError(400, "组别不对");
  if (category && !CATEGORIES.includes(category)) throw new HttpError(400, "类别不对");
  const code = newCode(), hash = hashCode(env, normalizeCode(code)), ts = nowMinute();
  await db.batch([
    db.prepare("INSERT INTO threads (code_hash, created_at, last_member_at, allow_public, urgent, team, category) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(hash, ts, ts, Number(allowPublic), Number(urgent), team, category),
    db.prepare("INSERT INTO messages (thread_id, sender, body, created_at) SELECT id, 'member', ?, ? FROM threads WHERE code_hash = ?")
      .bind(text, ts, hash),
  ]);
  return { code };
}

const canNudge = t => !t.closed && (t.last_nudge_at === null || nowMinute() - t.last_nudge_at >= NUDGE_EVERY);

async function memberView(ctx, t) {
  return {
    // 消息编号是全站连着排的，队员不需要知道
    messages: (await messagesOf(ctx, t.id)).map(({ sender, body, created_at, edited }) => ({ sender, body, created_at, edited })),
    allow_public: Boolean(t.allow_public),
    closed: Boolean(t.closed),
    published: Boolean(await postOf(ctx, t.id)),
    urgent: Boolean(t.urgent),
    can_nudge: canNudge(t),
  };
}

// 用 POST 而不是把取件码放进网址，免得它出现在浏览器历史或任何日志里
async function viewThread(ctx) {
  await limit(ctx, "view", 30, 600);
  return memberView(ctx, await threadByCode(ctx));
}

// 一次查这台手机上保存的所有取件码（页面打开时自动调用，不用手输）
async function myThreads(ctx) {
  const codes = list(ctx.body, "codes", 0, 20);
  if (codes.some(c => typeof c !== "string")) throw new HttpError(422, "内容格式不对");
  await limit(ctx, "view", 30, 600);
  const items = [];
  for (const code of codes) {
    const normalized = code.length <= 32 ? normalizeCode(code) : null;
    const t = normalized && await findByCode(ctx, normalized);
    items.push(t ? { code, found: true, ...await memberView(ctx, t) } : { code, found: false });
  }
  return { items };
}

async function memberReply(ctx) {
  const { env, db } = ctx;
  const raw = str(ctx.body, "body", { min: 1, max: setting(env, "MAX_LEN") });
  await limit(ctx, "reply", 10, 600);
  await globalCap(ctx, "messages", "GLOBAL_REPLY_PER_HOUR");
  const body = tidy(raw);
  if (!body) throw new HttpError(400, "内容不能为空");
  const t = await threadByCode(ctx), ts = nowMinute();
  if (t.closed) throw new HttpError(409, "这条对话已经被管理员结束了，有新的事可以再写一封");
  const count = await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?").bind(t.id).first("n");
  if (count >= setting(env, "MAX_MESSAGES_PER_THREAD")) throw new HttpError(409, "这条对话太长了，有新的事可以再写一封");
  await db.batch([
    db.prepare("INSERT INTO messages (thread_id, sender, body, created_at) VALUES (?, 'member', ?, ?)").bind(t.id, body, ts),
    db.prepare("UPDATE threads SET last_member_at = ?, unread = 1 WHERE id = ?").bind(ts, t.id),
  ]);
  return { ok: true };
}

// 催一催：只是把这条对话在管理员那边顶上去，一天一次
async function memberNudge(ctx) {
  await limit(ctx, "nudge", 10, 600);
  const t = await threadByCode(ctx);
  if (t.closed) throw new HttpError(409, "这条对话已经被管理员结束了，有新的事可以再写一封");
  if (!canNudge(t)) throw new HttpError(429, "今天已经催过了，明天再催吧");
  await ctx.db.prepare("UPDATE threads SET nudges = nudges + 1, last_nudge_at = ?, unread = 1 WHERE id = ?").bind(nowMinute(), t.id).run();
  return { ok: true };
}

// 提问人随时可以改主意；收回同意会立刻把它从回复墙上撤下来，评论跟着一起删
async function memberConsent(ctx) {
  const { db } = ctx, allow = bool(ctx.body, "allow_public");
  await limit(ctx, "view", 30, 600);
  const t = await threadByCode(ctx);
  const statements = [db.prepare("UPDATE threads SET allow_public = ? WHERE id = ?").bind(Number(allow), t.id)];
  if (!allow) statements.push(db.prepare("DELETE FROM posts WHERE thread_id = ?").bind(t.id));
  await db.batch(statements);
  return { ok: true };
}

async function wall({ env, db }) {
  const posts = await all(db.prepare("SELECT * FROM posts ORDER BY created_at DESC, id DESC"));
  const comments = await all(db.prepare("SELECT post_id, sender, body, created_at, edited FROM comments WHERE approved = 1 ORDER BY created_at, id"));
  return {
    items: posts.map(p => ({
      id: p.id, messages: publicLines(p), created_at: p.created_at,
      comments_open: Boolean(setting(env, "COMMENTS_ON") && p.comments_open),
      comments: comments.filter(c => c.post_id === p.id)
        .map(({ sender, body, created_at, edited }) => ({ sender, body, created_at, edited: Boolean(edited) })),
    })),
  };
}

// 谁都能匿名评论，先放进待审，管理员通过了才公开
async function addComment(ctx, postId) {
  const { env, db } = ctx, body = words(ctx.body, MAX_COMMENT);
  await limit(ctx, "comment", 10, 3600);
  const post = await postById(ctx, postId);
  if (!setting(env, "COMMENTS_ON") || !post.comments_open) throw new HttpError(409, "这条帖子的评论已经关了");
  const n = await db.prepare("SELECT SUM(approved = 0) AS pending, SUM(post_id = ?) AS here FROM comments").bind(postId).first();
  if (n.pending >= setting(env, "MAX_PENDING_COMMENTS") || n.here >= setting(env, "MAX_COMMENTS_PER_POST"))
    throw new HttpError(429, "评论太多了，管理员还没审完，过阵子再来");
  await db.prepare("INSERT INTO comments (post_id, sender, body, created_at) VALUES (?, 'member', ?, ?)").bind(postId, body, nowMinute()).run();
  return { ok: true };
}

// ---------------------------------------------------------------- 管理员：信件

async function adminList({ db }) {
  const rows = await all(db.prepare(
    `SELECT t.id, t.created_at, t.last_member_at, t.allow_public, t.closed,
            EXISTS (SELECT 1 FROM posts p WHERE p.thread_id = t.id) AS published,
            t.team, t.category, t.urgent, t.nudges, t.unread,
            (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS count,
            (SELECT body FROM messages m WHERE m.thread_id = t.id ORDER BY id DESC LIMIT 1) AS last_body
     FROM threads t
     ORDER BY t.unread DESC, (t.urgent = 1 OR t.nudges > 0) DESC, t.last_member_at DESC, t.id DESC`));
  return {
    items: rows.map(({ last_body, ...t }) => {
      for (const k of ["allow_public", "closed", "published", "unread", "urgent"]) t[k] = Boolean(t[k]);
      return { ...t, preview: [...(last_body || "")].slice(0, 60).join("") };
    }),
  };
}

async function adminView(ctx, id) {
  const t = await threadById(ctx, id);
  await ctx.db.prepare("UPDATE threads SET unread = 0 WHERE id = ?").bind(id).run();
  const post = await postOf(ctx, id);
  return {
    id: t.id, team: t.team, category: t.category, urgent: Boolean(t.urgent), nudges: t.nudges,
    messages: await messagesOf(ctx, id),
    allow_public: Boolean(t.allow_public), closed: Boolean(t.closed),
    published: Boolean(post), post_id: post ? post.id : null, public_items: post ? JSON.parse(post.items) : [],
  };
}

async function adminReply(ctx, id) {
  const body = words(ctx.body, setting(ctx.env, "MAX_LEN"));
  await threadById(ctx, id);
  await ctx.db.batch([
    ctx.db.prepare("INSERT INTO messages (thread_id, sender, body, created_at) VALUES (?, 'admin', ?, ?)").bind(id, body, nowMinute()),
    ctx.db.prepare("UPDATE threads SET nudges = 0 WHERE id = ?").bind(id), // 回过了，催的次数清零
  ]);
  return { ok: true };
}

// 改、撤回自己发过的回复。只能动管理员的话，队员的原话谁都改不了
const adminEditReply = ({ env, db, body }, id) => mustChange(
  db.prepare("UPDATE messages SET body = ?, edited = 1 WHERE id = ? AND sender = 'admin'").bind(words(body, setting(env, "MAX_LEN")), id),
  404, "没有这条回复");
const adminRecallReply = ({ db }, id) => mustChange(
  db.prepare("DELETE FROM messages WHERE id = ? AND sender = 'admin'").bind(id), 404, "没有这条回复");

async function adminPublish(ctx, id) {
  const { env, db } = ctx, picked = new Map();
  for (const item of list(ctx.body, "items", 1, setting(env, "MAX_MESSAGES_PER_THREAD"))) {
    if (!Number.isInteger(item?.id)) throw new HttpError(422, "内容格式不对");
    // body 是改过的公开版，不填就用原话
    picked.set(item.id, item.body == null ? null : str(item, "body", { max: setting(env, "MAX_LEN") }));
  }
  await threadById(ctx, id);
  const items = (await messagesOf(ctx, id)).filter(m => picked.has(m.id)).map(m => {
    const edited = picked.get(m.id), body = edited === null ? m.body : tidy(edited);
    if (!body) throw new HttpError(400, "内容不能为空");
    return { id: m.id, sender: m.sender, body };
  });
  if (items.length !== picked.size) throw new HttpError(400, "选中的内容不在这条对话里，刷新后再试");
  // 同意与否跟写入放在同一句里判断：提问人正好在这时取消公开，就不会发出去
  return mustChange(db.prepare(
    `INSERT INTO posts (items, created_at, thread_id)
     SELECT ?, ?, id FROM threads WHERE id = ? AND allow_public = 1
     ON CONFLICT (thread_id) DO UPDATE SET items = excluded.items`,
  ).bind(JSON.stringify(items), nowMinute(), id), 409, "提问人没有打开「可以公开」，这条只能私聊回复");
}

async function adminUnpublish(ctx, id) {
  await threadById(ctx, id);
  await ctx.db.prepare("DELETE FROM posts WHERE thread_id = ?").bind(id).run();
  return { ok: true };
}
const adminClose = ({ db, url }, id) => mustChange(
  db.prepare("UPDATE threads SET closed = ? WHERE id = ?").bind(Number(flag(url, "closed")), id), 404, "没有这条对话");
const adminDelete = ({ db }, id) => mustChange(
  db.prepare("DELETE FROM threads WHERE id = ?").bind(id), 404, "没有这条对话");

// ---------------------------------------------------------------- 管理员：帖子和评论

async function adminPosts({ db }) {
  const posts = await all(db.prepare("SELECT * FROM posts ORDER BY created_at DESC, id DESC"));
  const comments = await all(db.prepare("SELECT * FROM comments ORDER BY created_at, id"));
  return {
    items: posts.map(p => ({
      id: p.id, thread_id: p.thread_id, messages: publicLines(p), created_at: p.created_at,
      comments_open: Boolean(p.comments_open),
      comments: comments.filter(c => c.post_id === p.id).map(({ id, sender, body, created_at, approved, edited }) =>
        ({ id, sender, body, created_at, approved: Boolean(approved), edited: Boolean(edited) })),
    })),
  };
}

async function adminPost({ env, db, body }) {
  const items = [{ sender: "admin", body: words(body, setting(env, "MAX_LEN")) }];
  await db.prepare("INSERT INTO posts (items, created_at) VALUES (?, ?)").bind(JSON.stringify(items), nowMinute()).run();
  return { ok: true };
}

// 改帖子里的一句，或者去掉一句（body 留空）。只动公开的这份，原对话不变
async function adminEditPost(ctx, id) {
  const { index } = ctx.body;
  if (!Number.isInteger(index) || index < 0) throw new HttpError(422, "内容格式不对");
  const body = tidy(str(ctx.body, "body", { max: setting(ctx.env, "MAX_LEN"), optional: true }));
  const items = JSON.parse((await postById(ctx, id)).items);
  if (index >= items.length) throw new HttpError(404, "没有这一句，刷新看看");
  if (body) items[index].body = body;
  else if (items.length > 1) items.splice(index, 1);
  else throw new HttpError(400, "只剩这一句了，不想放就把整条撤下");
  await ctx.db.prepare("UPDATE posts SET items = ? WHERE id = ?").bind(JSON.stringify(items), id).run();
  return { ok: true };
}

const adminDeletePost = ({ db }, id) => mustChange(
  db.prepare("DELETE FROM posts WHERE id = ?").bind(id), 404, "这条帖子已经撤下了");
const adminOpenComments = ({ db, url }, id) => mustChange(
  db.prepare("UPDATE posts SET comments_open = ? WHERE id = ?").bind(Number(flag(url, "comments")), id), 404, "这条帖子已经撤下了");

// 管理员的评论不用审，直接公开
async function adminComment(ctx, postId) {
  const body = words(ctx.body, MAX_COMMENT), ts = nowMinute();
  await postById(ctx, postId);
  const id = await ctx.db.prepare("INSERT INTO comments (post_id, sender, body, approved, created_at) VALUES (?, 'admin', ?, 1, ?) RETURNING id")
    .bind(postId, body, ts).first("id");
  return { id, sender: "admin", body, approved: true, edited: false, created_at: ts };
}
const adminApprove = ({ db }, id) => mustChange(
  db.prepare("UPDATE comments SET approved = 1, created_at = ? WHERE id = ? AND approved = 0").bind(nowMinute(), id),
  404, "这条评论已经处理过了，刷新看看");
const adminEditComment = ({ db, body }, id) => mustChange(
  db.prepare("UPDATE comments SET body = ?, edited = 1 WHERE id = ?").bind(words(body, MAX_COMMENT), id), 404, "这条评论已经删了");
async function adminDeleteComment({ db }, id) {
  await db.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
  return { ok: true };
}

// ---------------------------------------------------------------- 网址对应哪个函数。/api/admin/ 开头的都要口令

const ROUTES = [
  ["GET", "/api/config", ({ env }) => ({ turnstile_sitekey: env.TURNSTILE_SITEKEY || "", max_len: setting(env, "MAX_LEN"), teams: TEAMS, categories: CATEGORIES })],
  ["GET", "/api/changelog", () => CHANGELOG],
  ["GET", "/api/wall", wall],
  ["POST", "/api/threads", createThread],
  ["POST", "/api/threads/mine", myThreads],
  ["POST", "/api/thread/view", viewThread],
  ["POST", "/api/thread/reply", memberReply],
  ["POST", "/api/thread/nudge", memberNudge],
  ["POST", "/api/thread/consent", memberConsent],
  ["POST", "/api/posts/:id/comments", addComment],

  ["GET", "/api/admin/threads", adminList],
  ["GET", "/api/admin/threads/:id", adminView],
  ["DELETE", "/api/admin/threads/:id", adminDelete],
  ["POST", "/api/admin/threads/:id/reply", adminReply],
  ["POST", "/api/admin/threads/:id/publish", adminPublish],
  ["POST", "/api/admin/threads/:id/unpublish", adminUnpublish],
  ["POST", "/api/admin/threads/:id/close", adminClose],
  ["PUT", "/api/admin/messages/:id", adminEditReply],
  ["DELETE", "/api/admin/messages/:id", adminRecallReply],
  ["GET", "/api/admin/posts", adminPosts],
  ["POST", "/api/admin/posts", adminPost],
  ["PUT", "/api/admin/posts/:id", adminEditPost],
  ["DELETE", "/api/admin/posts/:id", adminDeletePost],
  ["POST", "/api/admin/posts/:id/open", adminOpenComments],
  ["POST", "/api/admin/posts/:id/comments", adminComment],
  ["POST", "/api/admin/comments/:id/approve", adminApprove],
  ["PUT", "/api/admin/comments/:id", adminEditComment],
  ["DELETE", "/api/admin/comments/:id", adminDeleteComment],
].map(([method, path, handler]) => [method, new RegExp("^" + path.replace(":id", "(\\d{1,15})") + "$"), handler]);

// ---------------------------------------------------------------- 防刷计数

// 滑动窗口计数，全站共用一个。只存在内存里，没人访问一会儿就自己清空。
// 键是 HMAC(随机盐, IP)，盐每小时换一次，换的时候整张表清空，所以留不下能追踪某个人的东西。
export class Limiter extends DurableObject {
  #hits = new Map();
  #salt = randomBytes(32);
  #born = Date.now();

  allow(bucket, who, count, seconds) {
    const now = Date.now();
    if (now - this.#born > 3600_000) {
      this.#hits.clear(); this.#salt = randomBytes(32); this.#born = now;
    }
    const key = bucket + ":" + createHmac("sha256", this.#salt).update(who).digest("hex").slice(0, 16);
    const hits = (this.#hits.get(key) || []).filter(t => now - t < seconds * 1000);
    const ok = hits.length < count;
    if (ok) hits.push(now);
    this.#hits.set(key, hits);
    return ok;
  }
}
