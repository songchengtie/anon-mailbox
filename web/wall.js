"use strict";

function postCard(p) {
  const card = el("article", { class: "card qa" }, postBody(p.messages),
    el("div", { class: "date", text: fmtTime(p.created_at) }));
  const box = el("div", { class: "comments" }, ...p.comments.map(c => commentView(c)));
  if (p.comments_open) {
    const note = el("div", { class: "closed-note", hidden: true, text: "收到了，管理员通过后就会显示在这里。" });
    box.append(sayBox("匿名评论，审核后显示", "500", async body => {
      await api(`/api/posts/${p.id}/comments`, { method: "POST", body: { body } });
      note.hidden = false;
    }), note);
  } else {
    box.append(el("div", { class: "closed-note", text: "评论已经关了。" }));
  }
  card.append(box);
  return card;
}

(async () => {
  const box = document.getElementById("items");
  try {
    const { items } = await api("/api/wall");
    if (!items.length) {
      box.append(el("div", { class: "card empty" }, el("b", { text: "还没有帖子" }),
        "管理员发帖，或者有人的对话同意公开、审核通过之后，会出现在这里。"));
      return;
    }
    box.append(...items.map(postCard));
  } catch (e) { box.append(el("div", { class: "card empty error", text: e.message })); }
})();
