# relay 部署与迁移运行手册

> 2026-08-05 · 现况即真源；换主机后请就地改本文，不要另起新文件

## 部署了什么

只有 **`apps/relay`**（零知识同步中继）跑在服务器上。桌面 app **不部署**——用户跑本机构建装进 `/Applications`，或从 GitHub Release 下载安装包。

relay 是可选的：同步默认关闭，不配对就完全本地运行。

## 当前拓扑

| 项 | 值 |
|---|---|
| 主机 | `203.0.113.10`（Korea），`ssh -i ~/Documents/relay.pem ubuntu@203.0.113.10` |
| 部署目录 | `/home/ubuntu/stickynote-relay/`（`relay.cjs` + `data/`） |
| 服务 | systemd `stickynote-relay`，监听 `127.0.0.1`/`0.0.0.0:8787` |
| 入口 | Caddy（**原生 systemd**，非容器）反代 → `wss://sync.doushutangmu.com` |
| Caddy 片段 | `/etc/caddy/stickynote.caddy`，由 `/etc/caddy/Caddyfile` 的 `import` 引入 |
| DNS | Cloudflare A 记录 `sync` → 主机 IP，**灰云 / DNS-only** |
| 证书 | Caddy 自动签 Let's Encrypt，自动续 |

同机还跑着 tomskill / mail-receiver / xray，**Caddy 是共用的**——见下方「坑」。

`RELAY_TOKEN` 的值不进仓库，只存在于主机的 systemd 单元里（`sudo systemctl cat stickynote-relay` 可读）。它只是个接入闸门，不是加密密钥：relay 全程只见密文。

## 更新 relay（改了 `apps/relay/src/` 才需要）

```bash
pnpm --filter @stickynote/relay bundle
scp -i ~/Documents/relay.pem apps/relay/dist/relay.cjs ubuntu@203.0.113.10:/tmp/relay.cjs
ssh -i ~/Documents/relay.pem ubuntu@203.0.113.10 'cp -a /home/ubuntu/stickynote-relay/relay.cjs /home/ubuntu/stickynote-relay/relay.cjs.bak-$(date +%Y%m%d-%H%M%S) && mv /tmp/relay.cjs /home/ubuntu/stickynote-relay/relay.cjs && sudo systemctl restart stickynote-relay && sleep 2 && curl -sS http://127.0.0.1:8787/health'
```

★ **只有 `apps/relay/src/` 变了才需要重发**。relay server 只 import `ws` + node 内置，**不依赖 `@stickynote/core`**——core 怎么改都跟已部署的 bundle 无关。

★ 客户端先于 relay 升级会出问题的改动（如把 token 从 URL 移到 auth 消息）必须 **relay 先发**。

## 迁移到新主机

**顺序有讲究，别自由发挥。**

1. **新机部署 relay**（此步不碰 DNS，老机继续服务）

   ```bash
   pnpm --filter @stickynote/relay bundle
   scp -i <key> apps/relay/dist/relay.cjs ubuntu@<新IP>:/tmp/relay.cjs
   ```

   在新机建 `/home/ubuntu/stickynote-relay/{,data}`、落 bundle，写 `/etc/systemd/system/stickynote-relay.service`：

   ```ini
   [Unit]
   Description=stickynote sync relay
   After=network.target

   [Service]
   ExecStart=/usr/bin/node /home/ubuntu/stickynote-relay/relay.cjs
   Environment=PORT=8787
   Environment=RELAY_TOKEN=<沿用老机的值>
   Environment=RELAY_DATA_DIR=/home/ubuntu/stickynote-relay/data
   Restart=always
   RestartSec=2
   User=ubuntu

   [Install]
   WantedBy=multi-user.target
   ```

   然后 `sudo systemctl daemon-reload && sudo systemctl enable --now stickynote-relay`，本地验 `curl http://127.0.0.1:8787/health` → `ok`。

2. **迁数据**（`RELAY_DATA_DIR` 下的 rooms + blobs）。没人配过对时该目录是空的，可跳过；否则先停老机服务再 rsync，避免拷到写一半的状态。

3. **写 Caddy 片段但先不 `import`**，内容：

   ```caddyfile
   sync.doushutangmu.com {
   	encode gzip zstd
   	reverse_proxy 127.0.0.1:8787
   }
   ```

4. **改 DNS**：Cloudflare A 记录 `sync` → 新 IP，**保持灰云**。等 DoH 双解析确认生效：

   ```bash
   curl -s -H 'accept: application/dns-json' 'https://1.1.1.1/dns-query?name=sync.doushutangmu.com&type=A'
   ```

5. **DNS 生效后**才把 `import /etc/caddy/stickynote.caddy` 加进主 Caddyfile，`sudo caddy validate --config /etc/caddy/Caddyfile` 通过后 `sudo systemctl reload caddy`。Caddy 随即自动签发证书。

6. **验证**（见下）。

7. **停老机**：`sudo systemctl disable --now stickynote-relay`，并从老机 Caddy 移除 sync 站点块（改前备份 + validate + reload）。程序和 data 留着，回滚只需反向操作 + 改回 DNS。

★ **为什么第 5 步必须等 DNS**：提前挂 import，Caddy 会对着仍指向老机的域名反复 ACME HTTP-01 失败，可能撞 Let's Encrypt 的失败限流（每域名每小时 5 次），反而把真正的切换拖慢一小时。

## 验证链

按顺序做，每步都能独立定位问题：

```bash
curl -s -H 'accept: application/dns-json' 'https://1.1.1.1/dns-query?name=sync.doushutangmu.com&type=A'
curl -sS --resolve sync.doushutangmu.com:443:<新IP> https://sync.doushutangmu.com/health
echo | openssl s_client -connect sync.doushutangmu.com:443 -servername sync.doushutangmu.com 2>/dev/null | openssl x509 -noout -dates
```

1. **DoH 双解析**（`1.1.1.1` + `dns.google`）指向新 IP
2. **`--resolve` 强打新机 IP** 拿到 `/health` = `ok`（绕开本机 DNS 缓存，证明新机自己服务正常）
3. **证书 `notBefore` 是新的**（否则说明还在打老机）
4. **真实同步 e2e**：两个客户端连 `wss://`，各自 `{t:'auth',token}` + `{t:'sub',doc}`，A 发 `{t:'frame',doc,b64}`，B 必须收到同一帧——这才是「同步真的通了」，`/health` 只证明进程活着
5. **错 token 必须被踢**：auth 用错值应收到 close code `1008`
6. **回归**：确认同机其它站点没被 Caddy reload 连累

★ 本机开着 Clash TUN 时，`wss` 偶发 `socket disconnected before secure TLS`，重试即通——是本地代理抖动，不是服务端问题。e2e 脚本要带重试再下结论。

## 坑

- **`RELAY_DATA_DIR` 必须显式设**。不设则默认 `./relay-data`，systemd 的工作目录下 `ubuntu` 无写权限 → `mkdirSync` 失败 → 崩溃重启死循环。
- **反代目标取决于 Caddy 怎么装**：原生 systemd 用 `127.0.0.1:8787`；跑在 docker 里则要用网桥地址 `172.17.0.1:8787`。照抄另一台的配置是最常见的失败。
- **Caddy 是与别的服务共用的**：改完**必须** `caddy validate` 通过才 reload，否则一个语法错会打掉同机所有站点。改前备份，命名沿用 `Caddyfile.bak-<name>-YYYYMMDD-HHMMSS`。
- **DNS 保持灰云（DNS-only）**。开橙云（Cloudflare 代理）会干扰 WebSocket，也会让 Caddy 的 HTTP-01 签不到证书。
- **换域名才需要改 app**：默认 relay 地址 `wss://sync.doushutangmu.com` 硬编码在 `apps/desktop/src/app.ts`（`DEFAULT_RELAY`）。只换 IP、域名不变 → app 零改动、不用发版。
- **防火墙**只需放行 80/443；`8787` 不必对外暴露，Caddy 从本机连它。
