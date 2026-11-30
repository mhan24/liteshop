# 多阶段构建：deps → builder → runner（standalone，非 root 运行）
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS builder
COPY . .
# 构建只用占位值，对外地址与商城凭据在容器启动时提供。
RUN AUTH_SECRET=build-placeholder-secret-0123456789abcdef \
    DATABASE_URL=postgres://build@127.0.0.1:1/build npm run build

FROM node:24-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV TZ=Asia/Shanghai

COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/scripts/db/migrate.mjs ./scripts/db/migrate.mjs
COPY --from=builder /app/scripts/check-health.mjs ./scripts/check-health.mjs
COPY --from=builder /app/src/lib/bounded-body.ts ./src/lib/bounded-body.ts
# standalone 的 node_modules 由依赖追踪生成（drizzle-orm 被 Turbopack 打包进 chunk，
# 但启动迁移脚本 scripts/db/migrate.mjs 需要完整包，从 builder 补拷）
COPY --from=builder /app/node_modules/drizzle-orm ./node_modules/drizzle-orm

USER node

EXPOSE 3000

# 启动前执行版本化迁移（幂等），随后运行应用
CMD ["sh", "-c", "node scripts/db/migrate.mjs && exec node server.js"]
