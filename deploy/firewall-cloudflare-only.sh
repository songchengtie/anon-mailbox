#!/bin/sh
# 用 ufw 把 80/443 只开放给 Cloudflare 的回源 IP，其他人直连源站一律丢包。
# 用法：sudo SSH_PORT=22 sh deploy/firewall-cloudflare-only.sh
#   SSH_PORT 写你实际的 SSH 端口，写错会把自己锁在外面！
# 可以反复运行（会先删掉旧的 cloudflare 规则再加新的），适合放进 crontab 每周更新。
set -eu
SSH_PORT="${SSH_PORT:-22}"

nets=$(for list in ips-v4 ips-v6; do curl -fsS "https://www.cloudflare.com/$list"; echo; done | grep -E '^[0-9a-f:.]+/[0-9]+$' || true)
[ -n "$nets" ] || { echo "没拿到 Cloudflare IP 列表，防火墙保持原样"; exit 1; }

ufw allow "$SSH_PORT"/tcp comment 'ssh'
ufw default deny incoming
ufw default allow outgoing

# 删掉旧的「对所有人开放 80/443」和旧的 cloudflare 规则（倒序删，编号不会乱）
for n in $(ufw status numbered | grep -E "cloudflare|^\[ *[0-9]+\] (80|443)(/tcp)?( \(v6\))? +ALLOW IN +Anywhere" \
           | sed -E 's/^\[ *([0-9]+)\].*/\1/' | sort -rn); do
  yes | ufw delete "$n" >/dev/null
done

for net in $nets; do
  ufw allow proto tcp from "$net" to any port 80,443 comment 'cloudflare' >/dev/null
done

ufw --force enable
echo "完成：80/443 只放行 $(echo "$nets" | wc -l) 段 Cloudflare IP，SSH 端口 $SSH_PORT 保持开放。"
ufw status | head -20
