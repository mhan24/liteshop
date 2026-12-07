# LiteShop

自托管的数字商品商城：卡密自动发货、人工交付、售后与退款登记，通过 LitePay 收银台收款。

- **一个二进制**：Go 服务内嵌商城与运营后台两个 SPA，同一进程里跑 HTTP 与后台任务。
- **一个数据库**：PostgreSQL 18 是唯一有状态的组件，任务队列（River）、限流、会话都在库里。
- **金额是整数**：所有金额以美元「分」存储与传输，不经过浮点运算。

```
cmd/liteshop        入口：serve / worker / migrate / seed / openapi / healthcheck
internal/domain     订单状态机、金额、错误码（零依赖）
internal/service    全部业务规则；事务内只做数据库操作，对外调用一律走队列或事务之外
internal/api        Huma v2 路由、会话与 CSRF、统一错误格式
internal/worker     River 任务：发货邮件、Telegram 告警、网关撤单、过期清扫
internal/db         goose 迁移与 sqlc 查询
api/openapi.json    接口契约（由代码生成并入库，CI 校验是否最新）
web/shop            商城前台（Vite + React + TanStack Router/Query）
web/admin           运营后台（同一份产物可挂在任意 ADMIN_PATH 下）
web/packages/shared 共用组件与类型安全的接口客户端
ops/                Caddyfile、备份与恢复脚本
```

## 部署

需要一台装有 Docker（含 compose 插件）的服务器，以及解析到它的域名。

```sh
cp .env.example .env        # 按注释填写；密钥用 openssl rand -hex 32 生成
docker compose up -d        # postgres → migrate → app → caddy（自动签发证书）
docker compose run --rm -e ADMIN_USER=owner -e ADMIN_PASSWORD='<至少 12 位>' app seed
```

然后打开 `https://<域名><ADMIN_PATH>` 登录，在「系统设置」里填写 LitePay 网关地址与令牌、SMTP 等。
设置页会显示需要在网关侧放行的回调地址。

**升级**：更新代码或镜像后再次 `docker compose up -d --build`。`migrate` 会先把数据库升级到新版本，成功后 `app` 才启动。

**后台任务独立部署**（可选）：在 `.env` 里设 `WORKER_MODE=external`，然后 `docker compose --profile worker up -d`。

**同机托管其他站点**：在 `ops/sites.d/` 下放 `*.caddy` 文件；商城域名下要转给其他服务的路径放在 `ops/routes.d/`。两者都无需改动 LiteShop 的 Caddyfile。

**站点在 CDN（如 Cloudflare）之后**：必须在 `ops/global.d/` 下声明受信代理，否则应用看到的访客地址是 CDN 节点，按 IP 的限流会把不同访客算在一起。示例见 `ops/Caddyfile` 开头的注释。

### 备份与恢复

```sh
ops/backup.sh                                   # 备份到 ./backups，保留最近 14 份
BACKUP_DIR=/mnt/backup KEEP=30 ops/backup.sh    # 自定义目录与保留份数
ops/restore.sh backups/liteshop-<时间>.dump      # 覆盖当前数据库（会要求确认）
```

建议每天由 cron 执行备份，并把备份目录同步到异地。

> 卡密与已保存的密钥在库里是密文。**`DATA_ENCRYPTION_KEYS` 丢失后无法解密**——请把 `.env` 与数据库备份分开、同样妥善地保存。
> 轮换密钥时把新密钥加在最前面，旧密钥保留。

## 配置

全部通过环境变量，见 [.env.example](.env.example)。

| 变量 | 说明 |
| --- | --- |
| `SITE_URL` | 商城对外地址；决定回调地址、邮件里的链接，以及 Cookie 是否带 `Secure` |
| `DATABASE_URL` | PostgreSQL 连接串（compose 会自动拼好） |
| `SESSION_SECRET` | 会话与 CSRF 签名密钥，至少 32 字节 |
| `DATA_ENCRYPTION_KEYS` | 数据加密密钥环 `<编号>:<64 位 hex>[,…]`，第一把用于加密 |
| `ADMIN_PATH` | 运营后台挂载路径，默认 `/admin` |
| `PAYMENT_DRIVER` | `litepay`（默认）或 `mock`（仅开发：商城自带模拟收银台） |
| `WORKER_MODE` | `embedded`（默认）或 `external` |
| `LISTEN_ADDR` / `LOG_LEVEL` | 默认 `:8080` / `info` |

店铺名称、收款、邮件、人机验证、Telegram 告警等运营配置在后台「系统设置」里修改，保存在数据库中。

## 账号与权限

- **店主**（`seed` 创建）：全部功能。
- **操作员**（店主在「账号」页创建）：订单、待办工作台、商品与卡密；不能查看系统设置、登记退款或管理账号。
- **买家**：可以游客下单，凭「订单号 + 邮箱 + 查单密码」查单；也可以注册会员集中查看订单（需要先配置 SMTP）。

## 开发

需要 Go 1.27+、Node 22+，以及一个可以创建数据库的 PostgreSQL 18。

```sh
make test-db      # 在本机 Docker 里启动临时 PostgreSQL 18，并打印 TEST_DATABASE_URL
make dev          # 查看三个开发进程（API、商城、后台）如何启动
make gen          # 改了 SQL 或接口后：重新生成 sqlc 代码、OpenAPI 契约与前端类型
make lint         # gofmt 检查、go vet、前端类型检查
make test         # Go 测试（设置 TEST_DATABASE_URL 后包含集成测试）与前端单测
make e2e          # 浏览器冒烟：构建二进制，在全新数据库上跑 Playwright
make build        # 构建内嵌前端的 bin/liteshop
```

本地跑 API 时把 `.env` 里的 `PAYMENT_DRIVER` 设为 `mock`，下单后会跳到商城自带的模拟收银台。

分层约束（`domain` 零依赖、`api` 不直接访问数据库、`service` 不感知 HTTP）由
`internal/architecture` 里的测试强制执行。

## 订单状态

```
awaiting_payment_init ─→ awaiting_payment ─→ paid ─→ completed
          │                    │               ↑
          │                    ↓               │
          │               cancelling ──────────┤
          ↓                    ↓               │
     needs_review ←────────────┘               │
          │  └─────────────────────────────────┘
          ↓
       closed
```

- 取消与超时不会直接关单：先请求网关撤销（`cancelling`），网关确认后才释放库存；撤销期间到账则按已付款处理。
- 网关状态不明时进入 `needs_review`，由运营在网关后台核实后选择「已收款」或「未收款」。
- 订单关闭后才到账的款项记为迟到款，不会自动发货，由运营核销并登记退款。
- 退款是登记制：LiteShop 不会自动打款，店主在站外退款后登记凭证，金额受订单、订单行或迟到款金额约束。
