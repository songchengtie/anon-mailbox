import { JSDOM, ResourceLoader, VirtualConsole } from "jsdom";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/116 Mobile Safari/537.36 MicroMessenger/8.0.47";
const vc = new VirtualConsole(); const errs = [];
vc.on("jsdomError", e => errs.push(String(e.message || e))); vc.on("error", e => errs.push(String(e)));
const dom = await JSDOM.fromURL("http://127.0.0.1:8790/index.html", { runScripts: "dangerously",
  resources: new ResourceLoader({ userAgent: UA }), pretendToBeVisual: true, virtualConsole: vc,
  beforeParse(w) { w.HTMLElement.prototype.scrollIntoView = () => {}; } });
await sleep(Number(process.env.WAIT||3000));
const w = dom.window, d = w.document;
const fr = id => d.getElementById(id).contentWindow;
let n = 0; const ok = (c, m) => { if (!c) { console.log("FAIL", m); process.exitCode = 1; } else { n++; console.log("ok -", m); } };
const m = fr("f-member").document;
ok(m.querySelectorAll("#threads .thread").length === 2, "队员页带两条假对话");
ok(m.querySelector(".pill.new")?.textContent === "有新回复", "一条有新回复");
ok(m.querySelectorAll("#teamChips .chip").length === 5, "组别标签已出现");
const a = fr("f-admin").document;
ok(!a.getElementById("panel").hidden, "管理页自动登录");
ok(a.getElementById("statUnread").textContent === "2" && a.querySelectorAll("#threads .thread").length === 6, "管理页 6 条，2 条待处理");
const wl = fr("f-wall").document;
ok(wl.querySelectorAll(".qa").length === 3 && wl.querySelectorAll(".comment").length === 2, "回复墙三条，没过审的评论不显示");
ok(a.getElementById("tabPosts").textContent === "帖子 · 1 条待审", "管理页提示有评论待审");
// 队员发一封，管理员那边看得到
const mw = fr("f-member");
const ta = m.getElementById("body"); ta.value = "预览测试留言"; ta.dispatchEvent(new mw.Event("input"));
m.getElementById("send").dispatchEvent(new mw.MouseEvent("click", { bubbles: true })); await sleep(1500);
ok(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/.test(m.getElementById("newCode").textContent), "队员能发信拿到取件码");
d.querySelector('[data-tab=admin]').dispatchEvent(new w.MouseEvent("click", { bubbles: true })); await sleep(1500);
const aw=fr("f-admin"); aw.addEventListener("message", e=>console.log("dbg got", JSON.stringify(e.data))); aw.postMessage({mb:"refresh"},"*"); await sleep(1500); console.log("dbg", typeof aw.refresh, aw.eval("typeof token+\":\"+token"), a.getElementById("statAll").textContent);
ok(a.getElementById("statAll").textContent === "7", "切到管理员，看到新信（数据在三个页面间共享）");
ok(m.querySelector(".sheet.update .ver")?.textContent === "1.8.0", "队员页弹出更新提醒 1.8.0");
ok(!a.querySelector(".sheet.update") && !wl.querySelector(".sheet.update"), "管理页和回复墙不重复弹");
m.querySelector(".sheet.update .btn.primary").dispatchEvent(new mw.MouseEvent("click", { bubbles: true })); await sleep(2000);
ok(errs.some(e => /navigation/.test(e)), "点「看看改了什么」会跳去更新日志页（jsdom 不支持跳转，只看到了跳转请求）");
for (let i = errs.length - 1; i >= 0; i--) if (/Not implemented: navigation/.test(errs[i])) errs.splice(i, 1);
const cdom = await JSDOM.fromURL("http://127.0.0.1:8790/changelog.html", { runScripts: "dangerously",
  resources: new ResourceLoader({ userAgent: UA }), pretendToBeVisual: true, virtualConsole: vc });
await sleep(1500);
const cl = cdom.window.document;
ok(cl.querySelectorAll(".log-head").length >= 5 && /当前版本 1\.8\.0/.test(cl.body.textContent), "更新日志页单独打开能列出各版本");
ok(w.localStorage.getItem("anonmb.version") === "1.8.0", "看过之后记下 1.8.0，不再弹");
ok(errs.length === 0, "没有脚本错误 " + errs.join(" | "));
console.log(n, "checks");
process.exit();
