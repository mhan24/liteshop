# LiteShop 自营数字商城

买家可以在一笔订单中购买卡密和人工服务。LitePay 确认收款后即可提取卡密，人工服务单独显示进度。游客凭订单号、下单邮箱和查单密码查看交付或申请售后，会员也可在账户中跟进订单。

## 本地开发

需要 Node.js 24 和 PostgreSQL 18。使用一个新的本机开发数据库。若有 Docker，可运行以下命令启动数据库。

```sh
docker run -d --name liteshop-v3-dev -p 127.0.0.1:54329:5432 \
  -e POSTGRES_PASSWORD=liteshop-dev -e POSTGRES_DB=liteshop_v3 postgres:18-alpine
npm ci
cp .env.example .env
```

在本地 `.env` 设置以下值，并为 `AUTH_SECRET` 填入 `openssl rand -hex 32` 生成的密钥。生产配置使用独立文件。

```dotenv
NODE_ENV=development
DATABASE_URL=postgres://postgres:liteshop-dev@localhost:54329/liteshop_v3
SITE_URL=http://localhost:3000
PAYMENT_DRIVER=mock
ADMIN_USER=admin
ADMIN_PASSWORD=local-development-only
```

运行 `npm run dev:shop`。它会执行空库迁移、创建开发店主和两种交付方式的演示商品，并启动商城和 Worker。打开 `http://localhost:3000`，从 `/admin` 登录后台。只启动 Web 可用 `npm run dev`，单独执行一轮维护可用 `npm run worker -- --once`。

## 开店

1. 在「商品」创建商品和首个规格。各规格独立定价、上下架。自动规格在「卡密」按批次导入库存；人工规格设置可售量及下单时必填的资料。
2. 店主在「设置」填写 LitePay 地址和令牌，并将商城域名加入网关的 `server.notify_hosts`。订单以 USD 计价，通知地址固定为 `/api/webhooks/litepay`。若网关设置了 `server.cancel_sync_required`，还需满足网关的取消同步健康条件。
3. 配置 SMTP 后可发送会员注册与密码重置验证码，并投递交付邮件；游客结算和站内查单可独立工作。Telegram 用于库存和交易异常提醒。店主可以创建和撤销运营账号。
4. 「运营待办」列出人工交付、待核款、付款后缺货和售后。人工交付和补交付保留记录。登记线下退款时由店主填写实退金额和外部凭证，款项由店主在线下完成划转。

## 验证

测试使用独立的、本地 PostgreSQL 数据库，并会清空测试库的业务表。

```sh
docker run -d --name liteshop-v3-test -p 127.0.0.1:54330:5432 \
  -e POSTGRES_PASSWORD=liteshop-test -e POSTGRES_DB=liteshop_test postgres:18-alpine
npm test
npx tsc --noEmit
npm run lint
PAYMENT_DRIVER=auto npm run build
```

覆盖真实 PostgreSQL 并发锁库存、LitePay 验签和通知重放、关单未确认、旧支付尝试迟到、混合订单、账户授权、售后退款上限、邮件重试和空库初始化。业务模块与数据库约束见 [交易架构](PLAN.md)。

## 发布、切换与恢复

GitHub CI 验证通过后，推送到 main 的提交会生成带完整提交号的 ARM64 镜像。Web 和 Worker 使用同一镜像，Worker 直接访问 PostgreSQL。Caddy 代理商店、LitePay、EFPay 和外部验证服务。每次生产切换均须获得当次明确部署指令，再运行 `./scripts/deploy.sh`。

生产 Compose 要求在服务器的 `.env` 中设置 `POSTGRES_PASSWORD`。已有数据库填写当前口令，新库可用 `openssl rand -hex 32` 生成。Web、Worker 和备份服务各自通过环境变量连接数据库。

3.0 使用独立的 `pgdata_v3` 卷及 `liteshop_v3` 数据库。迁移器会识别旧基线，拒绝将新版表结构写入旧订单库。首次启动后使用生产环境的 `ADMIN_USER` 和 `ADMIN_PASSWORD_HASH` 引导店主，重新填写和验证 LitePay、SMTP 等设置；开发种子仅用于本地演示。

部署脚本校验服务器配置指纹，备份当前数据库、Compose 配置和 Caddyfile。公网验收成功后，在 `backups/` 中保留 `BACKUP_KEEP` 组完整的发布前备份。首次切换前的备份占一组，失败重试期间也会保留，其余名额按时间保留最近的套件。首次真实收单前可切回原镜像及其配套卷。收单后须保留新库的订单、支付与交付记录，回退应用时使用兼容该库的镜像。

每日数据库备份独立保留 `BACKUP_KEEP` 份，每周恢复到临时库，核对订单明细、支付、SKU、卡密、交付、会员和售后记录数。可通过 `.env.offsite` 启用每日数据库备份的加密异地副本。本地轮转和异地同步按每日备份的时间戳文件名识别归档，像 `liteshop-manual.dump` 这样的手工恢复点会留在原处。本地备份或异地同步失败时每小时重试，成功后恢复每日运行。运行状态见 `/api/health`、`docker compose logs worker` 和 `backups/status.json`。
