#!/bin/sh
# 放在 VPS 上，由 GitHub Actions 通过 SSH 触发（方案 A）。
# 在 authorized_keys 里用 command= 绑死这个脚本，那把钥匙就只能做「更新到 main 上的某个提交」这一件事，
# 登不了 shell，也跑不了别的命令。GitHub 传过来的提交号在 $SSH_ORIGINAL_COMMAND 里。
set -eu
APP_DIR="${APP_DIR:-/opt/anon-mailbox}"
sha="${SSH_ORIGINAL_COMMAND:-}"

case "$sha" in
  ""|*[!0-9a-f]*) echo "只接受一个 40 位的提交号" >&2; exit 1 ;;
esac
[ "${#sha}" -eq 40 ] || { echo "只接受一个 40 位的提交号" >&2; exit 1; }

cd "$APP_DIR"
git fetch --quiet origin main
# 只部署已经在 main 上的提交，别的分支或随便编的提交号一律不认
git merge-base --is-ancestor "$sha" origin/main || { echo "这个提交不在 main 上" >&2; exit 1; }
git -c advice.detachedHead=false checkout --quiet --force "$sha"

docker compose up -d --build
sleep 3
printf '已部署 %s，当前版本：' "$(git rev-parse --short HEAD)"
curl -fsS http://127.0.0.1:8000/api/changelog | sed -n 's/.*"version":"\([^"]*\)".*/\1/p'
docker image prune -f >/dev/null 2>&1 || true
