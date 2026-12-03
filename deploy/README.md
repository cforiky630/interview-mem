# 单服务器镜像部署

使用一个应用容器、PostgreSQL 17 和 Redis 7。默认从 GitHub Container Registry 下载已经测试的 Linux amd64 镜像，服务器只需 Docker Compose 和 HTTPS 反向代理。应用只映射到服务器本机的 `127.0.0.1:3000`。

## 自动构建

推送代码到 `main` 会运行 [shiyi CI and Linux image](https://github.com/cforiky630/shiyi/actions/workflows/image.yml)。也可以在 Actions 选择 `main` 手动运行。

1. 在 Linux 上安装锁定依赖，运行类型检查和 Node 测试。
2. 构建 Linux amd64 镜像，启动临时 PostgreSQL，自动应用迁移。
3. 在运行中的镜像上检查 PostgreSQL 和 Redis 就绪状态，再验证注册、登录和已登录工作区。全部通过后发布同一个镜像。
4. 发布 `ghcr.io/cforiky630/shiyi:sha-完整提交SHA` 和 `:main`。Actions 摘要提供完整 digest 引用，部署时可固定到这一内容版本。

在 `main` 上手动运行时，`publish` 默认勾选。取消勾选后只执行检查、构建和容器验证，可以与自动发布并行。PR 和其他分支上的手动运行只执行类型检查和 Node 测试。

在命令行手动验证镜像可以运行下面的命令。

```sh
gh workflow run image.yml --repo cforiky630/shiyi --ref main -f publish=false
```

代码变更推送到 `main` 后会自动发布。只修改文档时可手动运行。CI 使用工作流的 `GITHUB_TOKEN` 发布镜像。第三方 Actions 固定到完整提交 SHA。

镜像包已公开。服务器可以用 `docker compose pull app` 匿名拉取镜像。[shiyi 镜像包](https://github.com/cforiky630/shiyi/pkgs/container/shiyi)

当前只构建常见 Intel / AMD 服务器使用的 `linux/amd64`；ARM64 服务器需要另加构建和验证。CI 发布镜像后不会自动登录你的服务器，服务器的更新由下面的命令完成。

## 配置与启动

在项目根目录创建 `.env`，权限设为仅部署用户可读：

```dotenv
BETTER_AUTH_URL=https://study.example.com
BETTER_AUTH_SECRET=独立随机值_至少32字符
KEY_ENCRYPTION_SECRET=另一个独立随机值_至少32字符
POSTGRES_PASSWORD=独立的数据库密码
REDIS_PASSWORD=独立的Redis密码
# 4 GB 宿主机建议调低：PGPOOL_MAX=15, NODE_OPTIONS=--max-old-space-size=1024
# 并相应调整 compose.yaml 中 db shared_buffers=512MB、redis --maxmemory 192mb。
# 推荐从 Actions 摘要复制 SHIYI_IMAGE=...@sha256:...，固定到已验证的镜像。
SHIYI_IMAGE=ghcr.io/cforiky630/shiyi:main
```

现有服务器更新时，从新仓库的 Actions 摘要复制完整的 `SHIYI_IMAGE=ghcr.io/cforiky630/shiyi@sha256:…` 到服务器的 `.env`。旧部署记录的完整镜像引用可用于回退。

### Cloudflare、人机验证（Turnstile）与邮箱验证码（Resend）

1. **Cloudflare → Nginx 真实 IP 防伪造**：
   - 公网直连 80/443 时：将 Cloudflare IPv4/IPv6 段定时同步到 `/etc/nginx/conf.d/cloudflare-ips.conf`（`set_real_ip_from ...;`）并在 [nginx.conf](nginx.conf) 取消注释 `include /etc/nginx/conf.d/cloudflare-ips.conf;`，同时在云安全组/`ufw` 仅放行 Cloudflare IP（或启用 Authenticated Origin Pulls mTLS），防止绕过 Cloudflare 伪造 `CF-Connecting-IP`；
   - 使用 Cloudflare Tunnel 时：改用仅监听本机回环的 [nginx-tunnel.conf](nginx-tunnel.conf)（`listen 127.0.0.1:8080`，无需开放 80/443 或配置源站证书），将 `cloudflared` 转发目标从 `http://127.0.0.1:3000` 指向 `http://127.0.0.1:8080` 即可。
2. **Cloudflare Turnstile（人机验证）**：
   - 在 Cloudflare Dashboard 创建 Turnstile 小组件，绑定线上域名；
   - 在 `.env` 填入 `TURNSTILE_SITE_KEY` 与 `TURNSTILE_SECRET_KEY`，重启容器即可生效，无需重编镜像。
3. **Resend 邮箱验证码（模式 A：注册验证 + 验证码登录 + 忘记密码）**：
   - 注册 [Resend](https://resend.com) 并在 Domains 验证发信域名（按指引向 Cloudflare DNS 添加 SPF/DKIM 记录）；
   - 创建 API Key，在 `.env` 填入 `RESEND_API_KEY=re_...` 与 `EMAIL_FROM=拾忆 <noreply@yourdomain.com>`；
   - 未配置时保持纯密码登录；配置后自动启用强制注册邮箱验证、验证码登录与忘记密码重置，并受 Redis 60 秒冷却与单邮箱每日 10 次上限保护。
   - **Redis 淘汰策略提醒**：`compose.yaml` 对 Redis 强制使用 `--maxmemory-policy noeviction`，避免高负载时静默淘汰限流计数或活跃会话。

### 已有生产库平滑加索引（零停机）

容器启动会自动应用 `drizzle/` 迁移；若对运行中的大库先手动在线加索引避免建索引期间锁表，可在维护窗口先执行：

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS deck_public_updated_idx ON decks (updated_at DESC) WHERE visibility = 'public' AND published_version > 0 AND deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS deck_owner_public_idx ON decks (owner_id) WHERE visibility = 'public' AND published_version > 0 AND deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS question_owner_created_desc_idx ON questions (owner_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS question_owner_deck_pos_idx ON questions (owner_id, deck_id, position DESC) WHERE deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS question_owner_active_created_idx ON questions (owner_id, created_at ASC, id ASC) WHERE deleted_at IS NULL AND purged_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS review_user_question_idx ON review_events (user_id, question_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS study_card_annotations_gin_idx ON study_cards USING gin (annotations jsonb_path_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS import_orphan_cleanup_idx ON imports (created_at) WHERE status IN ('draft', 'failed', 'parsing');
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_expires_idx ON sessions (expires_at);
```

每次用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 生成一个值。Compose 使用独立连接字段传递数据库密码，不需要手动做 URL 编码。含 `$` 等字符的手写值应按 Docker Compose `.env` 语法使用单引号。

将 [nginx.conf](nginx.conf) 中的域名及证书路径替换成实际配置，然后在服务器运行：

```sh
docker compose pull
docker compose up -d --no-build --wait
curl --fail http://127.0.0.1:3000/api/health
curl --fail https://study.example.com/api/health
```

容器先校验配置，再通过同一 PostgreSQL 连接持有迁移锁并应用 SQL 迁移，成功后启动 Next.js。迁移失败不会启动应用。健康检查验证数据库及最新连接表字段；只返回可用状态。

镜像构建时启用 `NEXT_STANDALONE=true`，并核对全部依赖追踪清单，缺失运行文件会直接使构建失败。本地 `npm run build` 使用常规生产构建，避免 Windows 独立包复制阶段的权限错误。

应用镜像只包含 Next.js standalone 运行文件、静态资源和迁移，不复制本地账号库、个人原文、`.env.local`、测试产物及开发依赖。不要开放数据库端口或把 `.data` 目录当作网页目录。

这里的代理配置关闭了缓存和响应缓冲，支持 AI 流式回答。若前面还有 CDN，`/api/*` 也应绕过缓存。参考 [Nginx 代理缓冲说明](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering)。

## 更新与备份

个人资料迁移可使用设置中的 `.json.gz`。整站灾备使用 PostgreSQL 的 `pg_dump -Fc` 归档，定期把备份复制到另一台机器，并用独立数据库验证恢复。

更新前备份数据库，并另行备份 `KEY_ENCRYPTION_SECRET` 与 `BETTER_AUTH_SECRET`。记录当前的 `SHIYI_IMAGE` 引用，升级时保留相同密钥；直接更换加密主密钥会使已有用户的模型 Key 无法解密。

```sh
mkdir -p ../shiyi-backups
docker compose exec -T db pg_dump -U shiyi -d shiyi -Fc > ../shiyi-backups/shiyi-$(date +%F-%H%M%S).dump
# 将 .env 中的 SHIYI_IMAGE 改为新构建的 digest，再更新应用。
docker compose pull app
docker compose up -d --no-build --wait
```

备份文件包含账号与私有数据，应保存在项目目录之外并复制到另一台机器。先将自定义格式备份恢复到独立的空数据库核对账号、题库和记录，演练通过后再用于灾难恢复；不要在没有验证备份的情况下覆盖现有数据库。参考 [PostgreSQL 备份工具](https://www.postgresql.org/docs/17/app-pgdump.html)。`docker compose down` 保留数据卷；不要加 `-v`。

```sh
# 1. 恢复演练（不覆盖线上库）
docker compose exec -T db createdb -U shiyi shiyi_restore_check
docker compose exec -T db pg_restore -U shiyi -d shiyi_restore_check --no-owner --no-privileges < ../shiyi-backups/shiyi-xxxx.dump
docker compose exec -T db dropdb -U shiyi shiyi_restore_check

# 2. 正式全库恢复（确保 .env 中保留了原 KEY_ENCRYPTION_SECRET 与 BETTER_AUTH_SECRET）
docker compose stop app
docker compose exec -T db dropdb -U shiyi --if-exists --force shiyi
docker compose exec -T db createdb -U shiyi shiyi
docker compose exec -T db pg_restore -U shiyi -d shiyi --no-owner --no-privileges < ../shiyi-backups/shiyi-xxxx.dump
docker compose up -d --no-build --wait
```

切回旧版本时，将 `SHIYI_IMAGE` 改回之前记录的 digest，再拉取、启动。此操作只更换程序，不自动回滚数据库；涉及不兼容的数据库迁移时需要使用已验证的备份恢复。

本地开发使用的 PGlite 与服务器 PostgreSQL 不是同一个数据目录。首次上云时需要将现有账号、题库和历史一起迁移，并保留原加密主密钥；仅复制项目或个人 JSON 导出不会迁移登录账号与模型密钥。当前本地数据保留原位，待目标数据库确定后做迁移与校验。

## 需要在服务器构建时

如果服务器无法拉取 GHCR，可保留源码构建方式，主动叠加构建配置：

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d --build --wait
```

默认 `compose.yaml` 没有 `build` 字段，服务器不会在拉取镜像失败时自行编译源码。

## 运行边界

- 引入 Redis 后，认证会话、限流计数与防邮件轰炸冷却均可在重启及多实例间共享；AI 并发计数与备份恢复并发锁仍保存在单进程内存中。
- 外部托管 PostgreSQL / Redis 可分别改用 `DATABASE_URL` / `REDIS_URL`；TLS/CA 按服务商配置，不关闭证书校验。
- 已提供 Cloudflare Turnstile 人机验证与基于 Resend 的邮箱验证码（模式 A）；若需高并发扩展，按需调大 `PGPOOL_MAX` 与 PostgreSQL `max_connections`。
- Linux 镜像及 PostgreSQL 由 CI 运行验证；目标服务器的域名、HTTPS、Cloudflare IP 限制、网络与数据迁移仍需部署时验收。

## 工作区性能验收

- 先用同一测试账号和题库，在当前镜像记录首屏、打开资料库与收藏页、滚动翻页、搜索、收藏、笔记和题目保存。分别从浏览器直连源站和公网入口采集冷、热样本，记录 P50/P95、响应体积和请求数。浏览器的 `Server-Timing` 会显示鉴权、应用、工作区读取、`library` 分页查询和 JSON 编码时间。Nginx 的 `shiyi-timing.log` 记录代理和上游耗时，不记录查询字符串或 Cookie。
- 在 PostgreSQL 副本应用 0020 到 0025，核对发布摘要、稳定题目 ID、历史时区、复习日计数和发布标签，并记录迁移耗时。生产备份后，先用固定了新镜像的 `docker compose run --rm --no-deps app node deploy/migrate.mjs` 单独运行迁移。0020 会重写题目表并回填发布摘要；0024 将 `review_events` 逐行统计触发器切换为语句级暂存（`review_day_pending` / `review_day_pending_deltas`）+ 提交前按用户和日期批量合并；0025 为 `deck_releases` 增加默认为空字符串的 `label` 列，可按副本实测耗时安排维护窗口。生产核对通过后再启动新应用，切换页面读取。
- 部署后重复基线测试，并在副本上对慢查询运行 `EXPLAIN (ANALYZE, BUFFERS)`，检查连接池与锁等待。若入口耗时仍占主要差值，用带固定域名的命名隧道并行验证，仅缓存带指纹静态资产。
- 性能与并发契约可用 `node --import tsx --test tests/workspace-performance.test.ts` 与 `node --import tsx --test tests/workspace-library-pages.test.ts` 验证。设置 `SHIYI_TEST_POSTGRES=1`（面向 `workspace-performance.test.ts`）或 `SHIYI_TEST_POSTGRES_URL=postgresql://...`（库名需为 `shiyi_test_*` 或 `shiyi_review_*`，运行 `tests/postgres-study-concurrency.test.ts`）并指向独立空 PostgreSQL 测试库，即可覆盖原生行锁与语句级触发器。回滚时恢复原镜像以切回旧读取路径，保留 0020 到 0025 迁移和触发器，使回滚期间的写入继续更新派生数据和变更日志。再次切换前用业务记录核对投影，并通过新首屏快照获取游标。
