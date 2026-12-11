#!/bin/sh
# 方案 B：不给 GitHub 任何登录服务器的钥匙，由服务器自己定时去 GitHub 看有没有新提交。
# 配合 deploy/anon-mailbox-update.timer 每 5 分钟跑一次。
set -eu
APP_DIR="${APP_DIR:-/opt/anon-mailbox}"
cd "$APP_DIR"
git fetch --quiet origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] && exit 0
git -c advice.detachedHead=false checkout --quiet --force origin/main
docker compose up -d --build
docker image prune -f >/dev/null 2>&1 || true
echo "已更新到 $(git rev-parse --short HEAD)"
