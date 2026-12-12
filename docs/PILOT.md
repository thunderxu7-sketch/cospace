# CoSpace 邀请制 Web 试用

试用流程从邮箱邀请进入工作区。编辑者可以创建文档并共同编辑，等文档显示「已保存」后提取行动项，在原文旁核对、修订和勾选，确认后从任务列表查看。只读成员可以查看文档和任务。管理员可以撤销待接受邀请和移除成员。

- **邀请**　每个工作区对同一邮箱只保留一个有效邀请。更改角色前，请先撤销待接受的邀请。普通退出只结束当前会话，管理员移除成员会断开该成员在本工作区的所有连接。
- **文档**　断线后建议留在当前页等待同步。若确认离开，未同步的编辑会暂存在当前标签页。用同一账号在这个标签页重新打开原工作区和文档，恢复编辑权限及连接后即可继续同步。关闭标签页可能丢失暂存内容。
- **预算**　预算按工作区保存到 PostgreSQL。管理员和编辑者可填写预算并手动保存，只读成员可查看和导出。保存完成前请留在预算页。遇到版本冲突时，先导出自己的编辑，再重新加载最新预算。确认放弃后无法找回本地修改。

## 部署与首个工作区

1. 准备独立的 PostgreSQL 数据库、HTTPS 域名、Ollama 模型服务和 Resend 已验证发件地址。试用版会把选中的文档快照发送给配置的模型服务。联调使用合成材料，使用团队材料前确认模型端点和数据留存方式。
2. 按 [环境变量示例](../.env.example) 设置 `COSPACE_MODE=pilot`、`DATABASE_URL`、`APP_ORIGIN`、`COSPACE_EMAIL_FROM`、`COSPACE_EMAIL_API_KEY`、`OLLAMA_URL` 和 `OLLAMA_MODEL`。Web、API、协作服务在同一主机的回环地址监听。使用 [Caddy 模板](../deploy/Caddyfile.example) 把 HTTPS、API 和两条 WebSocket 路由接到同一域名。在 Caddy 的环境中把 `COSPACE_PUBLIC_HOST` 设为 `APP_ORIGIN` 的主机名。自定义服务端口时，将相同的 `COSPACE_WEB_PORT`、`COSPACE_API_PORT` 和 `COSPACE_COLLAB_PORT` 提供给 Caddy 与应用。
3. 先运行 `npm ci` 和 `DATABASE_URL="$MIGRATION_DATABASE_URL" npm run db:migrate`，其中 `MIGRATION_DATABASE_URL` 为所有者连接。然后创建独立的应用登录角色，在 psql 中执行下列授权。用 `\password cospace_runtime` 交互设置密码。应用和引导脚本使用这个角色的 `DATABASE_URL`。应用启动会检查迁移版本及文档、任务、预算表的 RLS 状态，迁移凭据只留在运维端。已有实例升级到迁移 004 后，向现有应用角色重新执行 `deploy/grant-runtime.sql`，再发布应用。按单实例部署 Fastify 和协作服务。

```sql
CREATE ROLE cospace_runtime LOGIN NOINHERIT;
\password cospace_runtime
\set runtime_role cospace_runtime
\i deploy/grant-runtime.sql
```

```bash
npm run build
npm start
```

4. 在另一个终端创建工作区并发送管理员邀请。重复执行会为尚未领取的同名工作区重新发送邀请。

```bash
npm run pilot:bootstrap -- "试用团队" admin@example.com
```

管理员点击邮件中的链接并确认加入，然后在「成员」页邀请其他人。邮件邀请有效 48 小时，登录链接有效 15 分钟，网页会话有效 24 小时。邮箱链接绑定收件人的身份，请直接发给该成员。

生产入口用 `/api/health` 检查应用响应，用 `/api/ready` 检查数据库连通性。邀请外部团队前，在目标域名核对实际收件、Cookie Secure 属性、两条 WSS、模型流式生成及从备份恢复文档与任务。日常监控记录错误、连接状况和模型耗时，应用日志保留请求路由及状态。

## 在 Docker 主机部署

将试用域名解析到主机并开放 80 和 443 端口。Caddy 自动签发证书。Compose 为 CoSpace 启动独立的 PostgreSQL，数据库和应用的内部端口留在容器网络内。Ollama 使用 `OLLAMA_URL` 所指定的服务，地址须能从容器访问。

用 [试用环境变量示例](../deploy/pilot.env.example) 创建仓库根目录下的 `.env.pilot`，将文件权限设为 `600`。用 `openssl rand -hex 32` 分别生成 `COSPACE_POSTGRES_PASSWORD` 和 `COSPACE_RUNTIME_PASSWORD`，并在部署机写入已验证的 Resend 发件地址和发送密钥。

```bash
docker compose --env-file .env.pilot -f deploy/compose.pilot.yaml build app
# 在运维终端将 DATABASE_URL 设为容器内可达的所有者连接（主机名 db）。
docker compose --env-file .env.pilot -f deploy/compose.pilot.yaml run --rm -e DATABASE_URL app npm run db:migrate
# 在 db 上执行上面的 CREATE ROLE 和授权，将角色密码设为 COSPACE_RUNTIME_PASSWORD。
docker compose --env-file .env.pilot -f deploy/compose.pilot.yaml up -d --wait
docker compose --env-file .env.pilot -f deploy/compose.pilot.yaml exec app \
  npm run pilot:bootstrap -- "试用团队" admin@example.com
```

## Render 免费试用

将 CoSpace 部署为单实例 Docker Web Service，Dockerfile 路径为 `./deploy/Dockerfile`，在仓库根目录构建，健康检查路径填 `/api/ready`。镜像通过 Render 提供的端口接收 HTTPS 代理流量，启动时通过应用角色检查迁移版本及 RLS。默认使用平台提供的 `onrender.com` 地址生成邀请和登录链接。发件地址和密钥都尚未设置时，服务仍可启动，`/api/auth/config` 返回 `emailEnabled: false`，登录链接和邀请请求返回 503。已有会话和已发出的有效链接可以继续使用。只设置一项时，启动会报配置错误。

在 Render 中配置托管 PostgreSQL 的 `DATABASE_URL`（启用 TLS）、已验证的 `COSPACE_EMAIL_FROM`、`COSPACE_EMAIL_API_KEY` 和 `COSPACE_GROQ_API_KEY`。试用版启用 Groq 时默认使用 `openai/gpt-oss-20b`。文档原文会发送给 Groq 进行行动项提取。从可信终端使用同一份数据库和邮件配置，另加 `COSPACE_MODE=pilot` 和公网 `APP_ORIGIN`，运行 `npm run pilot:bootstrap` 创建工作区。

Render 模板通过 `COSPACE_EMAIL_API_URL` 配置发件服务。当前公网试用使用 Brevo，配置方法见下节。若选择 MailerSend Sandbox，使用控制台分配的域名，将该域名下的纯邮箱地址填入 `COSPACE_EMAIL_FROM`，发送令牌填入 `COSPACE_EMAIL_API_KEY`。运行 `pilot:bootstrap` 的终端也须配置同一地址、令牌和 `COSPACE_EMAIL_API_URL=https://api.mailersend.com/v1/email`。审核前的两个收件人名额用于独立的管理员和成员测试邮箱，使用项目自己的发件域名完成 DNS 验证和账号审核后，再邀请其他团队成员。使用 Resend 已验证域名时，把服务和引导终端的地址都设置为 `https://api.resend.com/emails`。[MailerSend Sandbox 规则](https://www.mailersend.com/help/sandbox-mode-and-the-professional-trial)

### 使用 Brevo Free 发邀请和登录邮件

在 Brevo 的 Senders 页面添加项目发件邮箱。没有认证域名时，Brevo 会向该邮箱发送验证码。确认账户已获准发事务邮件后，在 Render 设置 `COSPACE_EMAIL_API_URL=https://api.brevo.com/v3/smtp/email`、`COSPACE_EMAIL_FROM`（已验证邮箱）和 `COSPACE_EMAIL_API_KEY`（Brevo API 密钥）。三个变量一起保存，并部署支持 Brevo 的版本。使用引导脚本时也要提供这组变量。

免费版每天可发 300 封。未认证自有域名时，Brevo 可能用自己的事务邮件域名作为收件人看到的发件地址。公网验收应在独立收件箱分别打开邀请和登录邮件，确认两次进入同一个工作区。[免费额度](https://help.brevo.com/hc/en-us/articles/208580669-FAQs-What-are-the-limits-of-the-Free-plan) · [发件地址验证](https://help.brevo.com/hc/en-us/articles/208836149-Create-a-new-sender-From-name-and-From-email) · [发件域名替换规则](https://help.brevo.com/hc/en-us/articles/14925263522578-Comply-with-Gmail-Yahoo-and-Microsoft-s-requirements-for-email-senders)

登录页会在输入邮箱前说明邀请流程。使用 MailerSend 分配的试用发件域名时，页面也会提示测试收件限制。如果账号已通过审核、继续沿用试用域名，可在服务环境设置 `COSPACE_MAILERSEND_APPROVED=true` 去掉该提示。切换到其他发信服务时，页面自动显示常规邀请说明。

### 发件域名和试用期限

2026-11-28 为试用版申请了 `cospace-pilot.ddnsfree.com`。MailerSend 已接受域名进入验证流程。两条 DKIM 记录和退信地址 `mta` 的 CNAME 均已在 Google Public DNS 与 Cloudflare DNS 查到。

Dynu 控制台要求新注册的免费三级域名超过 30 天才可创建 TXT。可在 12 月 28 日注册时刻之后重试，在域名根节点添加 MailerSend 指定的 SPF 值 `v=spf1 include:_spf.mailersend.net ~all`。再到 MailerSend 验证域名并检查账号审核结果。切换发件人时，同时核对发送令牌是否获准使用新域名，以实际收件和链接兑换验收。[MailerSend 域名验证](https://www.mailersend.com/help/how-to-verify-and-authenticate-a-sending-domain)

2026-11-28 起，Render Web Service 连接新加坡 Neon Free 项目 `cospace-pilot` 的 `cospace_pilot` 数据库。正式库使用 PostgreSQL 16、UTF-8 和与原库相同的 `en_US.UTF8` 排序规则。数据库使用直连和 TLS 证书验证。引导工作区或备份当前数据时，使用正式库的连接串。

切换前暂停原库的业务写入，核对了全部 16 张表的数据、87 个字段、41 个约束、27 个索引和事件序列。切换后两个既有账号均可读取各自的工作区。使用公网协作编辑器写入的新文档已从 Neon 读回，另一个工作区的列表中没有该文档。

原 Render 库保留了切换时的数据，平台显示其到期日为 2026-12-26。切换后的写入保存在 Neon。需要回退时，先同步新增数据并重新核对，再更改连接。

## 两账号与两工作区验收

准备一个空的临时 PostgreSQL 数据库，以及 Playwright Chromium，运行以下命令。测试以具有 CREATEROLE 的所有者执行迁移，创建临时应用角色并以该角色完成双工作区测试。测试邮箱接收服务监听回环地址。

```bash
npx playwright install chromium
COSPACE_PILOT_TEST_DATABASE_URL=postgres://... npm run test:pilot
```

测试会屏蔽环境中已有的 Groq 密钥和外部 Webhook 订阅，默认使用本地模拟邮件与模型响应。若本机已运行 Ollama，可对另一个空数据库设置 `COSPACE_PILOT_TEST_OLLAMA_URL=http://127.0.0.1:11434`，使用测试文档复跑真实模型。可以用 `COSPACE_PILOT_TEST_OLLAMA_MODEL` 指定模型。

设置 `COSPACE_PILOT_TEST_CADDY=caddy` 可通过同一份部署模板复跑 HTTPS 验收，覆盖 Secure Cookie 和两条 WSS。也可指定 Caddy 可执行文件的绝对路径。测试证书仅用于本机回环地址，验收使用独立的浏览器上下文。

验收覆盖邀请撤销及重复兑换、角色权限、多人编辑和持久化、过期建议拦截、人工修订、重复确认、任务实时更新，以及文档、任务、AI 运行记录和协作票据的工作区隔离。

2026-11-24 本机通过 Caddy HTTPS 和 Ollama `qwen3:14b` 完成整套浏览器验收。用测试库备份恢复到新库后，核对了文档状态及版本、任务负责人、AI 确认回执和工作区归属。该次邮件通过本机测试收件箱领取。

## 2026-11-28 公网验收记录

两个独立测试邮箱分别收到并兑换了登录链接。工作区管理员邀请另一账号担任编辑者，收件人在自己的邮箱中收到邀请，通过邮件加入目标工作区。两名成员通过公网 WebSocket 共同编辑会议纪要，从服务端读回的第 2 版包含双方的修改。

Render 上的 Groq 集成使用 `openai/gpt-oss-20b`，从纪要提取了「整理试用反馈清单」和「复核邀请邮件模板」。确认前任务列表没有新增条目。管理员核对原文，将第一条修订为「整理首轮团队试用反馈清单」，指定负责人并确认。编辑者通过 WebSocket 收到更新。重复确认返回相同回执。在线 PostgreSQL 中核对了文档版本、已确认记录、任务标题、负责人和工作区归属。

切换到另一工作区后，其列表中只有该工作区自己的文档和任务。验收结束后撤回了本轮新增的临时编辑者权限，重新读取账号可用工作区时，原先的权限边界已恢复。

2026-11-29 在同一公网环境复验。两个测试邮箱各收到并兑换了一封新登录邮件，受邀账号也收到邀请并成功加入。两端共同编辑后，Groq 提出两条行动项。人工修订并确认其中一条后，另一端收到任务更新，重复确认返回原回执。直接从 Neon 核对了文档第 2 版、任务负责人、工作区和确认回执。撤回临时成员权限后，两个账号读取同一份文档分别得到 HTTP 200 和 404。当天公网 DNS 可查到两条 DKIM 和退信地址记录，SPF 仍待添加。

## 任务确认 webhook

发布前用数据库所有者执行 `npm run db:migrate`，再按本页部署步骤执行 `deploy/grant-runtime.sql`。在服务端的秘密配置中设置 `COSPACE_TASK_WEBHOOKS`，重启 API 后生效。它是 JSON 数组，每个订阅的工作区一项。将下例的工作区 ID、HTTPS 地址和占位符替换成实际值，每个接收端独立生成至少 32 字符的随机密钥。配置为空时不开启投递。

```json
[{"workspaceId":"<workspace-id>","url":"https://receiver.example/events","secret":"<workspace-signing-secret>"}]
```

每个被人工确认的任务产生一条 `task.confirmed`。POST 的 JSON 包含事件 `id`、`workspaceId`、`runId`，以及确认后的 `task`（`id`、`title`、`assignee`、`due_at`）。订阅从启用后的确认开始。待投事件绑定原接收地址，更换地址前应先排空队列。恢复原地址后，该地址的积压事件可继续投递。

接收端读取原始请求体和 Unix 秒级时间戳 `X-CoSpace-Timestamp`，用该工作区密钥计算 `HMAC-SHA256(timestamp + "." + 原始请求体)`。将结果编码为小写十六进制，加上 `v1=` 前缀，与 `X-CoSpace-Signature` 做恒定时间比较。验签时检查时间戳（验收使用 5 分钟窗口）和事件的工作区。把事件 ID 的唯一约束和业务写入放进同一事务，提交后返回 2xx。再次收到已处理的事件也应返回 2xx。

任务确认事务提交后会唤醒本进程的发送器。队列空闲时每 10 分钟复查一次，以接手其他实例留下的事件。每次 HTTP 请求最多等待 5 秒，失败后从 2 秒起指数退避。HTTP 429 和 503 可以通过 `Retry-After` 延后重试，等待上限为 1 小时。发送进程意外退出后，其持有的事件在 15 秒租约到期后可由新进程接手。每次重试沿用事件 ID 和原始请求体，并重新签名。[双工作区故障验收](PILOT-ACCEPTANCE.md#december-6-2026--signed-task-confirmation-webhooks)
