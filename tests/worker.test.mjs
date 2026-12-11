// 后端测试：提交 → 取件码 → 管理员回复 → 提问人查看 → 追问 → 上墙 → 评论。
// 运行：npm install && npm test。每个测试都在本机起一个全新的 Worker 和空数据库，不碰线上。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createTestHarness } from "wrangler";
import { parseChangelog } from "../build.mjs";

const TOKEN = "test-admin-token-123456";
const FAKE_IP = "203.0.113.77";
const FAKE_UA = "Mozilla/5.0 (Linux; Android 14) MicroMessenger/8.0.50 TestPhone";

// 起一个 Worker，测试完自动关。vars 用来临时改设置
async function start(t, { ADMIN_TOKEN = TOKEN, SECRET_KEY = "test-secret", ...vars } = {}) {
  const server = createTestHarness({ workers: [{
    configPath: new URL("../wrangler.jsonc", import.meta.url),
    vars: { LOCAL: "1", ...vars }, secrets: { ADMIN_TOKEN, SECRET_KEY },
  }] });
  t.after(() => server.close());
  await server.listen();
  const worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  const db = (await worker.getEnv()).DB;

  async function call(method, path, { json, admin = false, ip = FAKE_IP, headers = {}, body } = {}) {
    const res = await server.fetch(path, {
      method, body: json === undefined ? body : JSON.stringify(json), redirect: "manual", ...(body ? { duplex: "half" } : {}),
      headers: { "CF-Connecting-IP": ip, "User-Agent": FAKE_UA, "Content-Type": "application/json", ...(admin ? { Authorization: "Bearer " + TOKEN } : {}), ...headers },
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 不是 JSON */ }
    return { status: res.status, headers: res.headers, text, data };
  }
  const c = {
    worker, db, call,
    post: (path, json, o) => call("POST", path, { json, ...o }),
    get: (path, o) => call("GET", path, o),
    admin: (path, json, method = json === undefined ? "GET" : "POST") => call(method, "/api/admin/" + path, { json: json ?? undefined, admin: true }),
    put: async (path, json) => (await call("PUT", "/api/admin/" + path, { json, admin: true })).status,
    del: async path => (await call("DELETE", "/api/admin/" + path, { admin: true })).status,
    // 写一封信，返回取件码
    send: async (body, more = {}) => {
      const r = await call("POST", "/api/threads", { json: { body, ...more } });
      assert.equal(r.status, 200, r.text);
      return r.data.code;
    },
    threads: async () => (await c.admin("threads")).data.items,
    thread: async id => (await c.admin("threads/" + id)).data,
    view: async code => (await c.post("/api/thread/view", { code })).data,
    wall: async () => (await c.get("/api/wall")).data.items,
    board: async () => (await c.admin("posts")).data.items,
    // 选这条对话的前 n 句，拼成发布要用的 items
    pick: async (id, n = 1) => (await c.thread(id)).messages.slice(0, n).map(m => ({ id: m.id })),
    count: table => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n"),
    // 数据库里所有表的所有内容
    dump: async () => {
      const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").all();
      let out = "";
      for (const { name } of results) out += name + JSON.stringify((await db.prepare(`SELECT * FROM "${name}"`).all()).results);
      return out;
    },
  };
  return c;
}

test("完整流程", async t => {
  const c = await start(t);
  // 1. 提交，勾选可以公开
  const code = await c.send("训练时间能不能改到晚上？", { allow_public: true });
  assert.match(code, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/);

  // 2. 管理员只看到编号，看不到取件码
  const listed = await c.admin("threads");
  const [first] = listed.data.items;
  assert.equal(listed.data.items.length, 1);
  assert.ok(first.unread && first.allow_public);
  assert.ok(!listed.text.includes(code) && !listed.text.includes(code.replace("-", "")));

  // 3. 管理员打开（变为已读）并回复
  await c.thread(first.id);
  assert.equal((await c.threads())[0].unread, false);
  assert.equal((await c.admin(`threads/${first.id}/reply`, { body: "可以，下周开始 19:00" })).status, 200);

  // 4. 提问人用取件码查看（小写、不带横线也行），也能用「本机保存」的批量接口
  const seen = await c.view(code.toLowerCase().replace("-", ""));
  assert.deepEqual(seen.messages.map(m => m.sender), ["member", "admin"]);
  assert.deepEqual(Object.keys(seen.messages[0]), ["sender", "body", "created_at", "edited"]); // 没有编号
  const mine = (await c.post("/api/threads/mine", { codes: [code, "AAAA-AAAA"] })).data.items;
  assert.deepEqual(mine.map(x => [x.code, x.found]), [[code, true], ["AAAA-AAAA", false]]);

  // 5. 追问 → 管理员那边重新变成未读
  assert.equal((await c.post("/api/thread/reply", { code, body: "周六也是吗？" })).status, 200);
  assert.equal((await c.threads())[0].unread, true);

  // 6. 发布到回复墙：选了哪几句就只放哪几句，可以改公开的那份文字，私聊原文不变
  const [ask, answer] = (await c.thread(first.id)).messages;
  assert.equal((await c.admin(`threads/${first.id}/publish`, { items: [{ id: answer.id, body: "可以，下周起 19:00" }, { id: ask.id }] })).status, 200);
  assert.deepEqual((await c.wall()).map(w => w.messages), [[
    { sender: "member", body: "训练时间能不能改到晚上？" }, // 按原来的先后顺序，不管勾选顺序
    { sender: "admin", body: "可以，下周起 19:00" }]]);
  assert.ok(!(await c.get("/api/wall")).text.includes("周六也是吗")); // 没选的不会出现
  const d = await c.thread(first.id);
  assert.deepEqual(d.public_items.map(x => x.id), [ask.id, answer.id]);
  assert.equal(d.messages[1].body, "可以，下周开始 19:00");

  // 7. 提问人收回同意 → 立刻下墙。重新同意也不会让旧内容自己回到墙上，得管理员再发一次
  await c.post("/api/thread/consent", { code, allow_public: false });
  assert.deepEqual(await c.wall(), []);
  await c.post("/api/thread/consent", { code, allow_public: true });
  assert.deepEqual(await c.wall(), []);
  assert.deepEqual((await c.thread(first.id)).public_items, []);

  // 8. 结束对话后不能再追问；重新打开就行；删除后取件码失效
  await c.admin(`threads/${first.id}/close?closed=true`, {});
  assert.equal((await c.post("/api/thread/reply", { code, body: "还在吗" })).status, 409);
  await c.admin(`threads/${first.id}/close?closed=false`, {});
  assert.equal((await c.post("/api/thread/reply", { code, body: "还在吗" })).status, 200);
  assert.equal(await c.del("threads/" + first.id), 200);
  assert.equal((await c.post("/api/thread/view", { code })).status, 404);
  assert.equal(await c.count("messages"), 0);
  assert.equal(await c.del("threads/" + first.id), 404);
});

test("没同意公开的发不出去", async t => {
  const c = await start(t);
  const code = await c.send("某某训练老迟到");
  const [{ id }] = await c.threads();
  const items = await c.pick(id);
  assert.equal((await c.admin(`threads/${id}/publish`, { items })).status, 409);
  // 先同意、管理员选好了、发布前又取消：也发不出去，库里不留
  await c.post("/api/thread/consent", { code, allow_public: true });
  await c.post("/api/thread/consent", { code, allow_public: false });
  assert.equal((await c.admin(`threads/${id}/publish`, { items })).status, 409);
  assert.deepEqual(await c.wall(), []);
  assert.equal(await c.count("posts"), 0);
});

test("上墙只能选这条对话里的话", async t => {
  const c = await start(t);
  for (const body of ["甲", "乙"]) await c.send(body, { allow_public: true });
  const [a, b] = await c.threads();
  const post = async items => (await c.admin(`threads/${a.id}/publish`, { items })).status;
  assert.equal(await post([]), 422); // 一句都没选
  assert.equal(await post(await c.pick(b.id)), 400); // 别的对话里的
  assert.equal(await post([{ ...(await c.pick(a.id))[0], body: "  " }]), 400); // 改成空的
  assert.deepEqual(await c.wall(), []);
  assert.equal(await post(await c.pick(a.id)), 200);
});

test("存下来的东西里找不到 IP、设备、取件码", async t => {
  const c = await start(t);
  const code = await c.send("测试内容");
  await c.post("/api/thread/reply", { code, body: "追问" });
  await c.post("/api/thread/nudge", { code });
  await c.admin("posts", { body: "帖子" });
  await c.post(`/api/posts/${(await c.wall())[0].id}/comments`, { body: "评论" });
  const saved = await c.dump();
  assert.ok(saved.includes("测试内容") && saved.includes("评论"), "确实翻到了内容");
  for (const needle of [FAKE_IP, "MicroMessenger", "TestPhone", code, code.replace("-", "")])
    assert.ok(!saved.includes(needle), needle);
  // 防刷计数只在内存里，它自己的存储是空的
  const limiter = await c.worker.getDurableObjectStorage("Limiter", { name: "all" });
  assert.deepEqual(await limiter.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_%' ESCAPE '\\'"), []);
  // 表结构里也没有这类字段
  for (const table of ["threads", "messages", "posts", "comments"]) {
    const cols = (await c.db.prepare(`PRAGMA table_info(${table})`).all()).results.map(r => r.name);
    assert.ok(cols.length && !cols.some(n => ["ip", "user_agent", "ua", "fingerprint", "code"].includes(n)));
  }
});

test("口令和限流", async t => {
  const c = await start(t);
  assert.equal((await c.get("/api/admin/threads")).status, 401);
  assert.equal((await c.get("/api/admin/threads", { headers: { Authorization: "Bearer nope" } })).status, 401);
  // 同一来源 1 小时最多新建 5 条，换个来源不受影响
  for (let i = 0; i < 5; i++) await c.send(`第${i}条`);
  assert.equal((await c.post("/api/threads", { body: "第6条" })).status, 429);
  assert.equal((await c.post("/api/threads", { body: "别人" }, { ip: "198.51.100.9" })).status, 200);
  // 错误口令次数过多会被限流；口令对的不受影响
  let last;
  for (let i = 0; i < 12; i++) last = await c.get("/api/admin/threads", { headers: { Authorization: "Bearer x" } });
  assert.equal(last.status, 429);
  assert.equal((await c.admin("threads")).status, 200);
});

test("换着 IP 刷也有总量上限", async t => {
  const c = await start(t, { GLOBAL_NEW_PER_HOUR: 2, GLOBAL_REPLY_PER_HOUR: 4 });
  let i = 0;
  const write = async () => (await c.post("/api/threads", { body: "刷" }, { ip: `10.0.0.${++i}` })).status;
  assert.equal(await write(), 200);
  const code = await c.send("正常的");
  assert.equal(await write(), 429);
  const reply = async () => (await c.post("/api/thread/reply", { code, body: "刷" }, { ip: `10.0.1.${++i}` })).status;
  assert.deepEqual([await reply(), await reply(), await reply()], [200, 200, 429]);
});

test("没配口令、没配密钥时关着", async t => {
  const short = await start(t, { ADMIN_TOKEN: "short" });
  assert.equal((await short.get("/api/admin/threads", { headers: { Authorization: "Bearer short" } })).status, 503);
  const none = await start(t, { SECRET_KEY: "" });
  assert.equal((await none.post("/api/threads", { body: "x" })).status, 503);
});

test("内容检查", async t => {
  const c = await start(t);
  const send = async json => (await c.post("/api/threads", json)).status;
  assert.equal(await send({ body: "   " }), 400);
  assert.equal(await send({ body: "x".repeat(2001) }), 422);
  assert.equal(await send({}), 422);
  assert.equal(await send({ body: 123 }), 422);
  assert.equal(await send([]), 422);
  assert.equal(await send({ body: "x", allow_public: "yes" }), 422);
  assert.equal((await c.call("POST", "/api/threads", { body: "{坏的" })).status, 422);
  assert.equal((await c.post("/api/thread/view", { code: "not-a-code" })).status, 404);
  assert.equal((await c.post("/api/thread/view", { code: 5 })).status, 422);
  assert.equal((await c.get("/api/nope")).status, 404);
  assert.equal((await c.get("/api/threads")).status, 405);
  assert.equal((await c.admin("threads/1%27")).status, 404);
  // 太大的不收。分块上传没有 Content-Length，也要拦
  assert.equal((await c.call("POST", "/api/threads", { body: `{"body":"${"x".repeat(70000)}"}` })).status, 413);
  const chunks = new ReadableStream({ start(s) { for (let i = 0; i < 10; i++) s.enqueue(new Uint8Array(8192).fill(120)); s.close(); } });
  assert.equal((await c.call("POST", "/api/threads", { body: chunks })).status, 413);
  // 2000 个表情也算 2000 字
  assert.equal(await send({ body: "😀".repeat(2000) }), 200);
});

test("页面和响应头", async t => {
  const c = await start(t);
  const { headers } = await c.get("/api/config");
  assert.equal(headers.get("cache-control"), "no-store");
  const version = headers.get("x-page-version");
  for (const path of ["/", "/wall", "/admin", "/changelog"]) {
    const r = await c.get(path);
    assert.equal(r.status, 200, path);
    assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(r.headers.get("cache-control"), "no-cache");
    assert.ok(!r.headers.has("set-cookie") && !headers.has("set-cookie"));
    // 样式和脚本带版本号；页面和接口报的版本一样，不一样时开着的旧页面会提示刷新
    assert.ok(r.text.includes(`<html data-version="${version}"`));
    assert.ok(!r.text.includes('.css"') && !r.text.includes('.js"'), path);
    for (const [, url] of r.text.matchAll(/(?:src|href)="(\/static\/[^"]+)"/g)) {
      const f = await c.get(url);
      assert.ok(f.status === 200 && f.text.length > 400, url);
      assert.match(f.headers.get("cache-control"), /immutable/);
    }
  }
  assert.equal((await c.get("/nope")).status, 404);
  assert.equal((await c.get("/static/nope.js?v=1")).headers.get("cache-control"), "no-cache"); // 没有的文件不能让浏览器存着
  assert.equal((await c.get("/meta.js")).status, 404);
});

test("http 会跳到 https", async t => {
  const c = await start(t, { LOCAL: "" });
  // 本机测试会把跳转地址改回 http，这里只看有没有跳；线上用 curl -I http://网址 看
  const r = await c.get("/wall?a=1");
  assert.equal(r.status, 301);
  assert.match(r.headers.get("location"), /\/wall\?a=1$/);
});

test("一条对话的消息数有上限", async t => {
  const c = await start(t, { MAX_MESSAGES_PER_THREAD: 3 });
  const code = await c.send("一");
  const reply = async body => (await c.post("/api/thread/reply", { code, body })).status;
  assert.deepEqual([await reply("二"), await reply("三"), await reply("四")], [200, 200, 409]);
});

test("很久没动静的对话自动删除", async t => {
  const c = await start(t);
  const old = await c.send("很久以前的"), pub = await c.send("很久以前、已上墙", { allow_public: true }), fresh = await c.send("最近的");
  const { id } = (await c.threads()).find(x => x.allow_public);
  await c.admin(`threads/${id}/publish`, { items: await c.pick(id) });
  await c.db.prepare("UPDATE messages SET created_at = created_at - 200*86400 WHERE body LIKE '很久以前%'").run();
  await c.worker.scheduled({ cron: "17 19 * * *" });
  assert.equal((await c.post("/api/thread/view", { code: old })).status, 404);
  assert.equal((await c.post("/api/thread/view", { code: pub })).status, 200); // 上墙的保留
  assert.equal((await c.post("/api/thread/view", { code: fresh })).status, 200);
});

test("组别和类别", async t => {
  const c = await start(t);
  const { data } = await c.get("/api/config");
  assert.ok(data.teams.includes("机械") && data.categories.includes("其他"));
  await c.send("不填");
  await c.send("填了", { team: "电控", category: "训练安排" });
  assert.equal((await c.post("/api/threads", { body: "乱填", team: "黑客组" })).status, 400);
  const items = Object.fromEntries((await c.threads()).map(x => [x.preview, x]));
  assert.equal(items["不填"].team, null);
  assert.equal(items["填了"].team, "电控");
  assert.equal(items["填了"].category, "训练安排");
  assert.ok(!(await c.get("/api/wall")).text.includes("team")); // 不会出现在回复墙上
  assert.equal((await c.thread(items["填了"].id)).team, "电控");
});

test("加急和催一催", async t => {
  const c = await start(t);
  const calm = await c.send("不急的");
  await c.send("很急的", { urgent: true });
  let items = await c.threads();
  assert.deepEqual(items.map(x => [x.preview, x.urgent]), [["很急的", true], ["不急的", false]]); // 加急的排前面
  for (const x of items) await c.thread(x.id);
  const nudge = async code => c.post("/api/thread/nudge", { code });
  assert.equal((await c.view(calm)).can_nudge, true);
  // 催一催：重新变成未读、被催 1 次、排到最前
  assert.equal((await nudge(calm)).status, 200);
  [items] = [await c.threads()];
  assert.deepEqual([items[0].preview, items[0].unread, items[0].nudges], ["不急的", true, 1]);
  // 一天只能催一次
  const again = await nudge(calm);
  assert.equal(again.status, 429);
  assert.match(again.data.detail, /明天/);
  assert.equal((await c.view(calm)).can_nudge, false);
  // 管理员回复后，被催次数清零
  const { id } = items[0];
  await c.admin(`threads/${id}/reply`, { body: "收到" });
  assert.equal((await c.thread(id)).nudges, 0);
  // 过了一天又能催
  await c.db.prepare("UPDATE threads SET last_nudge_at = last_nudge_at - 86400").run();
  assert.equal((await nudge(calm)).status, 200);
  // 结束的对话不能催，错的取件码 404
  await c.admin(`threads/${id}/close?closed=true`, {});
  assert.equal((await nudge(calm)).status, 409);
  assert.equal((await nudge("AAAA-AAAA")).status, 404);
});

test("取件码只有写信的人知道", async t => {
  const c = await start(t);
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push(await c.send(`第${i}封`, { allow_public: true }));
  const hashes = (await c.db.prepare("SELECT code_hash FROM threads").all()).results.map(r => r.code_hash);
  assert.ok(hashes.every(h => /^[0-9a-f]{64}$/.test(h)) && new Set(hashes).size === 3);
  const items = await c.threads();
  await c.admin(`threads/${items[0].id}/publish`, { items: await c.pick(items[0].id) });
  const texts = [(await c.admin("threads")).text, (await c.get("/api/wall")).text, (await c.admin("posts")).text];
  for (const x of items) texts.push((await c.admin("threads/" + x.id)).text);
  for (const text of texts) {
    for (const secret of [...codes, ...codes.map(x => x.replace("-", "")), ...hashes]) assert.ok(!text.includes(secret));
    assert.ok(!text.toLowerCase().includes("code")); // 连这样的字段名都没有
  }
  // 墙上每条只有说的话和上墙时间，没有任何能对上人的字段
  for (const w of await c.wall()) {
    assert.deepEqual(Object.keys(w), ["id", "messages", "created_at", "comments_open", "comments"]);
    for (const m of w.messages) assert.deepEqual(Object.keys(m), ["sender", "body"]);
  }
});

test("帖子和评论", async t => {
  const c = await start(t);
  const say = async (id, body, o) => (await c.post(`/api/posts/${id}/comments`, { body }, o)).status;
  // 管理员发帖
  assert.equal((await c.admin("posts", { body: "周日训练改时间，大家怎么看" })).status, 200);
  const [post] = await c.wall();
  assert.deepEqual(post.messages, [{ sender: "admin", body: "周日训练改时间，大家怎么看" }]);
  assert.equal(post.comments_open, true);

  // 评论先审后发：没过审的，墙上一个字都看不到
  assert.equal(await say(post.id, "早上起不来"), 200);
  assert.equal(await say(post.id, "某某就是懒"), 200);
  assert.deepEqual((await c.wall())[0].comments, []);
  const [good, bad] = (await c.board())[0].comments;
  assert.ok(!good.approved && !bad.approved);
  // 通过一条、删一条。公开的时间是通过的时间，不是写的时间
  await c.db.prepare("UPDATE comments SET created_at = created_at - 7200").run();
  assert.equal((await c.admin(`comments/${good.id}/approve`, {})).status, 200);
  assert.equal(await c.del("comments/" + bad.id), 200);
  const [shown, ...rest] = (await c.wall())[0].comments;
  assert.equal(rest.length, 0);
  assert.deepEqual(Object.keys(shown), ["sender", "body", "created_at", "edited"]);
  assert.ok(shown.body === "早上起不来" && shown.sender === "member" && shown.created_at >= good.created_at);
  assert.equal((await c.admin(`comments/${good.id}/approve`, {})).status, 404); // 不能重复通过
  // 管理员评论直接公开
  const mine = await c.admin(`posts/${post.id}/comments`, { body: "那改下午" });
  assert.ok(mine.data.id && mine.data.approved);
  assert.deepEqual((await c.wall())[0].comments.map(x => x.sender).sort(), ["admin", "member"]);

  // 关掉、打开评论
  assert.equal((await c.admin(`posts/${post.id}/open?comments=false`, {})).status, 200);
  assert.equal(await say(post.id, "还能说吗"), 409);
  assert.equal((await c.wall())[0].comments_open, false);
  await c.admin(`posts/${post.id}/open?comments=true`, {});
  assert.equal(await say(post.id, "又能说了"), 200);
  // 没有的帖子、太长、没口令
  assert.equal(await say(999, "x"), 404);
  assert.equal(await say(post.id, "x".repeat(501)), 422);
  for (const [method, path] of [["GET", "posts"], ["POST", "posts"], ["DELETE", "posts/1"], ["PUT", "posts/1"], ["POST", "posts/1/open"],
    ["POST", "posts/1/comments"], ["POST", "comments/1/approve"], ["DELETE", "comments/1"], ["PUT", "comments/1"],
    ["PUT", "messages/1"], ["DELETE", "messages/1"], ["GET", "threads/1"], ["DELETE", "threads/1"], ["POST", "threads/1/reply"],
    ["POST", "threads/1/publish"], ["POST", "threads/1/unpublish"], ["POST", "threads/1/close"]])
    assert.ok([401, 429].includes((await c.call(method, "/api/admin/" + path)).status), path);
  // 删帖，评论一起没
  assert.equal(await c.del("posts/" + post.id), 200);
  assert.deepEqual(await c.wall(), []);
  assert.equal(await c.count("comments"), 0);
});

test("评论的总开关和上限", async t => {
  const full = await start(t, { MAX_PENDING_COMMENTS: 1 });
  await full.admin("posts", { body: "帖子" });
  const path = `/api/posts/${(await full.wall())[0].id}/comments`;
  assert.equal((await full.post(path, { body: "一" })).status, 200);
  assert.equal((await full.post(path, { body: "二" })).status, 429);
  const off = await start(t, { COMMENTS_ON: "0" });
  await off.admin("posts", { body: "帖子" });
  const [post] = await off.wall();
  assert.equal(post.comments_open, false);
  assert.equal((await off.post(`/api/posts/${post.id}/comments`, { body: "一" })).status, 409);
});

test("管理员能改发出去的东西", async t => {
  const c = await start(t);
  const code = await c.send("张三老迟到", { allow_public: true });
  const [{ id }] = await c.threads();
  await c.admin(`threads/${id}/reply`, { body: "周一处里" });
  const [ask, reply] = (await c.thread(id)).messages;
  const view = async () => (await c.view(code)).messages;

  // 自己的回复能改，提问人看得到「改过」；队员的原话改不了也删不了
  assert.equal(await c.put("messages/" + reply.id, { body: "周一处理" }), 200);
  assert.deepEqual((await view()).map(m => [m.body, m.edited]), [["张三老迟到", false], ["周一处理", true]]);
  assert.equal(await c.put("messages/" + ask.id, { body: "乱改" }), 404);
  assert.equal(await c.del("messages/" + ask.id), 404);
  assert.equal((await view())[0].body, "张三老迟到");

  // 墙上的直接改、直接去掉一句，原对话不变
  await c.admin(`threads/${id}/publish`, { items: await c.pick(id, 2) });
  const bodies = async () => (await c.wall())[0].messages.map(m => m.body);
  const pid = (await c.thread(id)).post_id;
  assert.equal(pid, (await c.wall())[0].id);
  assert.equal(await c.put("posts/" + pid, { index: 0, body: "有人老迟到" }), 200);
  assert.deepEqual(await bodies(), ["有人老迟到", "周一处理"]);
  assert.equal(await c.put("posts/" + pid, { index: 1 }), 200);
  assert.deepEqual(await bodies(), ["有人老迟到"]);
  assert.equal(await c.put("posts/" + pid, { index: 0 }), 400); // 最后一句不能去掉，要撤就整条撤
  assert.equal(await c.put("posts/" + pid, { index: 5, body: "x" }), 404);
  assert.equal(await c.put("posts/" + pid, { index: -1, body: "x" }), 422);
  assert.equal((await view())[0].body, "张三老迟到");
  // 再选的时候，改过的字还在
  assert.deepEqual((await c.thread(id)).public_items[0], { id: ask.id, sender: "member", body: "有人老迟到" });

  // 评论改完再通过，墙上标出改过；改不等于通过
  await c.post(`/api/posts/${pid}/comments`, { body: "就是张三" });
  const [{ id: cid }] = (await c.board())[0].comments;
  assert.equal(await c.put("comments/" + cid, { body: "我也见过" }), 200);
  assert.deepEqual((await c.wall())[0].comments, []);
  assert.equal(await c.put("comments/" + cid, { body: "  " }), 400);
  assert.equal(await c.put("comments/" + cid, { body: "x".repeat(501) }), 422);
  await c.admin(`comments/${cid}/approve`, {});
  assert.deepEqual((await c.wall())[0].comments.map(x => [x.body, x.edited]), [["我也见过", true]]);
  assert.equal(await c.put("comments/999", { body: "x" }), 404);

  // 撤回回复
  assert.equal(await c.del("messages/" + reply.id), 200);
  assert.deepEqual((await view()).map(m => m.sender), ["member"]);
});

test("评论跟着对话走", async t => {
  // 对话上墙后也能评论；改内容时评论保留，提问人取消公开时评论一起撤
  const c = await start(t);
  const code = await c.send("原话", { allow_public: true });
  const [{ id }] = await c.threads();
  const publish = async body => (await c.admin(`threads/${id}/publish`, { items: [{ ...(await c.pick(id))[0], body }] })).status;
  assert.equal(await publish("第一版"), 200);
  const [post] = await c.wall();
  await c.post(`/api/posts/${post.id}/comments`, { body: "同意" });
  await c.admin(`comments/${(await c.board())[0].comments[0].id}/approve`, {});
  assert.equal(await publish("第二版"), 200);
  const [again] = await c.wall();
  assert.ok(again.id === post.id && again.messages[0].body === "第二版" && again.comments.length === 1);
  await c.post("/api/thread/consent", { code, allow_public: false });
  assert.deepEqual(await c.wall(), []);
  assert.equal(await c.count("comments"), 0);
  // 管理员自己从墙上撤下也一样
  await c.post("/api/thread/consent", { code, allow_public: true });
  await publish("第三版");
  assert.equal((await c.admin(`threads/${id}/unpublish`, {})).status, 200);
  assert.deepEqual(await c.wall(), []);
});

test("更新日志", async t => {
  const c = await start(t);
  const { entries, version } = (await c.get("/api/changelog")).data;
  assert.equal(version, entries[0].version);
  // 版本号从新到旧排，每段都有内容、有日期
  const key = v => v.split(".").reduce((n, x) => n * 1000 + Number(x), 0);
  for (let i = 1; i < entries.length; i++) assert.ok(key(entries[i - 1].version) > key(entries[i].version));
  assert.ok(entries.every(e => e.items.length && e.date));
  for (const page of ["", "wall", "admin"]) assert.ok((await c.get("/" + page)).text.includes('href="/changelog"'));
  // 解析器：认「## 版本 · 日期」和「- 」开头的行，别的忽略
  assert.deepEqual(parseChangelog("# 标题\n说明\n## 2.0.0 · 2027-01-01\n- 甲\n- 乙\n\n## 1.0.0\n- 丙\n"), [
    { version: "2.0.0", date: "2027-01-01", items: ["甲", "乙"] }, { version: "1.0.0", date: "", items: ["丙"] }]);
});
