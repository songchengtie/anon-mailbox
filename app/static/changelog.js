"use strict";
// 更新日志页：内容来自服务器上的 CHANGELOG.md，不连 GitHub
const $ = id => document.getElementById(id);

(async () => {
  const box = $("entries");
  try {
    const log = await api("/api/changelog");
    $("current").textContent = "当前版本 " + log.version;
    try { localStorage.setItem(VERSION_KEY, log.version); } catch (_) {}
    if (!log.entries.length) { box.append(el("div", { class: "card empty", text: "还没有更新记录" })); return; }
    log.entries.forEach((e, i) => {
      box.append(
        el("div", { class: "group-head log-head" },
          el("span", { class: "log-ver", text: e.version }),
          i === 0 ? el("span", { class: "pill tag", text: "当前" }) : null,
          el("span", { class: "spacer" }),
          el("span", { text: e.date })),
        el("ul", { class: "group log" }, ...e.items.map(t => el("li", { class: "cell", text: t }))));
    });
  } catch (err) {
    box.append(el("div", { class: "card empty error", text: err.message }));
  }
})();
