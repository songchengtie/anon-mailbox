-- 这里就是服务器存的全部东西。没有 IP、设备、账号这类字段。
CREATE TABLE threads (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    code_hash       TEXT    NOT NULL UNIQUE,    -- HMAC(SECRET_KEY, 取件码)，不是取件码本身
    created_at      INTEGER NOT NULL,           -- unix 时间，取整到分钟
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
CREATE TABLE messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id  INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    sender     TEXT    NOT NULL CHECK (sender IN ('member', 'admin')),
    body       TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    edited     INTEGER NOT NULL DEFAULT 0       -- 管理员改过自己的回复
);
CREATE INDEX idx_messages_thread ON messages(thread_id);
CREATE TABLE posts (                            -- 回复墙上的帖子，在这张表里就是公开的
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id     INTEGER UNIQUE REFERENCES threads(id) ON DELETE CASCADE, -- 从哪条对话来的；管理员自己发的是 NULL
    items         TEXT    NOT NULL,             -- 公开的几句，JSON：[{"id", "sender", "body"}]
    comments_open INTEGER NOT NULL DEFAULT 1,
    created_at    INTEGER NOT NULL
);
CREATE TABLE comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    sender     TEXT    NOT NULL CHECK (sender IN ('member', 'admin')),
    body       TEXT    NOT NULL,
    approved   INTEGER NOT NULL DEFAULT 0,      -- 管理员通过了才公开
    edited     INTEGER NOT NULL DEFAULT 0,      -- 管理员改过（比如去掉名字），页面上会标出来
    created_at INTEGER NOT NULL                 -- 通过时改成通过的时间，免得照着时间对出是谁写的
);
CREATE INDEX idx_comments_post ON comments(post_id);
