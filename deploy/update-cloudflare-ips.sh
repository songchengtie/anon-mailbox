#!/bin/sh
# 生成 /etc/nginx/cloudflare-allow.conf：只放行 Cloudflare 的回源 IP。
# 用法：sudo sh deploy/update-cloudflare-ips.sh   （可以放进 crontab 每周跑一次）
set -eu
out=/etc/nginx/cloudflare-allow.conf
tmp=$(mktemp)
{
  echo "# 自动生成，来源 https://www.cloudflare.com/ips/"
  for list in ips-v4 ips-v6; do
    curl -fsS "https://www.cloudflare.com/$list" | while read -r net; do
      [ -n "$net" ] && echo "allow $net;"
    done
  done
} > "$tmp"
grep -q allow "$tmp" || { echo "没拿到 Cloudflare IP 列表，保持原文件不动"; rm -f "$tmp"; exit 1; }
mv "$tmp" "$out"
chmod 644 "$out"
nginx -t && systemctl reload nginx
echo "已更新 $out"
