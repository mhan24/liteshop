<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## 界面规范

改 UI 前先读根目录 `DESIGN.md`（Signal 浅色与深色主题）。只用 `src/app/globals.css` 里的令牌类名，
不写十六进制颜色；一个视图一个信号青主按钮；钱、订单号、卡密等数据用 `data`（等宽）样式；
危险操作用 `variant="danger"` 并加 `confirmText` 二次确认。

## 发布流程（必须遵守）

**日常审计、修复、验证、提交和镜像构建均在本机完成。GitHub 推送和生产部署各自需要用户当次明确指令。**

1. 在本机运行 `npm test`、`npx tsc --noEmit` 和 `npm run lint`，更新审计报告并本地提交。
2. 用本机 Docker 运行 `./scripts/build-image.sh`，为指定提交构建 Linux ARM64 镜像。GitHub CI 负责验证代码。
3. 收到「推送和部署」时，推送本地提交，再从本机对同一提交运行 `./scripts/deploy.sh <提交号>`。只要求推送或只要求部署时，仅执行指令中明确要求的操作。

服务器接收本机导出的镜像，用 Docker Compose 运行。生产 `.env` 保存在服务器。

## 生产环境信息

- 部署凭证在 `.deploy.env`（**不入库**，见 `.deploy.env.example`）
- 服务器目录为 `/opt/liteshop`，每日归档和发布前备份均在 `/opt/liteshop/backups/`。
- 部署前脚本会自动校验 `.env` 指纹，防止覆盖生产配置


## 审计工作流程

每轮审计包含修复、补充回归测试、本地验证、更新审计报告及本地提交。推送和部署遵守上述发布流程。
