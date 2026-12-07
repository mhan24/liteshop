# syntax=docker/dockerfile:1

# 三阶段构建。前两个阶段固定跑在构建机的原生架构上（$BUILDPLATFORM），
# 多架构镜像靠 Go 交叉编译得到，不需要 QEMU 模拟整条工具链。

# ---- 1. 前端：两个 SPA 构建到 internal/web/dist ----
FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
COPY web/packages/shared/package.json packages/shared/
COPY web/shop/package.json shop/
COPY web/admin/package.json admin/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---- 2. Go：内嵌前端的静态二进制 ----
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY cmd/ cmd/
COPY internal/ internal/
COPY --from=web /src/internal/web/dist/ internal/web/dist/
ARG TARGETOS TARGETARCH
ARG VERSION=v1.0.0-dev
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -tags fullstack -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/liteshop ./cmd/liteshop

# ---- 3. 运行：distroless，无 shell、非 root ----
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/liteshop /liteshop
ENV LISTEN_ADDR=:8080
EXPOSE 8080
# 镜像里没有 curl，探针内置在二进制里。
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 CMD ["/liteshop", "healthcheck"]
ENTRYPOINT ["/liteshop"]
CMD ["serve"]
