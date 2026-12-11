"""完整流程测试：提交 → 取件码 → 管理员回复 → 提问人查看 → 追问 → 公开到回复墙。

运行：pip install -r requirements-dev.txt && pytest -q
"""

import importlib
import os
import re
import sqlite3
import sys
import time

import pytest
from fastapi.testclient import TestClient

TOKEN = "test-admin-token-123456"
FAKE_IP = "203.0.113.77"
FAKE_UA = "Mozilla/5.0 (Linux; Android 14) MicroMessenger/8.0.50 TestPhone"


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("ADMIN_TOKEN", TOKEN)
    monkeypatch.setenv("CLIENT_IP_HEADER", "X-Real-IP")
    monkeypatch.delenv("TURNSTILE_SECRET", raising=False)
    sys.modules.pop("app.main", None)
    main = importlib.import_module("app.main")
    client = TestClient(main.app, headers={"X-Real-IP": FAKE_IP, "User-Agent": FAKE_UA})
    return main, client, tmp_path


ADMIN = {"Authorization": f"Bearer {TOKEN}"}


def pick(c, tid, n=1):
    """选这条对话的前 n 句，拼成发布要用的 items。"""
    msgs = c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()["messages"]
    return [{"id": m["id"]} for m in msgs[:n]]


def test_full_flow(env):
    main, c, data_dir = env

    # 1. 提交，勾选可以公开
    r = c.post("/api/threads", json={"body": "训练时间能不能改到晚上？", "allow_public": True})
    assert r.status_code == 200
    code = r.json()["code"]
    assert len(code) == 9 and code[4] == "-"

    # 2. 管理员只看到编号，看不到取件码
    r = c.get("/api/admin/threads", headers=ADMIN)
    items = r.json()["items"]
    assert len(items) == 1 and items[0]["unread"] and items[0]["allow_public"]
    assert code not in r.text and code.replace("-", "") not in r.text
    tid = items[0]["id"]

    # 3. 管理员打开（变为已读）并回复
    assert c.get(f"/api/admin/threads/{tid}", headers=ADMIN).status_code == 200
    assert not c.get("/api/admin/threads", headers=ADMIN).json()["items"][0]["unread"]
    r = c.post(f"/api/admin/threads/{tid}/reply", headers=ADMIN, json={"body": "可以，下周开始 19:00"})
    assert r.status_code == 200

    # 4. 提问人用取件码查看（小写、不带横线也行），也能用「本机保存」的批量接口
    r = c.post("/api/thread/view", json={"code": code.lower().replace("-", "")})
    msgs = r.json()["messages"]
    assert [m["sender"] for m in msgs] == ["member", "admin"]
    r = c.post("/api/threads/mine", json={"codes": [code, "AAAA-AAAA"]})
    found = {x["code"]: x["found"] for x in r.json()["items"]}
    assert found == {code: True, "AAAA-AAAA": False}

    # 5. 追问 → 管理员那边重新变成未读
    assert c.post("/api/thread/reply", json={"code": code, "body": "周六也是吗？"}).status_code == 200
    assert c.get("/api/admin/threads", headers=ADMIN).json()["items"][0]["unread"]

    # 6. 发布到回复墙：选了哪几句就只放哪几句，可以改公开的那份文字，私聊原文不变
    msgs = c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()["messages"]
    ask, answer, more = msgs
    r = c.post(f"/api/admin/threads/{tid}/publish", headers=ADMIN, json={"items": [
        {"id": answer["id"], "body": "可以，下周起 19:00"}, {"id": ask["id"]}]})
    assert r.status_code == 200
    wall = c.get("/api/wall").json()["items"]
    assert [w["messages"] for w in wall] == [[
        {"sender": "member", "body": "训练时间能不能改到晚上？"},   # 按原来的先后顺序，不管勾选顺序
        {"sender": "admin", "body": "可以，下周起 19:00"}]]
    assert "周六也是吗" not in c.get("/api/wall").text            # 没选的不会出现
    d = c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()
    assert [x["id"] for x in d["public_items"]] == [ask["id"], answer["id"]]
    assert d["messages"][1]["body"] == "可以，下周开始 19:00"

    # 7. 提问人收回同意 → 立刻下墙
    assert c.post("/api/thread/consent", json={"code": code, "allow_public": False}).status_code == 200
    assert c.get("/api/wall").json()["items"] == []
    # 重新同意也不会让旧内容自己回到墙上，得管理员再发一次
    c.post("/api/thread/consent", json={"code": code, "allow_public": True})
    assert c.get("/api/wall").json()["items"] == []
    assert c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()["public_items"] == []

    # 8. 结束对话后不能再追问；删除后取件码失效
    assert c.post(f"/api/admin/threads/{tid}/close?closed=true", headers=ADMIN).status_code == 200
    assert c.post("/api/thread/reply", json={"code": code, "body": "还在吗"}).status_code == 409
    assert c.delete(f"/api/admin/threads/{tid}", headers=ADMIN).status_code == 200
    assert c.post("/api/thread/view", json={"code": code}).status_code == 404


def test_private_thread_cannot_be_published(env):
    _, c, _ = env
    c.post("/api/threads", json={"body": "某某训练老迟到", "allow_public": False})
    tid = c.get("/api/admin/threads", headers=ADMIN).json()["items"][0]["id"]
    r = c.post(f"/api/admin/threads/{tid}/publish", headers=ADMIN, json={"items": pick(c, tid)})
    assert r.status_code == 409
    assert c.get("/api/wall").json()["items"] == []


def test_publish_only_accepts_lines_of_this_thread(env):
    _, c, _ = env
    for body in ("甲", "乙"):
        c.post("/api/threads", json={"body": body, "allow_public": True})
    t1, t2 = [t["id"] for t in c.get("/api/admin/threads", headers=ADMIN).json()["items"]]
    post = lambda items: c.post(f"/api/admin/threads/{t1}/publish", headers=ADMIN, json={"items": items}).status_code
    assert post([]) == 422                                  # 一句都没选
    assert post(pick(c, t2)) == 400                         # 别的对话里的
    assert post([{**pick(c, t1)[0], "body": "  "}]) == 400  # 改成空的
    assert c.get("/api/wall").json()["items"] == []
    assert post(pick(c, t1)) == 200


def test_consent_withdrawn_during_publish(env, monkeypatch):
    """管理员点发布的同时提问人取消公开：不能发出去，库里也不能留下。"""
    main, c, _ = env
    code = c.post("/api/threads", json={"body": "先同意", "allow_public": True}).json()["code"]
    tid = c.get("/api/admin/threads", headers=ADMIN).json()["items"][0]["id"]
    items = pick(c, tid)
    real = main.messages_of

    def withdraw_first(conn, thread_id):
        monkeypatch.setattr(main, "messages_of", real)
        c.post("/api/thread/consent", json={"code": code, "allow_public": False})
        return real(conn, thread_id)

    monkeypatch.setattr(main, "messages_of", withdraw_first)
    assert c.post(f"/api/admin/threads/{tid}/publish", headers=ADMIN, json={"items": items}).status_code == 409
    c.post("/api/thread/consent", json={"code": code, "allow_public": True})
    assert c.get("/api/wall").json()["items"] == []


def test_nothing_identifying_on_disk(env):
    main, c, data_dir = env
    r = c.post("/api/threads", json={"body": "测试内容", "allow_public": False})
    code = r.json()["code"]
    c.post("/api/thread/reply", json={"code": code, "body": "追问"})
    # 把数据目录里的所有字节都翻一遍：不能有 IP、UA、取件码明文
    blob = b"".join(p.read_bytes() for p in data_dir.iterdir() if p.is_file())
    for needle in (FAKE_IP, "MicroMessenger", "TestPhone", code, code.replace("-", "")):
        assert needle.encode() not in blob, needle
    # 表结构里也没有这类字段
    conn = sqlite3.connect(data_dir / "mailbox.sqlite3")
    cols = {row[1] for t in ("threads", "messages")
            for row in conn.execute(f"PRAGMA table_info({t})")}
    assert not cols & {"ip", "user_agent", "ua", "fingerprint", "code"}


def test_admin_auth_and_rate_limits(env):
    main, c, _ = env
    assert c.get("/api/admin/threads").status_code == 401
    assert c.get("/api/admin/threads", headers={"Authorization": "Bearer nope"}).status_code == 401
    # 同一来源 1 小时最多新建 5 条
    for i in range(5):
        assert c.post("/api/threads", json={"body": f"第{i}条"}).status_code == 200
    assert c.post("/api/threads", json={"body": "第6条"}).status_code == 429
    # 换个来源不受影响
    other = TestClient(main.app, headers={"X-Real-IP": "198.51.100.9"})
    assert other.post("/api/threads", json={"body": "别人"}).status_code == 200
    # 错误口令次数过多会被限流
    codes = [c.get("/api/admin/threads", headers={"Authorization": "Bearer x"}).status_code
             for _ in range(12)]
    assert codes[-1] == 429


def test_input_validation(env):
    _, c, _ = env
    assert c.post("/api/threads", json={"body": "   "}).status_code == 400
    assert c.post("/api/threads", json={"body": "x" * 2001}).status_code == 422
    assert c.post("/api/thread/view", json={"code": "not-a-code"}).status_code == 404


def test_pages_and_headers(env):
    _, c, _ = env
    for path in ("/", "/wall", "/admin", "/static/index.js", "/static/admin.js"):
        r = c.get(path)
        assert r.status_code == 200, path
        assert "frame-ancestors 'none'" in r.headers["content-security-policy"]
        assert "set-cookie" not in r.headers
    assert c.get("/docs").status_code == 404
    # 样式和脚本带版本号、页面每次都问服务器，不会拿旧样式配新页面
    for path in ("/", "/wall", "/admin", "/changelog"):
        r = c.get(path)
        assert r.headers["cache-control"] == "no-cache"
        assert "style.css?v=" in r.text and '.css"' not in r.text and '.js"' not in r.text
        for js in re.findall(r'src="(/static/\w+\.js\?v=\w+)"', r.text):
            assert len(c.get(js).text) > 400, js  # 真的脚本，不是下面那段刷新
        # 页面和接口报的版本一样；不一样时开着的旧页面会提示刷新
        assert f'<html data-version="{c.get("/api/config").headers["x-page-version"]}"' in r.text


def test_old_cached_page_reloads_itself(env):
    """1.6.0 以前的页面要的脚本不带版本号，给它一段刷新。"""
    _, c, _ = env
    r = c.get("/static/index.js")
    assert "location.reload" in r.text and len(r.text) < 400 and r.headers["cache-control"] == "no-store"
    assert c.get("/static/nope.js?v=1").status_code == 404
    assert c.get("/static/..%2fmain.js?v=1").status_code == 404


def test_oversized_body_rejected(env):
    _, c, _ = env
    r = c.post("/api/threads", content=b'{"body":"' + b"x" * 70000 + b'"}',
               headers={"Content-Type": "application/json"})
    assert r.status_code == 413
    # 分块上传没有 Content-Length，也要拦
    r = c.post("/api/threads", content=(b"x" * 8192 for _ in range(10)),
               headers={"Content-Type": "application/json"})
    assert r.status_code == 413


def test_thread_message_cap(env, monkeypatch):
    main, c, _ = env
    monkeypatch.setattr(main, "MAX_MESSAGES_PER_THREAD", 3)
    code = c.post("/api/threads", json={"body": "一"}).json()["code"]
    assert c.post("/api/thread/reply", json={"code": code, "body": "二"}).status_code == 200
    assert c.post("/api/thread/reply", json={"code": code, "body": "三"}).status_code == 200
    assert c.post("/api/thread/reply", json={"code": code, "body": "四"}).status_code == 409


def test_old_threads_auto_deleted(env, monkeypatch):
    main, c, _ = env
    old = c.post("/api/threads", json={"body": "很久以前的"}).json()["code"]
    pub = c.post("/api/threads", json={"body": "很久以前、已上墙", "allow_public": True}).json()["code"]
    new = c.post("/api/threads", json={"body": "最近的"}).json()["code"]
    pub_id = [t["id"] for t in c.get("/api/admin/threads", headers=ADMIN).json()["items"]
              if t["allow_public"]][0]
    c.post(f"/api/admin/threads/{pub_id}/publish", headers=ADMIN, json={"items": pick(c, pub_id)})
    # 把前两条的消息时间改到 200 天前
    conn = main.db()
    conn.execute("UPDATE messages SET created_at = created_at - 200*86400 WHERE body LIKE '很久以前%'")
    conn.commit(); conn.close()
    # 没人投信也会自己清理
    monkeypatch.setattr(main, "PURGE_EVERY", 0.05)
    with TestClient(main.app):
        time.sleep(0.5)
    assert main.purge_old() == 0
    assert c.post("/api/thread/view", json={"code": old}).status_code == 404
    assert c.post("/api/thread/view", json={"code": pub}).status_code == 200   # 上墙的保留
    assert c.post("/api/thread/view", json={"code": new}).status_code == 200


def test_optional_team_and_category(env):
    _, c, _ = env
    cfg = c.get("/api/config").json()
    assert "机械" in cfg["teams"] and "其他" in cfg["categories"]
    assert c.post("/api/threads", json={"body": "不填"}).status_code == 200
    assert c.post("/api/threads", json={"body": "填了", "team": "电控", "category": "训练安排"}).status_code == 200
    assert c.post("/api/threads", json={"body": "乱填", "team": "黑客组"}).status_code == 400
    items = {t["preview"]: t for t in c.get("/api/admin/threads", headers=ADMIN).json()["items"]}
    assert items["不填"]["team"] is None and items["不填"]["category"] is None
    assert items["填了"]["team"] == "电控" and items["填了"]["category"] == "训练安排"
    # 组别和类别不会出现在回复墙上
    tid = items["填了"]["id"]
    assert "team" not in c.get("/api/wall").text
    assert c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()["team"] == "电控"


def test_urgent_and_nudge(env, monkeypatch):
    main, c, data_dir = env
    calm = c.post("/api/threads", json={"body": "不急的"}).json()["code"]
    hot = c.post("/api/threads", json={"body": "很急的", "urgent": True}).json()["code"]
    items = c.get("/api/admin/threads", headers=ADMIN).json()["items"]
    by = {t["preview"]: t for t in items}
    assert by["很急的"]["urgent"] is True and by["不急的"]["urgent"] is False
    # 两条都未读时，加急的排前面
    assert items[0]["preview"] == "很急的"
    # 看过之后两条都变已读
    for t in items:
        c.get(f"/api/admin/threads/{t['id']}", headers=ADMIN)
    # 队员看到自己能催
    assert c.post("/api/thread/view", json={"code": calm}).json()["can_nudge"] is True
    # 催一催：重新变成未读、被催 1 次、排到最前
    assert c.post("/api/thread/nudge", json={"code": calm}).status_code == 200
    items = c.get("/api/admin/threads", headers=ADMIN).json()["items"]
    assert items[0]["preview"] == "不急的" and items[0]["unread"] is True and items[0]["nudges"] == 1
    # 一天只能催一次
    r = c.post("/api/thread/nudge", json={"code": calm})
    assert r.status_code == 429 and "明天" in r.json()["detail"]
    assert c.post("/api/thread/view", json={"code": calm}).json()["can_nudge"] is False
    # 管理员回复后，被催次数清零
    tid = items[0]["id"]
    c.post(f"/api/admin/threads/{tid}/reply", headers=ADMIN, json={"body": "收到"})
    assert c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()["nudges"] == 0
    # 过了一天又能催
    real = main.now_minute
    monkeypatch.setattr(main, "now_minute", lambda: real() + 86400)
    assert c.post("/api/thread/nudge", json={"code": calm}).status_code == 200
    # 结束的对话不能催，错的取件码 404
    c.post(f"/api/admin/threads/{tid}/close?closed=true", headers=ADMIN)
    assert c.post("/api/thread/nudge", json={"code": calm}).status_code == 409
    assert c.post("/api/thread/nudge", json={"code": "AAAA-AAAA"}).status_code == 404
    # 催一催不在磁盘上留下任何能认出人的东西
    raw = b"".join(p.read_bytes() for p in data_dir.iterdir() if p.is_file())
    assert FAKE_IP.encode() not in raw and b"MicroMessenger" not in raw


def test_old_database_gets_new_columns(env, monkeypatch):
    main, c, _ = env
    # 模拟没有 urgent/nudges 列的旧库
    conn = sqlite3.connect(main.DB_PATH)
    conn.executescript("""
        DROP TABLE messages; DROP TABLE threads;
        CREATE TABLE threads (id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL, last_member_at INTEGER NOT NULL, unread INTEGER NOT NULL DEFAULT 1,
          allow_public INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0,
          published INTEGER NOT NULL DEFAULT 0, public_question TEXT, public_answer TEXT, published_at INTEGER);
        INSERT INTO threads (code_hash, created_at, last_member_at, unread, allow_public, published, public_question, public_answer, published_at)
          VALUES ('x', 0, 0, 0, 1, 1, '旧问', '旧答', 60);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL
          REFERENCES threads(id) ON DELETE CASCADE, sender TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
    """)
    conn.close()
    monkeypatch.setattr(main, "RETENTION_DAYS", 0)
    main.init_db()
    # 旧版墙上的一问一答还在
    old, = c.get("/api/wall").json()["items"]
    assert old["created_at"] == 60 and old["messages"] == [
        {"sender": "member", "body": "旧问"}, {"sender": "admin", "body": "旧答"}]
    cols = {r[1] for r in sqlite3.connect(main.DB_PATH).execute("PRAGMA table_info(threads)")}
    assert not cols & {"published", "public_question", "public_answer"}
    main.init_db()  # 再启动一次也没事
    assert len(c.get("/api/wall").json()["items"]) == 1
    code = c.post("/api/threads", json={"body": "迁移后", "urgent": True}).json()["code"]
    assert c.post("/api/thread/nudge", json={"code": code}).status_code == 200
    item = c.get("/api/admin/threads", headers=ADMIN).json()["items"][0]
    assert item["urgent"] is True and item["nudges"] == 1


def test_codes_never_leave_the_holder(env):
    """取件码就是钥匙：只有写信的人自己能看到。墙、管理员接口、数据库里都不能有。"""
    main, c, data_dir = env
    codes = [c.post("/api/threads", json={"body": f"第{i}封", "allow_public": True}).json()["code"]
             for i in range(3)]
    variants = set()
    for code in codes:
        variants |= {code, code.replace("-", ""), main.normalize_code(code), main.hash_code(main.normalize_code(code))}
    items = c.get("/api/admin/threads", headers=ADMIN).json()["items"]
    tid = items[0]["id"]
    c.post(f"/api/admin/threads/{tid}/publish", headers=ADMIN, json={"items": pick(c, tid)})
    responses = [c.get("/api/admin/threads", headers=ADMIN).text,
                 c.get("/api/wall").text, c.get("/wall").text, c.get("/admin").text, c.get("/").text]
    responses += [c.get(f"/api/admin/threads/{t['id']}", headers=ADMIN).text for t in items]
    for text in responses:
        for v in variants:
            assert v not in text
    # 接口返回里连 code / code_hash 这样的字段都没有（页面 HTML 里有输入框的名字，不算）
    for text in [responses[0], responses[1]] + responses[5:]:
        assert "code" not in text.lower()
    # 墙上每条只有说的话和上墙时间，没有任何能对上人的字段
    wall = c.get("/api/wall").json()["items"]
    assert wall and all(set(w) == {"id", "messages", "created_at", "comments_open", "comments"} for w in wall)
    assert all(set(m) == {"sender", "body"} for w in wall for m in w["messages"])
    # 数据库里只有 HMAC，没有取件码本身
    blob = b"".join(p.read_bytes() for p in data_dir.iterdir() if p.is_file())
    for code in codes:
        assert code.encode() not in blob and main.normalize_code(code).encode() not in blob


def test_posts_and_comments(env, monkeypatch):
    main, c, data_dir = env
    wall = lambda: c.get("/api/wall").json()["items"]
    board = lambda: c.get("/api/admin/posts", headers=ADMIN).json()["items"]
    say = lambda pid, body: c.post(f"/api/posts/{pid}/comments", json={"body": body}).status_code

    # 管理员发帖
    assert c.post("/api/admin/posts", headers=ADMIN, json={"body": "周日训练改时间，大家怎么看"}).status_code == 200
    post, = wall()
    pid = post["id"]
    assert post["messages"] == [{"sender": "admin", "body": "周日训练改时间，大家怎么看"}] and post["comments_open"]

    # 评论先审后发：没过审的，墙上一个字都看不到
    assert say(pid, "早上起不来") == 200 and say(pid, "某某就是懒") == 200
    assert wall()[0]["comments"] == [] and "早上起不来" not in c.get("/api/wall").text
    good, bad = board()[0]["comments"]
    assert not good["approved"] and not bad["approved"]
    # 通过一条、删一条。公开的时间是通过的时间，不是写的时间
    real = main.now_minute
    monkeypatch.setattr(main, "now_minute", lambda: real() + 7200)
    assert c.post(f"/api/admin/comments/{good['id']}/approve", headers=ADMIN).status_code == 200
    assert c.delete(f"/api/admin/comments/{bad['id']}", headers=ADMIN).status_code == 200
    shown, = wall()[0]["comments"]
    assert shown["body"] == "早上起不来" and shown["sender"] == "member"
    assert shown["created_at"] >= good["created_at"] + 7200
    assert set(shown) == {"sender", "body", "created_at", "edited"}
    assert c.post(f"/api/admin/comments/{good['id']}/approve", headers=ADMIN).status_code == 404  # 不能重复通过
    # 管理员评论直接公开
    assert c.post(f"/api/admin/posts/{pid}/comments", headers=ADMIN, json={"body": "那改下午"}).status_code == 200
    assert [x["sender"] for x in wall()[0]["comments"]] == ["member", "admin"]

    # 关掉评论
    assert c.post(f"/api/admin/posts/{pid}/open?comments=false", headers=ADMIN).status_code == 200
    assert say(pid, "还能说吗") == 409 and wall()[0]["comments_open"] is False
    c.post(f"/api/admin/posts/{pid}/open?comments=true", headers=ADMIN)
    # 待审太多就先不收；全站开关
    monkeypatch.setattr(main, "MAX_PENDING_COMMENTS", 1)
    assert say(pid, "一") == 200 and say(pid, "二") == 429
    monkeypatch.setattr(main, "COMMENTS_ON", False)
    assert say(pid, "三") == 409 and wall()[0]["comments_open"] is False
    assert len(wall()[0]["comments"]) == 2
    # 没有的帖子、太长、没口令
    assert c.post("/api/posts/999/comments", json={"body": "x"}, headers={"X-Real-IP": "1.1.1.1"}).status_code == 404
    assert c.post(f"/api/posts/{pid}/comments", json={"body": "x" * 501}).status_code == 422
    for method, path in (("get", "posts"), ("post", "posts"), ("delete", f"posts/{pid}"), ("post", f"posts/{pid}/open"),
                         ("post", f"posts/{pid}/comments"), ("post", "comments/1/approve"), ("delete", "comments/1"),
                         ("put", f"posts/{pid}"), ("put", "comments/1"), ("put", "messages/1"), ("delete", "messages/1")):
        assert getattr(c, method)(f"/api/admin/{path}").status_code in (401, 429), path
    # 磁盘上没有 IP、UA
    blob = b"".join(p.read_bytes() for p in data_dir.iterdir() if p.is_file())
    assert FAKE_IP.encode() not in blob and b"MicroMessenger" not in blob
    # 删帖，评论一起没
    assert c.delete(f"/api/admin/posts/{pid}", headers=ADMIN).status_code == 200
    assert wall() == [] and main.db().execute("SELECT COUNT(*) FROM comments").fetchone()[0] == 0


def test_admin_can_edit_what_is_out(env):
    main, c, data_dir = env
    put = lambda path, **body: c.put(f"/api/admin/{path}", headers=ADMIN, json=body).status_code
    code = c.post("/api/threads", json={"body": "张三老迟到", "allow_public": True}).json()["code"]
    tid = c.get("/api/admin/threads", headers=ADMIN).json()["items"][0]["id"]
    c.post(f"/api/admin/threads/{tid}/reply", headers=ADMIN, json={"body": "周一处里"})
    ask, reply = c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()["messages"]
    view = lambda: c.post("/api/thread/view", json={"code": code}).json()["messages"]

    # 自己的回复能改，提问人看得到「改过」；队员的原话改不了也删不了
    assert put(f"messages/{reply['id']}", body="周一处理") == 200
    assert view()[1]["body"] == "周一处理" and view()[1]["edited"] is True and view()[0]["edited"] is False
    assert put(f"messages/{ask['id']}", body="乱改") == 404
    assert c.delete(f"/api/admin/messages/{ask['id']}", headers=ADMIN).status_code == 404
    assert view()[0]["body"] == "张三老迟到"

    # 墙上的直接改、直接去掉一句，原对话不变
    c.post(f"/api/admin/threads/{tid}/publish", headers=ADMIN, json={"items": pick(c, tid, 2)})
    wall = lambda: c.get("/api/wall").json()["items"][0]
    pid = c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()["post_id"]
    assert pid == wall()["id"]
    assert put(f"posts/{pid}", index=0, body="有人老迟到") == 200
    assert [m["body"] for m in wall()["messages"]] == ["有人老迟到", "周一处理"] and "张三" not in c.get("/api/wall").text
    assert put(f"posts/{pid}", index=1) == 200
    assert [m["body"] for m in wall()["messages"]] == ["有人老迟到"]
    assert put(f"posts/{pid}", index=0) == 400      # 最后一句不能去掉，要撤就整条撤
    assert put(f"posts/{pid}", index=5, body="x") == 404
    assert view()[0]["body"] == "张三老迟到"
    # 再选的时候，改过的字还在
    assert c.get(f"/api/admin/threads/{tid}", headers=ADMIN).json()["public_items"][0] == {
        "id": ask["id"], "sender": "member", "body": "有人老迟到"}

    # 评论改完再通过，墙上标出改过；改不等于通过
    c.post(f"/api/posts/{pid}/comments", json={"body": "就是张三"})
    cid = c.get("/api/admin/posts", headers=ADMIN).json()["items"][0]["comments"][0]["id"]
    assert put(f"comments/{cid}", body="我也见过") == 200 and wall()["comments"] == []
    assert put(f"comments/{cid}", body="  ") == 400 and put(f"comments/{cid}", body="x" * 501) == 422
    c.post(f"/api/admin/comments/{cid}/approve", headers=ADMIN)
    assert wall()["comments"][0]["body"] == "我也见过" and wall()["comments"][0]["edited"] is True
    assert put("comments/999", body="x") == 404

    # 撤回回复
    assert c.delete(f"/api/admin/messages/{reply['id']}", headers=ADMIN).status_code == 200
    assert [m["sender"] for m in view()] == ["member"]


def test_wall_thread_comments_follow_the_thread(env):
    """对话上墙后也能评论；改内容时评论保留，提问人取消公开时评论一起撤。"""
    main, c, _ = env
    code = c.post("/api/threads", json={"body": "原话", "allow_public": True}).json()["code"]
    tid = c.get("/api/admin/threads", headers=ADMIN).json()["items"][0]["id"]
    publish = lambda body: c.post(f"/api/admin/threads/{tid}/publish", headers=ADMIN,
                                  json={"items": [{**pick(c, tid)[0], "body": body}]}).status_code
    assert publish("第一版") == 200
    post, = c.get("/api/wall").json()["items"]
    c.post(f"/api/posts/{post['id']}/comments", json={"body": "同意"})
    cid = c.get("/api/admin/posts", headers=ADMIN).json()["items"][0]["comments"][0]["id"]
    c.post(f"/api/admin/comments/{cid}/approve", headers=ADMIN)
    assert publish("第二版") == 200
    again, = c.get("/api/wall").json()["items"]
    assert again["id"] == post["id"] and again["messages"][0]["body"] == "第二版" and len(again["comments"]) == 1
    c.post("/api/thread/consent", json={"code": code, "allow_public": False})
    assert c.get("/api/wall").json()["items"] == []
    assert main.db().execute("SELECT COUNT(*) FROM comments").fetchone()[0] == 0


def test_changelog(env):
    main, c, _ = env
    log = c.get("/api/changelog").json()
    entries = log["entries"]
    assert entries and log["version"] == entries[0]["version"]
    # 版本号从新到旧排，每段都有内容、有日期
    def key(v): return tuple(int(x) for x in v.split("."))
    versions = [key(e["version"]) for e in entries]
    assert versions == sorted(versions, reverse=True) and len(set(versions)) == len(versions)
    assert all(e["items"] and e["date"] for e in entries)
    page = c.get("/changelog")
    assert page.status_code == 200 and "更新日志" in page.text
    for path in ("/", "/wall", "/admin"):
        assert 'href="/changelog"' in c.get(path).text
    # 解析器：认「## 版本 · 日期」和「- 」开头的行，别的忽略
    parsed = main.parse_changelog("# 标题\n说明\n## 2.0.0 · 2027-01-01\n- 甲\n- 乙\n\n## 1.0.0\n- 丙\n")
    assert parsed == [{"version": "2.0.0", "date": "2027-01-01", "items": ["甲", "乙"]},
                      {"version": "1.0.0", "date": "", "items": ["丙"]}]
