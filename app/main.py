"""战队匿名信箱 —— 后端。

存什么、不存什么，以本文件为准（README 里有中文说明）：
  * 存：留言正文、管理员回复、时间（精确到分钟）、是否同意公开、选填的组别和类别、回复墙上的帖子和评论、
        取件码的 HMAC 哈希（不是取件码本身）。
  * 不存：IP、User-Agent、Cookie、设备指纹、任何账号信息。
  * 默认 180 天没有新消息、也没上墙的对话会被自动删除（RETENTION_DAYS 可调，0 为不删）。
    防刷用的计数器只在内存里，用一把每小时更换的随机盐对 IP 做 HMAC，从不写盘，进程重启或过期即消失。
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import urllib.parse
import urllib.request
from contextlib import asynccontextmanager, closing
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# ---------------------------------------------------------------- 配置

DATA_DIR = Path(os.environ.get("DATA_DIR", "./data"))
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "")
# 反代传真实 IP 的请求头，例如 X-Real-IP（nginx）或 CF-Connecting-IP。
# 只用于内存里的限流计数，绝不写盘。留空则用 TCP 对端地址。
CLIENT_IP_HEADER = os.environ.get("CLIENT_IP_HEADER", "").strip()
TURNSTILE_SITEKEY = os.environ.get("TURNSTILE_SITEKEY", "").strip()
TURNSTILE_SECRET = os.environ.get("TURNSTILE_SECRET", "").strip()
MAX_LEN = int(os.environ.get("MAX_LEN", "2000"))
# 全站每小时最多新建多少条留言（不分来源），防止被换 IP 刷爆
GLOBAL_NEW_PER_HOUR = int(os.environ.get("GLOBAL_NEW_PER_HOUR", "120"))
# 全站每小时最多多少条追问（防止有人拿一个取件码刷爆磁盘）
GLOBAL_REPLY_PER_HOUR = int(os.environ.get("GLOBAL_REPLY_PER_HOUR", "600"))
# 一条对话最多多少条消息
MAX_MESSAGES_PER_THREAD = int(os.environ.get("MAX_MESSAGES_PER_THREAD", "200"))
# 多少天没有新消息的对话自动删除（已上墙的不删）；0 表示不自动删除
RETENTION_DAYS = int(os.environ.get("RETENTION_DAYS", "180"))
# 帖子评论（试用）：填 0 就全站关掉评论，已经显示的不受影响
COMMENTS_ON = os.environ.get("COMMENTS_ON", "1").strip() != "0"
# 最多攒多少条没审的评论、一条帖子最多多少条评论，防止被刷爆
MAX_PENDING_COMMENTS = int(os.environ.get("MAX_PENDING_COMMENTS", "200"))
MAX_COMMENTS_PER_POST = int(os.environ.get("MAX_COMMENTS_PER_POST", "300"))
# 请求体最大字节数（nginx 那层也有限制，这里是兜底）
MAX_BODY_BYTES = 64 * 1024

# 选填的组别和类别。改这里的列表就能改页面上的选项（页面从 /api/config 读取）。
TEAMS = ["机械", "算法", "电控", "运营", "硬件"]
CATEGORIES = ["训练安排", "管理与沟通", "技术方向", "资源与经费", "人际关系", "其他"]

STATIC_DIR = Path(__file__).parent / "static"
CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"  # 去掉了 0 O 1 I L，免得抄错
CODE_LEN = 8


def _load_secret() -> bytes:
    """取件码哈希用的密钥：优先环境变量，否则在数据目录里生成一次并保存。"""
    env = os.environ.get("SECRET_KEY", "").strip()
    if env:
        return env.encode()
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    path = DATA_DIR / "secret.key"
    if not path.exists():
        path.write_text(secrets.token_hex(32))
        path.chmod(0o600)
    return path.read_text().strip().encode()


SECRET = _load_secret()
DB_PATH = DATA_DIR / "mailbox.sqlite3"


# ---------------------------------------------------------------- 数据库

SCHEMA = """
CREATE TABLE IF NOT EXISTS threads (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    code_hash       TEXT    NOT NULL UNIQUE,   -- HMAC(SECRET, 取件码)，不是取件码本身
    created_at      INTEGER NOT NULL,          -- unix 时间，取整到分钟
    last_member_at  INTEGER NOT NULL,
    unread          INTEGER NOT NULL DEFAULT 1, -- 管理员还没看过最新留言
    allow_public    INTEGER NOT NULL DEFAULT 0, -- 提问人是否同意公开
    team            TEXT,                       -- 选填：组别（不选就是 NULL）
    category        TEXT,                       -- 选填：大致类别
    urgent          INTEGER NOT NULL DEFAULT 0, -- 提问人勾了「加急」
    nudges          INTEGER NOT NULL DEFAULT 0, -- 上次回复之后被催了几次（管理员回复后清零）
    last_nudge_at   INTEGER,                    -- 上次催的时间（取整到分钟），用来限制一天一次
    closed          INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id  INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    sender     TEXT    NOT NULL CHECK (sender IN ('member', 'admin')),
    body       TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    edited     INTEGER NOT NULL DEFAULT 0        -- 管理员改过自己的回复
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
CREATE TABLE IF NOT EXISTS posts (               -- 回复墙上的帖子，在这张表里就是公开的
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id     INTEGER UNIQUE REFERENCES threads(id) ON DELETE CASCADE, -- 从哪条对话来的；管理员自己发的是 NULL
    items         TEXT    NOT NULL,              -- 公开的几句，JSON：[{"id", "sender", "body"}]
    comments_open INTEGER NOT NULL DEFAULT 1,
    created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    sender     TEXT    NOT NULL CHECK (sender IN ('member', 'admin')),
    body       TEXT    NOT NULL,
    approved   INTEGER NOT NULL DEFAULT 0,       -- 管理员通过了才公开
    edited     INTEGER NOT NULL DEFAULT 0,       -- 管理员改过（比如去掉名字），页面上会标出来
    created_at INTEGER NOT NULL                  -- 通过时改成通过的时间，免得照着时间对出是谁写的
);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id);
"""


def db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA secure_delete = ON")  # 删掉的内容在文件里被覆盖
    return conn


def init_db() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with closing(db()) as conn:
        conn.execute("PRAGMA auto_vacuum = FULL")  # 删除后把空间还回去，不留旧页（须在建表前设置）
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)
        # 旧版数据库补上后来加的列
        cols = {r[1] for r in conn.execute("PRAGMA table_info(threads)")}
        for col, typ in (("team", "TEXT"), ("category", "TEXT"),
                         ("urgent", "INTEGER NOT NULL DEFAULT 0"),
                         ("nudges", "INTEGER NOT NULL DEFAULT 0"),
                         ("last_nudge_at", "INTEGER")):
            if col not in cols:
                conn.execute(f"ALTER TABLE threads ADD COLUMN {col} {typ}")
        for table in ("messages", "comments"):
            if "edited" not in {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN edited INTEGER NOT NULL DEFAULT 0")
        if "published" in cols:  # 以前上墙的内容放在 threads 里，搬到 posts
            items = "public_items" if "public_items" in cols else (
                "json_array(json_object('sender', 'member', 'body', public_question),"
                " json_object('sender', 'admin', 'body', public_answer))")
            conn.execute("INSERT INTO posts (thread_id, items, created_at) "
                         f"SELECT id, {items}, published_at FROM threads WHERE published = 1 AND allow_public = 1")
            for col in ("published", "published_at", "public_items", "public_question", "public_answer"):
                if col in cols:
                    conn.execute(f"ALTER TABLE threads DROP COLUMN {col}")
        conn.commit()
    purge_old()


def purge_old() -> int:
    """删掉 RETENTION_DAYS 天都没有新消息、也没上墙的对话。启动时跑一次，之后每小时一次。"""
    if RETENTION_DAYS <= 0:
        return 0
    cutoff = int(time.time()) - RETENTION_DAYS * 86400
    with closing(db()) as conn:
        cur = conn.execute(
            "DELETE FROM threads WHERE id IN ("
            " SELECT thread_id FROM messages GROUP BY thread_id HAVING MAX(created_at) < ?)"
            " AND id NOT IN (SELECT thread_id FROM posts WHERE thread_id IS NOT NULL)",
            (cutoff,),
        )
        conn.commit()
        return cur.rowcount


def now_minute() -> int:
    return int(time.time()) // 60 * 60


# ---------------------------------------------------------------- 取件码

def new_code() -> str:
    raw = "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LEN))
    return f"{raw[:4]}-{raw[4:]}"


def normalize_code(code: str) -> str | None:
    cleaned = "".join(ch for ch in code.upper() if ch.isalnum())
    if len(cleaned) != CODE_LEN or any(ch not in CODE_ALPHABET for ch in cleaned):
        return None
    return cleaned


def hash_code(normalized: str) -> str:
    return hmac.new(SECRET, normalized.encode(), hashlib.sha256).hexdigest()


# ---------------------------------------------------------------- 限流（只在内存）

class RateLimiter:
    """滑动窗口计数器。键是 HMAC(每小时更换的随机盐, IP) 的前 16 位，只存在内存里。

    盐每小时换一次，换盐时整张表清空，所以这里也留不下能长期追踪某个人的东西。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._salt = secrets.token_bytes(32)
        self._salt_born = time.monotonic()
        self._hits: dict[str, list[float]] = {}

    def _rotate_if_needed(self) -> None:
        if time.monotonic() - self._salt_born > 3600:
            self._salt = secrets.token_bytes(32)
            self._salt_born = time.monotonic()
            self._hits.clear()

    def allow(self, bucket: str, who: str, limit: int, window: float) -> bool:
        with self._lock:
            self._rotate_if_needed()
            tag = hmac.new(self._salt, who.encode(), hashlib.sha256).hexdigest()[:16]
            key = f"{bucket}:{tag}"
            now = time.monotonic()
            hits = [t for t in self._hits.get(key, []) if now - t < window]
            if len(hits) >= limit:
                self._hits[key] = hits
                return False
            hits.append(now)
            self._hits[key] = hits
            return True

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


limiter = RateLimiter()


def client_key(request: Request) -> str:
    if CLIENT_IP_HEADER:
        value = request.headers.get(CLIENT_IP_HEADER, "")
        if value:
            return value.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def limit(request: Request, bucket: str, count: int, window: float) -> None:
    if not limiter.allow(bucket, client_key(request), count, window):
        raise HTTPException(429, "操作太频繁了，过一会儿再试")


def turnstile_ok(token: str) -> bool:
    """可选的 Cloudflare Turnstile 人机验证。故意不把访客 IP 发给 Cloudflare。"""
    if not TURNSTILE_SECRET:
        return True
    if not token:
        return False
    data = urllib.parse.urlencode({"secret": TURNSTILE_SECRET, "response": token}).encode()
    try:
        with urllib.request.urlopen(
            "https://challenges.cloudflare.com/turnstile/v0/siteverify", data=data, timeout=8
        ) as resp:
            return bool(json.load(resp).get("success"))
    except Exception:
        return False


# ---------------------------------------------------------------- 应用

PURGE_EVERY = 3600


@asynccontextmanager
async def lifespan(_: FastAPI):
    async def loop():
        while True:
            await asyncio.sleep(PURGE_EVERY)
            try:
                await asyncio.to_thread(purge_old)
            except sqlite3.Error:
                pass  # 数据库正忙就等下一轮

    task = asyncio.create_task(loop())
    yield
    task.cancel()


class BodyLimit:
    """按实际收到的字节数拦。下面只看 Content-Length，分块上传没有这个头。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        got = 0

        async def counted():
            nonlocal got
            message = await receive()
            got += len(message.get("body", b""))
            if got > MAX_BODY_BYTES:
                raise HTTPException(413, "内容太大了")
            return message

        await self.app(scope, counted if scope["type"] == "http" else receive, send)


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.add_middleware(BodyLimit)
init_db()


@app.middleware("http")
async def security_headers(request: Request, call_next):
    length = request.headers.get("content-length", "")
    if length and (not length.isdigit() or int(length) > MAX_BODY_BYTES):
        return JSONResponse({"detail": "内容太大了"}, status_code=413)
    response = await call_next(request)
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; "
        "frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; "
        "style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; "
        "frame-ancestors 'none'"
    )
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Page-Version"] = page_version()
    return response


class Body(BaseModel):
    body: str = Field(min_length=1, max_length=MAX_LEN)


class PostLine(BaseModel):
    index: int = Field(ge=0)    # 帖子里的第几句，从 0 数
    body: str = Field(default="", max_length=MAX_LEN)  # 留空就是去掉这句


class Comment(BaseModel):
    body: str = Field(min_length=1, max_length=500)


class NewThread(Body):
    allow_public: bool = False
    urgent: bool = False
    team: str = ""
    category: str = ""
    turnstile_token: str = ""


class CodeOnly(BaseModel):
    code: str = Field(max_length=32)


class CodeReply(CodeOnly):
    body: str = Field(min_length=1, max_length=MAX_LEN)


class Consent(CodeOnly):
    allow_public: bool


class WallItem(BaseModel):
    id: int                     # 选中的那条消息
    body: str | None = Field(default=None, max_length=MAX_LEN)  # 改过的公开版；不填就用原话


class Publish(BaseModel):
    items: list[WallItem] = Field(min_length=1, max_length=MAX_MESSAGES_PER_THREAD)


def clean(text: str) -> str:
    text = text.replace("\r\n", "\n").strip()
    if not text:
        raise HTTPException(400, "内容不能为空")
    return text


def thread_by_code(conn: sqlite3.Connection, code: str) -> sqlite3.Row:
    normalized = normalize_code(code)
    row = None
    if normalized:
        row = conn.execute(
            "SELECT * FROM threads WHERE code_hash = ?", (hash_code(normalized),)
        ).fetchone()
    if row is None:
        raise HTTPException(404, "取件码不对，检查一下有没有抄错")
    return row


def messages_of(conn: sqlite3.Connection, thread_id: int) -> list[dict]:
    rows = conn.execute(
        "SELECT id, sender, body, created_at, edited FROM messages WHERE thread_id = ? ORDER BY id",
        (thread_id,),
    ).fetchall()
    return [{**dict(r), "edited": bool(r["edited"])} for r in rows]


def post_of(conn: sqlite3.Connection, thread_id: int) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM posts WHERE thread_id = ?", (thread_id,)).fetchone()


def get_post(conn: sqlite3.Connection, post_id: int) -> sqlite3.Row:
    row = conn.execute("SELECT * FROM posts WHERE id = ?", (post_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "这条帖子已经撤下了")
    return row


def post_messages(p: sqlite3.Row) -> list[dict]:
    return [{"sender": m["sender"], "body": m["body"]} for m in json.loads(p["items"])]


# ---- 公开接口

@app.get("/api/config")
def config():
    return {"turnstile_sitekey": TURNSTILE_SITEKEY, "max_len": MAX_LEN,
            "teams": TEAMS, "categories": CATEGORIES}


@app.post("/api/threads")
def create_thread(data: NewThread, request: Request):
    limit(request, "new", 5, 3600)
    if not limiter.allow("new-global", "*", GLOBAL_NEW_PER_HOUR, 3600):
        raise HTTPException(429, "信箱这会儿太忙了，稍后再试")
    if not turnstile_ok(data.turnstile_token):
        raise HTTPException(400, "人机验证没通过，刷新页面再试一次")
    body = clean(data.body)
    team = data.team.strip() or None
    category = data.category.strip() or None
    if team is not None and team not in TEAMS:
        raise HTTPException(400, "组别不对")
    if category is not None and category not in CATEGORIES:
        raise HTTPException(400, "类别不对")
    code = new_code()
    ts = now_minute()
    with closing(db()) as conn:
        cur = conn.execute(
            "INSERT INTO threads (code_hash, created_at, last_member_at, allow_public, urgent, team, category) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (hash_code(normalize_code(code)), ts, ts, int(data.allow_public), int(data.urgent),
             team, category),
        )
        conn.execute(
            "INSERT INTO messages (thread_id, sender, body, created_at) VALUES (?, 'member', ?, ?)",
            (cur.lastrowid, body, ts),
        )
        conn.commit()
    return {"code": code}


NUDGE_EVERY = 24 * 3600  # 同一条对话一天只能催一次


def can_nudge(t: sqlite3.Row) -> bool:
    last = t["last_nudge_at"]
    return not t["closed"] and (last is None or now_minute() - last >= NUDGE_EVERY)


def member_view(conn: sqlite3.Connection, t: sqlite3.Row) -> dict:
    return {
        # 消息编号是全站连着排的，队员不需要知道
        "messages": [{k: m[k] for k in ("sender", "body", "created_at", "edited")} for m in messages_of(conn, t["id"])],
        "allow_public": bool(t["allow_public"]),
        "closed": bool(t["closed"]),
        "published": post_of(conn, t["id"]) is not None,
        "urgent": bool(t["urgent"]),
        "can_nudge": can_nudge(t),
    }


@app.post("/api/thread/view")
def view_thread(data: CodeOnly, request: Request):
    # 用 POST 而不是把取件码放进网址，免得它出现在浏览器历史或任何日志里
    limit(request, "view", 30, 600)
    with closing(db()) as conn:
        t = thread_by_code(conn, data.code)
        return member_view(conn, t)


class Codes(BaseModel):
    codes: list[str] = Field(max_length=20)


@app.post("/api/threads/mine")
def my_threads(data: Codes, request: Request):
    """一次查这台手机上保存的所有取件码（页面打开时自动调用，不用手输）。"""
    limit(request, "view", 30, 600)
    out = []
    with closing(db()) as conn:
        for code in data.codes:
            normalized = normalize_code(code) if len(code) <= 32 else None
            t = None
            if normalized:
                t = conn.execute(
                    "SELECT * FROM threads WHERE code_hash = ?", (hash_code(normalized),)
                ).fetchone()
            if t is None:
                out.append({"code": code, "found": False})
                continue
            out.append({"code": code, "found": True, **member_view(conn, t)})
    return {"items": out}


@app.post("/api/thread/reply")
def member_reply(data: CodeReply, request: Request):
    limit(request, "reply", 10, 600)
    if not limiter.allow("reply-global", "*", GLOBAL_REPLY_PER_HOUR, 3600):
        raise HTTPException(429, "信箱这会儿太忙了，稍后再试")
    body = clean(data.body)
    ts = now_minute()
    with closing(db()) as conn:
        t = thread_by_code(conn, data.code)
        if t["closed"]:
            raise HTTPException(409, "这条对话已经被管理员结束了，有新的事可以再写一封")
        count = conn.execute(
            "SELECT COUNT(*) FROM messages WHERE thread_id = ?", (t["id"],)
        ).fetchone()[0]
        if count >= MAX_MESSAGES_PER_THREAD:
            raise HTTPException(409, "这条对话太长了，有新的事可以再写一封")
        conn.execute(
            "INSERT INTO messages (thread_id, sender, body, created_at) VALUES (?, 'member', ?, ?)",
            (t["id"], body, ts),
        )
        conn.execute("UPDATE threads SET last_member_at = ?, unread = 1 WHERE id = ?", (ts, t["id"]))
        conn.commit()
    return {"ok": True}


@app.post("/api/thread/nudge")
def member_nudge(data: CodeOnly, request: Request):
    """催一催：只是把这条对话在管理员那边顶上去，一天一次。"""
    limit(request, "nudge", 10, 600)
    with closing(db()) as conn:
        t = thread_by_code(conn, data.code)
        if t["closed"]:
            raise HTTPException(409, "这条对话已经被管理员结束了，有新的事可以再写一封")
        if not can_nudge(t):
            raise HTTPException(429, "今天已经催过了，明天再催吧")
        conn.execute(
            "UPDATE threads SET nudges = nudges + 1, last_nudge_at = ?, unread = 1 WHERE id = ?",
            (now_minute(), t["id"]),
        )
        conn.commit()
    return {"ok": True}


@app.post("/api/thread/consent")
def member_consent(data: Consent, request: Request):
    """提问人随时可以改主意；收回同意会立刻把它从回复墙上撤下来。"""
    limit(request, "view", 30, 600)
    with closing(db()) as conn:
        t = thread_by_code(conn, data.code)
        if data.allow_public:
            conn.execute("UPDATE threads SET allow_public = 1 WHERE id = ?", (t["id"],))
        else:
            conn.execute("UPDATE threads SET allow_public = 0 WHERE id = ?", (t["id"],))
            conn.execute("DELETE FROM posts WHERE thread_id = ?", (t["id"],))  # 评论跟着一起删
        conn.commit()
    return {"ok": True}


@app.get("/api/wall")
def wall():
    with closing(db()) as conn:
        posts = conn.execute("SELECT * FROM posts ORDER BY created_at DESC, id DESC").fetchall()
        comments = conn.execute(
            "SELECT post_id, sender, body, created_at, edited FROM comments WHERE approved = 1 ORDER BY created_at, id"
        ).fetchall()
    return {"items": [
        {"id": p["id"], "messages": post_messages(p), "created_at": p["created_at"],
         "comments_open": COMMENTS_ON and bool(p["comments_open"]),
         "comments": [{**{k: c[k] for k in ("sender", "body", "created_at")}, "edited": bool(c["edited"])}
                      for c in comments if c["post_id"] == p["id"]]}
        for p in posts
    ]}


@app.post("/api/posts/{post_id}/comments")
def add_comment(post_id: int, data: Comment, request: Request):
    """谁都能匿名评论，先放进待审，管理员通过了才公开。"""
    limit(request, "comment", 10, 3600)
    body = clean(data.body)
    with closing(db()) as conn:
        post = get_post(conn, post_id)
        if not COMMENTS_ON or not post["comments_open"]:
            raise HTTPException(409, "这条帖子的评论已经关了")
        pending = conn.execute("SELECT COUNT(*) FROM comments WHERE approved = 0").fetchone()[0]
        count = conn.execute("SELECT COUNT(*) FROM comments WHERE post_id = ?", (post_id,)).fetchone()[0]
        if pending >= MAX_PENDING_COMMENTS or count >= MAX_COMMENTS_PER_POST:
            raise HTTPException(429, "评论太多了，管理员还没审完，过阵子再来")
        conn.execute("INSERT INTO comments (post_id, sender, body, created_at) VALUES (?, 'member', ?, ?)",
                     (post_id, body, now_minute()))
        conn.commit()
    return {"ok": True}


# ---- 管理接口

def require_admin(request: Request) -> None:
    if len(ADMIN_TOKEN) < 16:
        raise HTTPException(503, "服务器没有设置 ADMIN_TOKEN（至少 16 位），管理后台已关闭")
    given = request.headers.get("Authorization", "").removeprefix("Bearer ").strip()
    if hmac.compare_digest(given.encode(), ADMIN_TOKEN.encode()):
        return
    limit(request, "admin-fail", 10, 600)
    if not limiter.allow("admin-fail-global", "*", 50, 600):
        raise HTTPException(429, "失败次数太多，过一会儿再试")
    raise HTTPException(401, "管理口令不对")


admin = Depends(require_admin)


def get_thread(conn: sqlite3.Connection, thread_id: int) -> sqlite3.Row:
    row = conn.execute("SELECT * FROM threads WHERE id = ?", (thread_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "没有这条对话")
    return row


@app.get("/api/admin/threads", dependencies=[admin])
def admin_list():
    with closing(db()) as conn:
        rows = conn.execute(
            """
            SELECT t.id, t.created_at, t.last_member_at, t.allow_public, t.closed,
                   EXISTS (SELECT 1 FROM posts p WHERE p.thread_id = t.id) AS published,
                   t.team, t.category, t.urgent, t.nudges,
                   t.unread,
                   (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS count,
                   (SELECT body FROM messages m WHERE m.thread_id = t.id ORDER BY id DESC LIMIT 1)
                       AS last_body
            FROM threads t
            ORDER BY t.unread DESC, (t.urgent = 1 OR t.nudges > 0) DESC,
                     t.last_member_at DESC, t.id DESC
            """
        ).fetchall()
    items = []
    for r in rows:
        d = dict(r)
        d["preview"] = (d.pop("last_body") or "")[:60]
        for k in ("allow_public", "closed", "published", "unread", "urgent"):
            d[k] = bool(d[k])
        items.append(d)
    return {"items": items}


@app.get("/api/admin/threads/{thread_id}", dependencies=[admin])
def admin_view(thread_id: int):
    with closing(db()) as conn:
        t = get_thread(conn, thread_id)
        conn.execute("UPDATE threads SET unread = 0 WHERE id = ?", (thread_id,))
        conn.commit()
        post = post_of(conn, thread_id)
        return {
            "id": t["id"],
            "team": t["team"],
            "category": t["category"],
            "urgent": bool(t["urgent"]),
            "nudges": t["nudges"],
            "messages": messages_of(conn, thread_id),
            "allow_public": bool(t["allow_public"]),
            "closed": bool(t["closed"]),
            "published": post is not None,
            "post_id": post["id"] if post else None,
            "public_items": json.loads(post["items"]) if post else [],
        }


@app.post("/api/admin/threads/{thread_id}/reply", dependencies=[admin])
def admin_reply(thread_id: int, data: Body):
    body = clean(data.body)
    with closing(db()) as conn:
        get_thread(conn, thread_id)
        conn.execute(
            "INSERT INTO messages (thread_id, sender, body, created_at) VALUES (?, 'admin', ?, ?)",
            (thread_id, body, now_minute()),
        )
        conn.execute("UPDATE threads SET nudges = 0 WHERE id = ?", (thread_id,))  # 回过了，催的次数清零
        conn.commit()
    return {"ok": True}


@app.put("/api/admin/messages/{message_id}", dependencies=[admin])
def admin_edit_reply(message_id: int, data: Body):
    """改自己发过的回复。只能改管理员的话，队员的原话谁都改不了。"""
    with closing(db()) as conn:
        cur = conn.execute("UPDATE messages SET body = ?, edited = 1 WHERE id = ? AND sender = 'admin'",
                           (clean(data.body), message_id))
        conn.commit()
    if cur.rowcount == 0:
        raise HTTPException(404, "没有这条回复")
    return {"ok": True}


@app.delete("/api/admin/messages/{message_id}", dependencies=[admin])
def admin_recall_reply(message_id: int):
    with closing(db()) as conn:
        cur = conn.execute("DELETE FROM messages WHERE id = ? AND sender = 'admin'", (message_id,))
        conn.commit()
    if cur.rowcount == 0:
        raise HTTPException(404, "没有这条回复")
    return {"ok": True}


@app.post("/api/admin/threads/{thread_id}/publish", dependencies=[admin])
def admin_publish(thread_id: int, data: Publish):
    picked = {item.id: item.body for item in data.items}
    with closing(db()) as conn:
        get_thread(conn, thread_id)
        items = [
            {"id": m["id"], "sender": m["sender"],
             "body": m["body"] if picked[m["id"]] is None else clean(picked[m["id"]])}
            for m in messages_of(conn, thread_id) if m["id"] in picked
        ]
        if len(items) != len(picked):
            raise HTTPException(400, "选中的内容不在这条对话里，刷新后再试")
        # 同意与否跟写入放在同一句里判断：提问人正好在这时取消公开，就不会发出去
        cur = conn.execute(
            "INSERT INTO posts (items, created_at, thread_id) "
            "SELECT ?, ?, id FROM threads WHERE id = ? AND allow_public = 1 "
            "ON CONFLICT (thread_id) DO UPDATE SET items = excluded.items",
            (json.dumps(items, ensure_ascii=False), now_minute(), thread_id),
        )
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(409, "提问人没有打开「可以公开」，这条只能私聊回复")
    return {"ok": True}


@app.post("/api/admin/threads/{thread_id}/unpublish", dependencies=[admin])
def admin_unpublish(thread_id: int):
    with closing(db()) as conn:
        get_thread(conn, thread_id)
        conn.execute("DELETE FROM posts WHERE thread_id = ?", (thread_id,))
        conn.commit()
    return {"ok": True}


@app.post("/api/admin/threads/{thread_id}/close", dependencies=[admin])
def admin_close(thread_id: int, closed: bool = True):
    with closing(db()) as conn:
        get_thread(conn, thread_id)
        conn.execute("UPDATE threads SET closed = ? WHERE id = ?", (int(closed), thread_id))
        conn.commit()
    return {"ok": True}


@app.delete("/api/admin/threads/{thread_id}", dependencies=[admin])
def admin_delete(thread_id: int):
    with closing(db()) as conn:
        get_thread(conn, thread_id)
        conn.execute("DELETE FROM threads WHERE id = ?", (thread_id,))
        conn.commit()
    return {"ok": True}


# ---- 帖子和评论（试用）

@app.get("/api/admin/posts", dependencies=[admin])
def admin_posts():
    with closing(db()) as conn:
        posts = conn.execute("SELECT * FROM posts ORDER BY created_at DESC, id DESC").fetchall()
        comments = conn.execute("SELECT * FROM comments ORDER BY created_at, id").fetchall()
    return {"items": [
        {"id": p["id"], "thread_id": p["thread_id"], "messages": post_messages(p),
         "created_at": p["created_at"], "comments_open": bool(p["comments_open"]),
         "comments": [{**{k: c[k] for k in ("id", "sender", "body", "created_at")},
                       "approved": bool(c["approved"]), "edited": bool(c["edited"])}
                      for c in comments if c["post_id"] == p["id"]]}
        for p in posts
    ]}


@app.post("/api/admin/posts", dependencies=[admin])
def admin_post(data: Body):
    items = [{"sender": "admin", "body": clean(data.body)}]
    with closing(db()) as conn:
        conn.execute("INSERT INTO posts (items, created_at) VALUES (?, ?)",
                     (json.dumps(items, ensure_ascii=False), now_minute()))
        conn.commit()
    return {"ok": True}


@app.put("/api/admin/posts/{post_id}", dependencies=[admin])
def admin_edit_post(post_id: int, data: PostLine):
    """改帖子里的一句，或者去掉一句。只动公开的这份，原对话不变。"""
    with closing(db()) as conn:
        items = json.loads(get_post(conn, post_id)["items"])
        if data.index >= len(items):
            raise HTTPException(404, "没有这一句，刷新看看")
        body = data.body.replace("\r\n", "\n").strip()
        if body:
            items[data.index]["body"] = body
        elif len(items) > 1:
            del items[data.index]
        else:
            raise HTTPException(400, "只剩这一句了，不想放就把整条撤下")
        conn.execute("UPDATE posts SET items = ? WHERE id = ?", (json.dumps(items, ensure_ascii=False), post_id))
        conn.commit()
    return {"ok": True}


@app.delete("/api/admin/posts/{post_id}", dependencies=[admin])
def admin_delete_post(post_id: int):
    with closing(db()) as conn:
        get_post(conn, post_id)
        conn.execute("DELETE FROM posts WHERE id = ?", (post_id,))
        conn.commit()
    return {"ok": True}


@app.post("/api/admin/posts/{post_id}/open", dependencies=[admin])
def admin_open_comments(post_id: int, comments: bool = True):
    with closing(db()) as conn:
        get_post(conn, post_id)
        conn.execute("UPDATE posts SET comments_open = ? WHERE id = ?", (int(comments), post_id))
        conn.commit()
    return {"ok": True}


@app.post("/api/admin/posts/{post_id}/comments", dependencies=[admin])
def admin_comment(post_id: int, data: Comment):
    """管理员的评论不用审，直接公开。"""
    body, ts = clean(data.body), now_minute()
    with closing(db()) as conn:
        get_post(conn, post_id)
        cur = conn.execute(
            "INSERT INTO comments (post_id, sender, body, approved, created_at) VALUES (?, 'admin', ?, 1, ?)",
            (post_id, body, ts))
        conn.commit()
    return {"id": cur.lastrowid, "sender": "admin", "body": body, "approved": True, "edited": False, "created_at": ts}


@app.post("/api/admin/comments/{comment_id}/approve", dependencies=[admin])
def admin_approve(comment_id: int):
    with closing(db()) as conn:
        cur = conn.execute("UPDATE comments SET approved = 1, created_at = ? WHERE id = ? AND approved = 0",
                           (now_minute(), comment_id))
        conn.commit()
    if cur.rowcount == 0:
        raise HTTPException(404, "这条评论已经处理过了，刷新看看")
    return {"ok": True}


@app.put("/api/admin/comments/{comment_id}", dependencies=[admin])
def admin_edit_comment(comment_id: int, data: Comment):
    with closing(db()) as conn:
        cur = conn.execute("UPDATE comments SET body = ?, edited = 1 WHERE id = ?", (clean(data.body), comment_id))
        conn.commit()
    if cur.rowcount == 0:
        raise HTTPException(404, "这条评论已经删了")
    return {"ok": True}


@app.delete("/api/admin/comments/{comment_id}", dependencies=[admin])
def admin_delete_comment(comment_id: int):
    with closing(db()) as conn:
        conn.execute("DELETE FROM comments WHERE id = ?", (comment_id,))
        conn.commit()
    return {"ok": True}


# ---- 更新日志（直接读仓库里的 CHANGELOG.md，最上面一段就是当前版本）

CHANGELOG_PATH = Path(os.environ.get("CHANGELOG_PATH", Path(__file__).parent.parent / "CHANGELOG.md"))


def parse_changelog(text: str) -> list[dict]:
    entries: list[dict] = []
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("## "):
            head = line[3:].replace("·", " ").split()
            entries.append({"version": head[0], "date": head[1] if len(head) > 1 else "", "items": []})
        elif line.startswith("- ") and entries:
            entries[-1]["items"].append(line[2:].strip())
    return entries


def load_changelog() -> dict:
    try:
        entries = parse_changelog(CHANGELOG_PATH.read_text(encoding="utf-8"))
    except OSError:
        entries = []
    return {"version": entries[0]["version"] if entries else "0.0.0", "entries": entries[:30]}


CHANGELOG = load_changelog()


@app.get("/api/changelog")
def changelog():
    return CHANGELOG


# ---- 页面

def page_version() -> str:
    return f"{max(f.stat().st_mtime_ns for f in STATIC_DIR.iterdir()):x}"


def page(name: str) -> HTMLResponse:
    """给样式和脚本的网址加上版本号，文件一改网址就变，免得浏览器拿旧样式配新页面。
    页面自己也记着版本号，开着没关的旧页面发现接口返回的版本不一样，会提示刷新。"""
    version = page_version()
    html = (STATIC_DIR / name).read_text(encoding="utf-8").replace("<html ", f'<html data-version="{version}" ', 1)
    return HTMLResponse(re.sub(r'(/static/[\w.]+)"', rf'\1?v={version}"', html),
                        headers={"Cache-Control": "no-cache"})


@app.get("/", include_in_schema=False)
def page_index():
    return page("index.html")


@app.get("/wall", include_in_schema=False)
def page_wall():
    return page("wall.html")


@app.get("/admin", include_in_schema=False)
def page_admin():
    return page("admin.html")


@app.get("/changelog", include_in_schema=False)
def page_changelog():
    return page("changelog.html")


# 1.6.0 及以前的页面没带版本号，也没说不许存，浏览器会一直拿存着的旧页面用。
# 只有旧页面才会来要不带版本号的脚本，这时给它一段刷新，就换成新页面了。10 秒内只刷一次，免得死循环。
RELOAD_JS = """try {
  var k = "anonmb.reload", t = Number(sessionStorage.getItem(k) || 0);
  if (Date.now() - t > 10000) { sessionStorage.setItem(k, Date.now()); location.reload(); }
} catch (e) {}"""


@app.get("/static/{name}.js", include_in_schema=False)
def page_script(name: str, v: str = ""):
    if not v:
        return Response(RELOAD_JS, media_type="text/javascript", headers={"Cache-Control": "no-store"})
    if not (re.fullmatch(r"\w+", name) and (STATIC_DIR / f"{name}.js").is_file()):
        raise HTTPException(404)
    return FileResponse(STATIC_DIR / f"{name}.js", media_type="text/javascript")


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
