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

测试使用本机 PostgreSQL 的 `liteshop_test` 数据库，并会清空其中的业务表。默认端口为 54330。并行验证时可启动另一份测试数据库，将其宿主机端口通过 `LITESHOP_TEST_PORT` 传给 `npm test`。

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

发布机使用本机 Docker、Buildx 和 Git，发布后的 HTTP 验收使用 Node.js 24。服务器使用 Docker Engine 和 Compose 运行商城。Web、Worker 与数据库迁移共用一个 Linux ARM64 应用镜像。PostgreSQL、Caddy 和 rclone 使用各自的官方镜像。Caddy 同时为已有的 LitePay、EFPay 和外部验证服务提供反向代理。

### 在本机构建

在仓库根目录运行以下命令。构建输入来自指定的 Git 提交，默认取本地 `HEAD`。产物留在本机 Docker，标签为 `liteshop:<完整提交号>`。有多个 Docker context 时，用 `DOCKER_CONTEXT` 选择连接本机 Unix socket 的 context。同一镜像可用于不同站点，站点地址和凭据在运行时从服务器配置读取。

```sh
./scripts/build-image.sh
# 需要离线交付时，第二个参数指定压缩镜像文件
mkdir -p dist
./scripts/build-image.sh HEAD "dist/liteshop-$(git rev-parse HEAD)-linux-arm64.tar.gz"
```

### 更新已在运行的商城

在发布机按 `.deploy.env.example` 配置连接信息。日常审计和提交留在本机。收到当次「推送和部署」指令后，执行下列命令。GitHub CI 运行代码和编排验证。

```sh
SHA=$(git rev-parse HEAD) &&
  git push origin "$SHA:refs/heads/main" &&
  ./scripts/deploy.sh "$SHA"
```

部署脚本从本机导出目标镜像，传到服务器后校验归档的 SHA-256，装载并核对提交号和架构，再核对目标容器实际使用的站点地址，执行迁移预检、发布前备份和 Compose 切换。服务器只需应用镜像、`docker-compose.yml`、`Caddyfile`、`ops/` 和运行配置。公网健康检查通过后才登记版本。

若服务器上的 Compose 覆盖文件改变了服务定义，需先核对并将要保留的设置纳入发布编排。切换后到公网验收结束前，若有服务容器被替换，重新执行同一提交的部署以核对运行实例。

已有商城可直接升级。回退时也会检查目标提交的 Compose 和数据库迁移历史。需要恢复本次改造前的业务代码时，将该代码与纯镜像 Compose 一起提交，在本机构建，并确认目标迁移清单包含数据库已应用的全部记录。

### 首次安装

在全新的 ARM64 主机，将同一提交的 `docker-compose.yml`、`Caddyfile`、`ops/` 及导出的镜像放入 `/opt/liteshop`，按 `.env.example` 在服务器配置 `.env`。先确认 Caddy 使用的 `liteshop_default` 网络存在，并将独立部署的 LitePay 接入该网络。仅需启动商城 Web 和 Worker 时可只启动 `app worker`。在目标目录执行以下命令，`SHA` 填构建镜像的完整提交号。

```sh
docker load --input "liteshop-$SHA-linux-arm64.tar.gz"
docker tag "liteshop:$SHA" liteshop:latest
docker compose up -d --no-build --wait
```

生产 Compose 要求在服务器的 `.env` 中设置 `POSTGRES_PASSWORD`。已有数据库填写当前口令，新库可用 `openssl rand -hex 32` 生成。Web、Worker 和备份服务各自通过环境变量连接数据库。

3.0 使用独立的 `pgdata_v3` 卷及 `liteshop_v3` 数据库。迁移器会识别旧基线，拒绝将新版表结构写入旧订单库。首次启动后使用生产环境的 `ADMIN_USER` 和 `ADMIN_PASSWORD_HASH` 引导店主，重新填写和验证 LitePay、SMTP 等设置；开发种子仅用于本地演示。

部署脚本校验服务器配置指纹，备份当前数据库、Compose 配置和 Caddyfile。公网验收成功后，在 `backups/` 中保留 `BACKUP_KEEP` 组完整的发布前备份。首次切换前的备份占一组，失败重试期间也会保留，其余名额按时间保留最近的套件。首次真实收单前可切回原镜像及其配套卷。收单后须保留新库的订单、支付与交付记录，回退应用时使用兼容该库的镜像。

每日备份在导出快照内核对全部商城表，以及每条迁移的顺序、哈希和时间戳。通过校验的归档独立保留 `BACKUP_KEEP` 份。周日恢复到临时库，逐表比对同一快照的行数。到期的演练会持续重试至成功。新增迁移时须同步更新 `ops/backup.sh` 的迁移摘要，测试按仓库内的迁移文件核验该值。可通过 `.env.offsite` 启用每日数据库备份的加密异地副本。本地轮转和异地同步按每日备份的时间戳文件名识别归档，像 `liteshop-manual.dump` 这样的手工恢复点会留在原处。本地备份或异地同步失败时每小时重试，成功后恢复每日运行。运行状态见 `/api/health`、`docker compose logs worker` 和 `backups/status.json`。
