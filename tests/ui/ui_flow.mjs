// 页面流程测试：用 jsdom 模拟微信内置浏览器（UA + localStorage），把每个页面点一遍。
// 先启动服务：DATA_DIR=/tmp/mbtest ADMIN_TOKEN=local-test-token-abcdef CLIENT_IP_HEADER=X-Real-IP \
//   uvicorn app.main:app --port 8765 --no-access-log
// 再运行：cd tests/ui && npm install jsdom@24 && node ui_flow.mjs
import { JSDOM, ResourceLoader } from "jsdom";
const BASE = process.env.BASE || "http://127.0.0.1:8765";
const TOKEN = process.env.ADMIN_TOKEN || "local-test-token-abcdef";
const UA = "Mozilla/5.0 (Linux; Android 14; V2309A) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116 Mobile Safari/537.36 XWEB/1160065 MMWEBSDK/20231202 MicroMessenger/8.0.47.2560(0x28002F30) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN";
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0;
const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } pass++; console.log("ok -", m); };

async function open(path, storage = {}) {
  const dom = await JSDOM.fromURL(BASE + path, {
    runScripts: "dangerously", resources: new ResourceLoader({ userAgent: UA }), pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = (u, o) => fetch(new URL(u, BASE), o);
      w.confirm = () => true; w.alert = m => console.log("alert:", m);
      w.HTMLElement.prototype.scrollIntoView = () => {};
      for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
    },
  });
  await sleep(600);
  return dom.window;
}
const q = (w, s) => w.document.querySelector(s);
const qa = (w, s) => [...w.document.querySelectorAll(s)];
const click = (w, e) => e.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
const type = (w, ta, v) => { ta.value = v; ta.dispatchEvent(new w.Event("input", { bubbles: true })); };
const chip = (w, group, label) => qa(w, group + " .chip").find(c => c.textContent === label);
const btnText = (w, scope, t) => qa(w, scope + " button").find(b => b.textContent.trim() === t);
async function confirmSheet(w) { await sleep(50); const b = q(w, ".sheet .btn.danger, .sheet .btn.primary"); ok(b, "弹出页内确认框（不用 confirm）"); click(w, b); await sleep(400); }

// 1. 提交
let m = await open("/");
ok(q(m, "#mine").hidden, "首次打开没有「我的对话」");
ok(qa(m, "#teamChips .chip").length === 5 && qa(m, "#catChips .chip").length === 6, "组别、类别是可点的标签");
ok(qa(m, ".chip[aria-pressed=true]").length === 0, "组别、类别默认都不选");
click(m, chip(m, "#teamChips", "机械")); click(m, chip(m, "#teamChips", "机械"));
ok(qa(m, "#teamChips .chip[aria-pressed=true]").length === 0, "再点一次可以取消");
click(m, q(m, "#send")); await sleep(200);
ok(q(m, "#sendMsg").textContent === "先写点什么吧", "空内容不发送，有提示");
type(m, q(m, "#body"), "训练时间能不能改到晚上？"); q(m, "#allowPublic").checked = true; q(m, "#urgent").checked = true; q(m, "#urgent").dispatchEvent(new m.Event("change", { bubbles: true }));
ok(q(m, ".urgent-row").classList.contains("on"), "打开加急后整行变色");
ok(q(m, "#counter").textContent.startsWith("12 /"), "字数统计跟着变");
click(m, chip(m, "#teamChips", "电控")); click(m, chip(m, "#catChips", "训练安排"));
click(m, q(m, "#send")); await sleep(500);
const code = q(m, "#newCode").textContent;
ok(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/.test(code), "显示取件码 " + code);
ok(!q(m, "#sent").hidden && !q(m, "#savedNote").hidden && q(m, "#write").hidden, "显示「送到了」和已保存提示");
const stored = m.localStorage.getItem("anonmb.codes");
ok(JSON.parse(stored)[0].code === code, "取件码存进了本机 localStorage");
ok(!q(m, "#mine").hidden && q(m, "#threads .pill.wait").textContent === "等管理员回复", "我的对话显示「等管理员回复」");
ok(q(m, "#threads .pill.urgent")?.textContent === "加急" && !q(m, "#urgent").checked && !q(m, ".urgent-row").classList.contains("on"), "勾了加急的对话有「加急」标记，开关已复位");
click(m, q(m, "#copy")); await sleep(100);
ok(q(m, ".toast").textContent.length > 0, "复制按钮有反馈：" + q(m, ".toast").textContent);
click(m, btnText(m, "#sent", "再写一封"));
ok(!q(m, "#write").hidden && q(m, ".chip[aria-pressed=true]") === null, "可以再写一封，标签已清空");

// 2. 管理员登录、回复
let a = await open("/admin");
q(a, "#token").value = "wrong"; click(a, q(a, "#loginBtn")); await sleep(300);
ok(q(a, "#loginMsg").textContent === "管理口令不对", "错误口令被拒");
q(a, "#token").value = TOKEN; click(a, q(a, "#loginBtn")); await sleep(600);
ok(!q(a, "#panel").hidden, "管理员登录成功");
ok(q(a, "#threads .pill.new") && q(a, "#statUnread").textContent === "1", "列表和统计显示 1 条新留言");
ok(!a.document.body.textContent.includes(code), "管理页面看不到取件码");
ok(qa(a, "#threads .pill.tag").map(b => b.textContent).join(",") === "电控组,训练安排", "管理页显示组别和类别");
ok(q(a, "#threads .pill.urgent")?.textContent === "加急", "管理页显示「加急」");
click(a, chip(a, "#fTeam", "机械"));
ok(qa(a, "#threads .thread-head").length === 0 && q(a, "#threads .empty"), "按组别筛选：机械组没有，显示空状态");
click(a, chip(a, "#fTeam", "电控"));
ok(qa(a, "#threads .thread-head").length === 1, "按组别筛选：电控组有 1 条");
click(a, chip(a, "#fTeam", "全部"));
click(a, q(a, "#threads .thread-head")); await sleep(400);
ok(q(a, ".thread-detail .bubble.them").textContent.includes("训练时间"), "管理员看到原文（左边气泡）");
const rbtn = q(a, ".thread-detail .send-icon");
ok(rbtn.disabled, "没写内容时回复按钮是灰的");
type(a, q(a, ".reply-box textarea"), "可以，下周开始 19:00");
click(a, rbtn); await sleep(600);
ok(q(a, ".thread-detail .bubble.me")?.textContent.includes("19:00"), "管理员回复已显示（右边气泡）");
click(a, btnText(a, ".thread-detail", "改"));
q(a, ".bubble-edit").value = "可以，下周开始 19:00 "; click(a, btnText(a, ".thread-detail", "不改了"));
ok(!q(a, ".bubble-edit") && q(a, ".thread-detail .bubble.me"), "改到一半可以不改了");
click(a, btnText(a, ".thread-detail", "改"));
q(a, ".bubble-edit").value = "可以，下周开始 19:00"; click(a, btnText(a, ".thread-detail", "改好了")); await sleep(400);
ok(q(a, ".thread-detail .bubble.me .meta").textContent.endsWith("改过"), "自己的回复能改，标出「改过」");
ok(qa(a, ".thread-detail > .chat .bubble-tools").length === 1, "队员的话旁边没有「改」");

// 3. 同一台手机再打开：自动显示、有新回复
m = await open("/", { "anonmb.codes": stored });
ok(q(m, "#threads .pill.new")?.textContent === "有新回复" && q(m, "#tabMine.dot"), "再次打开自动显示「有新回复」，不用输码");
click(m, q(m, "#threads .thread-head")); await sleep(100);
ok(q(m, ".bubble.them")?.textContent.includes("19:00"), "队员看到管理员回复");
ok(!q(m, "#threads .pill.new") && !q(m, "#tabMine.dot"), "点开后「有新回复」和底部小圆点消失");
const seenStore = m.localStorage.getItem("anonmb.codes");
ok(JSON.parse(seenStore)[0].seen === 1, "已读状态存在本机");
type(m, q(m, ".reply-box textarea"), "周六也是吗？");
click(m, q(m, ".thread-detail .send-icon")); await sleep(600);
ok(qa(m, ".bubble.me").length === 2, "追问发出");
let nudge = q(m, ".thread-detail .nudge");
ok(nudge && !nudge.disabled && nudge.textContent === "催一催", "对话里有「催一催」按钮");
click(m, nudge); await sleep(500);
nudge = q(m, ".thread-detail .nudge");
ok(nudge.disabled && nudge.textContent === "今天催过了" && q(m, ".toast").textContent.includes("催到了"), "催一催有反馈，之后变成「今天催过了」");
m = await open("/", { "anonmb.codes": m.localStorage.getItem("anonmb.codes") });
click(m, q(m, "#threads .thread-head")); await sleep(100);
ok(q(m, ".thread-detail .nudge").disabled, "重新打开页面还是「今天催过了」（一天一次）");

// 4. 管理员：追问变未读，发布到回复墙
a = await (async () => { const w = await open("/admin"); q(w, "#token").value = TOKEN; click(w, q(w, "#loginBtn")); await sleep(600); return w; })();
ok(q(a, "#threads .pill.new"), "追问后又显示新留言");
ok(q(a, "#threads .pill.nudged")?.textContent === "被催 1 次", "管理页显示「被催 1 次」");
click(a, q(a, "#threads .thread-head")); await sleep(400);
ok(q(a, ".publish .notice")?.textContent.includes("点名"), "发布区有「别公开点名内容」提示");
click(a, btnText(a, ".publish", "选几句上墙"));
const marked = () => qa(a, ".picking .bubble").map(b => b.getAttribute("aria-checked")).join();
ok(marked() === "false,false,false" && q(a, ".pick-bar .btn.primary").disabled, "进入选择：默认一句都不选，不能往下走");
click(a, btnText(a, ".pick-bar", "全选"));
ok(marked() === "true,true,true", "可以全选");
click(a, qa(a, ".picking .bubble")[2]);
ok(marked() === "true,true,false", "点气泡可以去掉一句");
click(a, btnText(a, ".pick-bar", "预览 2 句"));
ok(qa(a, ".qa .bubble").length === 2 && q(a, ".qa .bubble .meta").textContent === "匿名队员", "预览只有选中的两句");
click(a, btnText(a, ".qa", "改"));
ok(btnText(a, ".pick-bar", "发布到回复墙").disabled, "改到一半不能发布");
q(a, ".bubble-edit").value = "训练能否挪到晚上"; click(a, btnText(a, ".qa", "改好了"));
ok(q(a, ".qa .bubble.them").textContent.includes("训练能否挪到晚上"), "预览里看到改过的话");
click(a, btnText(a, ".pick-bar", "回去重选"));
ok(marked() === "true,true,false", "回去重选，之前选的还在");
click(a, btnText(a, ".pick-bar", "预览 2 句"));
click(a, btnText(a, ".pick-bar", "发布到回复墙")); await sleep(600);
ok(q(a, ".publish .chat").closest("[hidden]"), "墙上那份平时收起来");
click(a, btnText(a, ".publish", "改文字"));
ok(!q(a, ".publish .chat").closest("[hidden]") && btnText(a, ".publish", "收起"), "点「改文字」展开");
ok(q(a, ".publish h3").textContent === "已在回复墙上" && qa(a, ".thread-detail > .chat .bubble")[0].textContent.includes("训练时间能不能改到晚上"), "发布后原对话不变");
ok(q(a, "#threads .pill.pub") && q(a, "#statPub").textContent === "1", "发布成功，列表显示已上墙");

// 5. 回复墙
const wall = await open("/wall");
ok(qa(wall, ".qa .bubble").map(b => b.textContent).join("|") === "匿名队员训练能否挪到晚上|管理员可以，下周开始 19:00", "回复墙上是选中的两句，改过的显示改过的");
ok(!wall.document.body.textContent.includes("训练时间能不能") && !wall.document.body.textContent.includes("周六也是吗"), "原话和没选的都不在墙上");

// 5b. 帖子和评论：先审后发
type(wall, q(wall, ".qa .reply-box textarea"), "我也觉得早上太累");
click(wall, q(wall, ".qa .send-icon")); await sleep(400);
ok(!q(wall, ".comments .closed-note").hidden && q(wall, ".qa .reply-box textarea").value === "", "评论发出，提示等审核");
let wall2 = await open("/wall");
ok(qa(wall2, ".comment").length === 0, "没过审的评论墙上看不到");
click(a, q(a, "#refresh")); await sleep(600);
ok(q(a, "#tabPosts").textContent === "帖子 · 1 条待审", "管理页提示 1 条待审");
click(a, q(a, "#tabPosts")); await sleep(100);
ok(q(a, "#letters").hidden && !q(a, "#composer").hidden && qa(a, "#threads .thread").length === 1, "切到帖子页");
click(a, q(a, "#threads .thread-head")); await sleep(100);
ok(q(a, ".comment.pending .text").textContent === "我也觉得早上太累", "点开帖子看到待审的评论");
click(a, btnText(a, ".comment.pending", "改"));
q(a, ".comment .bubble-edit").value = "早上太累"; click(a, btnText(a, ".comment.pending", "改好了")); await sleep(400);
ok(q(a, ".comment.pending .text").textContent === "早上太累" && q(a, ".comment.pending .meta").textContent.includes("管理员改过"), "待审的评论可以先改再通过");
click(a, btnText(a, ".comment.pending", "通过")); await sleep(400);
ok(!q(a, ".comment.pending") && q(a, "#tabPosts").textContent === "帖子", "通过后待审清零");
type(a, q(a, ".thread-detail .reply-box textarea"), "收到"); click(a, q(a, ".thread-detail .send-icon")); await sleep(400);
wall2 = await open("/wall");
ok(qa(wall2, ".comment .text").map(x => x.textContent).join("|") === "早上太累|收到", "墙上出现队员和管理员的评论");
click(a, btnText(a, ".actions", "关闭评论")); await sleep(400);
wall2 = await open("/wall");
ok(!q(wall2, ".reply-box") && q(wall2, ".comments .closed-note").textContent.includes("关了"), "关闭评论后没有输入框");
type(a, q(a, "#newPost"), "大家好"); click(a, q(a, "#publishPost")); await sleep(600);
ok(qa(a, "#threads .thread").length === 2, "管理员发帖");
wall2 = await open("/wall");
ok(qa(wall2, ".qa").length === 2 && q(wall2, ".qa .post-text").textContent === "管理员大家好", "墙上看到管理员的帖子");
click(a, qa(a, "#threads .thread-head")[0]); await sleep(100);
click(a, btnText(a, ".thread:first-child .qa", "改"));
q(a, ".qa .bubble-edit").value = "大家晚上好"; click(a, btnText(a, ".thread:first-child .qa", "改好了")); await sleep(400);
wall2 = await open("/wall");
ok(q(wall2, ".qa .post-text").textContent === "管理员大家晚上好", "发出去的帖子能改");
click(a, [...qa(a, ".thread-detail:not([hidden]) .actions .btn.danger")].find(x => x.textContent === "删除帖子")); await confirmSheet(a); await sleep(400);
ok(qa(a, "#threads .thread").length === 1, "删除帖子");
click(a, q(a, "#tabLetters"));
ok(!q(a, "#letters").hidden && qa(a, "#threads .thread").length >= 1, "切回信件");

// 6. 不在这台设备上记住
m = await open("/", { "anonmb.codes": seenStore });
type(m, q(m, "#body"), "第二封，不想留在手机上"); q(m, "#noRemember").checked = true;
click(m, q(m, "#send")); await sleep(500);
ok(!q(m, "#notSavedNote").hidden && q(m, "#savedNote").hidden, "选了不记住：提示马上复制");
ok(JSON.parse(m.localStorage.getItem("anonmb.codes")).length === 1, "本机只保存了第一条");
const code2 = q(m, "#newCode").textContent;

// 7. 用取件码找回
const enter = async (w, v) => { type(w, q(w, "#codeInput"), v); click(w, q(w, "#codeBtn")); await sleep(500); };
await enter(m, "7k3");
ok(q(m, "#codeMsg").textContent.includes("8 位"), "没输够 8 位有提示");
await enter(m, "aaaaaaaa");
ok(q(m, "#codeInput").value === "AAAA-AAAA" && q(m, "#codeMsg").textContent.includes("取件码不对"), "自动变大写、加横杠，输错了有提示");
await enter(m, code2.toLowerCase());
ok(m.location.hash === "#mine" && m.document.body.classList.contains("view-mine"), "找到后跳到「看回复」那一屏");
ok(qa(m, "#threads .thread.open").length === 1 && q(m, "#threads .thread.open .codetext").textContent === code2, "那条对话直接点开");
ok(q(m, "#topTitle").textContent === "看回复", "标题变成「看回复」");
m.history.back(); await sleep(300);
ok(qa(m, "#threads .thread.open").length === 0 && m.location.hash === "#mine", "手机按返回键：退回列表，不离开网站");
click(m, qa(m, "#threads .thread-head").find(h => h.textContent.includes("第二封"))); await sleep(100);
click(m, q(m, ".thread.open .more-btn"));
ok(q(m, ".thread-detail.more .thread-foot"), "右上角 ⋯ 打开菜单");
ok(q(m, "#tabMine").hasAttribute("aria-current"), "底部导航停在「看回复」");
const wallIn = await open("/wall");
ok(q(wallIn, "#codeBox") && !q(wallIn, ".thread-detail"), "回复墙页面也能输取件码");
ok(JSON.parse(m.localStorage.getItem("anonmb.codes")).length === 2 && qa(m, "#threads > .thread").length === 2, "用取件码找回后出现在我的对话");

// 8. 从本机移除一条
click(m, q(m, ".thread.open .thread-foot .btn.danger")); await confirmSheet(m);
ok(JSON.parse(m.localStorage.getItem("anonmb.codes")).length === 1, "移除一条后本机只剩一条");

// 9. 清除本机记录
click(m, q(m, "#forgetAll")); await confirmSheet(m);
ok(m.localStorage.getItem("anonmb.codes") === "[]" && q(m, "#mine").hidden, "清除本机记录后不再显示");

// 10. 管理员删除（页内确认框）
a = await (async () => { const w = await open("/admin"); q(w, "#token").value = TOKEN; click(w, q(w, "#loginBtn")); await sleep(600); return w; })();
const before = qa(a, "#threads .thread").length;
click(a, qa(a, "#threads .thread-head")[0]); await sleep(400);
click(a, q(a, ".actions .btn.danger")); await confirmSheet(a);
ok(qa(a, "#threads .thread").length === before - 1, "删除后列表少一条");

// 11. 更新提醒和更新日志
let u = await open("/");
ok(!q(u, ".sheet.update") && /^\d+\.\d+\.\d+$/.test(u.localStorage.getItem("anonmb.version") || ""), "第一次打开不弹更新提醒，只在本机记下版本号");
const cur = u.localStorage.getItem("anonmb.version");
u = await open("/", { "anonmb.version": cur });
ok(!q(u, ".sheet.update"), "版本没变不弹");
u = await open("/wall", { "anonmb.version": "1.3.0" });
ok(q(u, ".sheet.update .ver")?.textContent === cur && qa(u, ".sheet.update .changes li").length > 0, "网站更新后弹出「有新版本」和改动");
click(u, btnText(u, ".sheet.update", "知道了")); await sleep(100);
ok(!q(u, ".sheet.update") && u.localStorage.getItem("anonmb.version") === cur, "点「知道了」关掉，之后不再弹");
u = await open("/changelog");
ok(q(u, "#current").textContent === "当前版本 " + cur && qa(u, "ul.log").length >= 2 && q(u, ".log-head .pill.tag")?.textContent === "当前", "更新日志页列出各版本");
ok(!u.document.body.textContent.includes("##"), "更新日志页不露出原始格式符号");

console.log(`\n全部 ${pass} 项通过`);
process.exit(0);
