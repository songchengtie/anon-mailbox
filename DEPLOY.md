# 部署到 VPS（Cloudflare + nginx + Docker）

第一次部署建议看 [教程.md](教程.md)，用 Cloudflare Tunnel，步骤少很多。

这一份要占用服务器的 80、443 端口，第 4 节的防火墙脚本会把其他端口的入站全部挡掉。**服务器上已经跑着节点、面板或别的网站的，不要照这一份做**，会把它们弄断。

下面把 `mailbox.example.com` 换成你的域名。

## 0. 先想好 VPS 放哪

- **大陆 VPS**：网站要先做 ICP 备案，没备案的域名 80/443 会被拦。
- **香港 / 海外 VPS**：不用备案。但 Cloudflare 免费版在大陆没有节点，流量会绕到海外，部分同学打开可能慢一些。
- **微信里打开**：没备案的域名在微信里有时会提示「非微信官方网页」或者打不开。正式发群之前，先自己在微信里点一下链接试试，安卓和苹果各试一台。

## 1. 域名接入 Cloudflare

1. DNS 里加一条 A 记录：`mailbox` → 你的 VPS IP，**代理状态打开（橙色云朵）**。这样别人只能看到 Cloudflare 的 IP，看不到你的源站。
2. SSL/TLS → 概述：模式选 **完全（严格）/ Full (strict)**。
3. SSL/TLS → 源服务器 → 创建证书（Origin Certificate），默认选项即可。把证书和私钥存到服务器：
   ```bash
   sudo mkdir -p /etc/ssl/cloudflare
   sudo nano /etc/ssl/cloudflare/mailbox.pem   # 粘贴证书
   sudo nano /etc/ssl/cloudflare/mailbox.key   # 粘贴私钥
   sudo chmod 600 /etc/ssl/cloudflare/mailbox.key
   ```
4. SSL/TLS → 边缘证书：打开「始终使用 HTTPS」。

## 2. 跑起程序

服务器上需要 Docker（带 compose 插件）和 nginx。

```bash
git clone <你的仓库地址> anon-mailbox && cd anon-mailbox
cp .env.example .env
openssl rand -hex 24          # 把输出填进 .env 的 ADMIN_TOKEN
nano .env
mkdir -p data && sudo chown 10001:10001 data   # 容器里的用户要能写这个目录
docker compose up -d --build
curl -s 127.0.0.1:8000/api/config   # 能返回 {"turnstile_sitekey":...} 就是好了
```

## 3. 配 nginx

```bash
sudo cp deploy/nginx.conf /etc/nginx/conf.d/mailbox.conf
sudo sed -i 's/mailbox.example.com/你的域名/g' /etc/nginx/conf.d/mailbox.conf
sudo sh deploy/update-cloudflare-ips.sh   # 生成「只放行 Cloudflare」的列表，并检查、重载 nginx
```

这份配置不留访问日志、丢掉错误日志（nginx 的错误日志会带 IP），只接受从 Cloudflare 转过来的请求，并给每个接口单独限流（见下面第 4 节）。

## 4. 防攻击：一共五层

不注册账号也能防，挡攻击靠的是下面这几层，跟有没有登录没关系。每一层都不把 IP 写到磁盘上。

**第 1 层：Cloudflare 代理，藏住源站 IP**
第 1 步的橙色云朵打开后，别人只能看到 Cloudflare 的 IP。大流量攻击在 Cloudflare 那层就被吸收了，打不到你的 VPS。注意别在别处泄露源站 IP：这台 VPS 上别再跑其他直接对外的网站，也别用这个 IP 发邮件。

**第 2 层：防火墙只放行 Cloudflare**
就算有人知道了源站 IP，也连不上 80/443：

```bash
sudo SSH_PORT=22 sh deploy/firewall-cloudflare-only.sh   # SSH_PORT 写你实际的 SSH 端口，写错会把自己锁在外面
```

脚本会打开 ufw，SSH 端口照常开放，80/443 只允许 Cloudflare 的 IP 段连接，可以反复运行。云服务商控制台里如果还有「安全组」，也把 80/443 设成同样的范围，或者至少别额外放开 8000 端口。

Cloudflare 的 IP 段偶尔会变，建议每周自动更新防火墙和 nginx 两份列表（把路径换成你放代码的位置）：

```bash
sudo tee /etc/cron.d/cf-ips <<'CRON'
0 4 * * 1 root SSH_PORT=22 sh /path/to/anon-mailbox/deploy/firewall-cloudflare-only.sh >/dev/null 2>&1
5 4 * * 1 root sh /path/to/anon-mailbox/deploy/update-cloudflare-ips.sh >/dev/null 2>&1
CRON
```

Docker 发布的端口会绕过 ufw，所以 docker-compose.yml 里程序只绑在 `127.0.0.1:8000`，外面连不到，这点别改。

**第 3 层：nginx 分接口限流**（计数在 nginx 内存里，不写盘）

| 接口 | 每个来源的上限 |
|---|---|
| 写信、追问、评论 | 每分钟 6 次（允许连发 3～5 次） |
| 查看对话、管理接口 | 每分钟 30 次 |
| 页面和其他 | 每秒 5 次 |
| 同时连接数 | 10 个 |

另外请求体最大 16KB，慢吞吞发数据的连接 10 秒就断开。超限返回 429，超大返回 413。

**第 4 层：程序自己兜底**（计数只在内存，每小时换盐清空）
每个来源每小时最多新建 5 条、每 10 分钟最多追问 10 次、每小时最多评论 10 次；全站每小时最多新建 120 条、追问 600 条；一条对话最多 200 条消息；一条留言最多 2000 字，一条评论最多 500 字。没审的评论攒到 200 条就先不收了，要临时关掉评论就在 `.env` 里写 `COMMENTS_ON=0`。就算有人换很多 IP 来刷，最多也只能塞进这么多，磁盘不会被刷满。数值都能在 `.env` 里调。

**第 5 层：Cloudflare 后台的开关**
- **限速规则**（免费版有 1 条）：安全性 → WAF → 速率限制规则。比如「URI 路径以 `/api/` 开头，同一 IP 10 秒超过 20 次就封 10 秒」。
- **人机验证 Turnstile**（平时可以不开，有人刷屏再开）：Cloudflare 后台 → Turnstile → 添加站点，把 Site Key 和 Secret Key 填进 `.env` 的 `TURNSTILE_SITEKEY` / `TURNSTILE_SECRET`，然后 `docker compose up -d`。清空这两项再 `up -d` 就关掉。
- **紧急开关「I'm Under Attack」**：真被打的时候，安全性 → 设置 → 安全级别选「I'm Under Attack」。所有访客先过几秒钟的检查，攻击流量基本进不来。打完记得关掉，平时开着会让队员打开变慢。

## 5. 上线后自查

```bash
curl -sI https://你的域名 | head -5         # 200，且有 content-security-policy 头
docker compose logs --tail 20               # 只有启动信息，没有一行访问记录
sudo ls -la /var/log/nginx/                 # 不会有这个站点的访问日志
# 在另一台电脑上（不是这台 VPS）直连源站，应该连不上，说明防火墙生效：
curl -m 5 -k https://你的VPS的IP/
```

然后自己用手机在微信里写一封、在 `/admin` 回复、再回手机看回复，走一遍。

## 6. 备份和更新

数据库和密钥都在 `data/` 里，两个文件要一起备份（丢了 `secret.key`，所有取件码都会失效）：

```bash
docker compose stop && tar czf mailbox-$(date +%F).tgz data && docker compose start
```

更新代码：绑了 GitHub 之后（见第 7 节）推到 main 就自动更新，不用手动做。没绑的话：

```bash
git pull && docker compose up -d --build
git rev-parse --short HEAD    # 可以把这个版本号公布给队员，方便他们对照 GitHub 上的代码
```

每次更新记得在 `CHANGELOG.md` 最上面加一段（`## 版本号 · 日期`，下面每条改动一行）。队员下次打开网页会弹出「有新版本」，
点进去就是「更新日志」页面。弹不弹只看队员浏览器里记的上次版本号，服务器不知道谁看过。

## 7. 绑定 GitHub：推上去自动测试、自动部署

做法是：代码放在你自己的 GitHub 仓库（建议私有），每次推到 `main`，GitHub Actions 先跑测试，测试过了再让服务器更新。
`.github/workflows/deploy.yml` 已经写好。下面两种方案选一个，**A 更新快，B 更省心（GitHub 手里没有任何能进服务器的东西）**。

### 7.1 先把代码放上 GitHub（两种方案都要）

1. 在 GitHub 上建一个**私有**仓库，把这个文件夹推上去（`.env` 和 `data/` 已在 `.gitignore` 里，不会被推上去，推之前 `git status` 看一眼）。
2. 服务器上建一个专门的用户，代码放在 `/opt/anon-mailbox`：

```bash
sudo adduser --disabled-password --gecos "" deploy
sudo usermod -aG docker deploy          # 注意：docker 组等同 root，这个用户只用来部署，别拿它干别的
sudo mkdir -p /opt/anon-mailbox && sudo chown deploy: /opt/anon-mailbox
```

3. 让服务器能读这个私有仓库：在服务器上用 deploy 用户生成一把钥匙，把**公钥**加到仓库 Settings → Deploy keys，**不要勾 Allow write access**（只读）。

```bash
sudo -u deploy mkdir -p -m 700 /home/deploy/.ssh
sudo -u deploy ssh-keygen -t ed25519 -N "" -f /home/deploy/.ssh/github_read -C "mailbox-server-read"
sudo -u deploy sh -c 'printf "Host github.com\n  IdentityFile ~/.ssh/github_read\n  IdentitiesOnly yes\n" >> ~/.ssh/config'
sudo -u deploy cat /home/deploy/.ssh/github_read.pub     # 把这一行贴到 Deploy keys
sudo -u deploy git clone git@github.com:你的用户名/仓库名.git /opt/anon-mailbox
```

然后把原来的 `.env` 拷到 `/opt/anon-mailbox/.env`（如果之前的数据在别的目录，`data/` 也一起搬过来），`cd /opt/anon-mailbox && sudo -u deploy docker compose up -d --build` 跑一次确认正常。

### 7.2 方案 A：GitHub 测试通过后，用一把「只能部署」的钥匙通知服务器

这把钥匙在服务器上被 `command=` 绑死成只能跑 `deploy/remote-deploy.sh`：登不了 shell，只能传一个提交号，
而且脚本只认已经在 `main` 上的提交。就算 GitHub 那边的密钥泄露，别人最多能让你的服务器「更新到 main 上的某个旧版本」。

1. **在你自己的电脑上**生成一把新钥匙（专门给 GitHub 用，不要用你平时登服务器的那把）：

```bash
ssh-keygen -t ed25519 -N "" -f mailbox_deploy -C "github-actions-deploy"
```

2. 把 `mailbox_deploy.pub` 的内容加到服务器 `/home/deploy/.ssh/authorized_keys`，**整行前面加上限制**，写成一行：

```
command="/bin/sh /opt/anon-mailbox/deploy/remote-deploy.sh",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA...（公钥内容） github-actions-deploy
```

3. 拿服务器的指纹（在你自己电脑上跑，结果整段复制）：`ssh-keyscan -p 22 你的服务器IP`。
4. 在 GitHub 仓库 Settings → Secrets and variables → Actions 里新建这几个 secret：

| 名字 | 填什么 |
| --- | --- |
| `DEPLOY_HOST` | 服务器 IP（源站 IP，不是 Cloudflare 的域名） |
| `DEPLOY_USER` | `deploy` |
| `DEPLOY_PORT` | SSH 端口，默认 22 可以不填 |
| `DEPLOY_SSH_KEY` | `mailbox_deploy` **私钥**文件的全部内容 |
| `DEPLOY_KNOWN_HOSTS` | 第 3 步 ssh-keyscan 的输出 |

5. 填好后，本地那份私钥 `mailbox_deploy` 可以删掉。以后推到 `main`：Actions 里先跑测试，过了自动部署，日志最后会打印「已部署 xxx，当前版本：1.x.x」。
   测试没过就不会部署。没填 `DEPLOY_HOST` 时只跑测试，不部署。

注意：GitHub 的机器要能连到服务器的 SSH 端口。如果你在云服务商的安全组里把 SSH 限制成只有自己的 IP 能连，就选方案 B。

### 7.3 方案 B：服务器每 5 分钟自己去 GitHub 看一眼

GitHub 上不放任何服务器的钥匙，SSH 端口也不用对外开。缺点是推上去之后最多等 5 分钟才更新，
而且服务器不会等 GitHub 的测试结果（推之前在自己电脑上 `pytest -q` 跑一遍，或者只合并 Actions 显示通过的提交）。

```bash
sudo cp /opt/anon-mailbox/deploy/anon-mailbox-update.service /opt/anon-mailbox/deploy/anon-mailbox-update.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now anon-mailbox-update.timer
journalctl -u anon-mailbox-update -n 20     # 看最近几次更新的记录
```

### 7.4 回到旧版本

在 GitHub 上把出问题的提交 revert 掉再推一次就行（方案 A、B 都会自动部署回去）。急的话，服务器上：
`cd /opt/anon-mailbox && sudo -u deploy git checkout 旧的提交号 && sudo -u deploy docker compose up -d --build`。

## 管理员口令

- 口令就是 `.env` 里的 `ADMIN_TOKEN`，少于 16 位的话管理后台会直接关闭。
- 口令只存在你浏览器的这次会话里，关掉标签页就要重新输入。
- 怀疑泄露了：改 `.env` 里的值，`docker compose up -d`。
