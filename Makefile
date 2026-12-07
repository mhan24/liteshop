BINARY  := liteshop
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo v1.0.0-dev)
LDFLAGS := -s -w -X main.version=$(VERSION)

# 集成测试需要一个可创建数据库的 PostgreSQL 18；未设置时相关测试会被跳过。
#   make test-db 会在本机 Docker 里启动一个临时实例并打印对应的连接串。
TEST_DATABASE_URL ?=
TEST_PG_NAME      := liteshop-v1-pg
TEST_PG_PORT      := 55432

.PHONY: help dev dev-api dev-shop dev-admin gen web-install web build test test-go test-web lint tidy clean test-db test-db-stop e2e

help:
	@printf '%s\n' \
		'make dev        查看本地开发的三个进程如何启动' \
		'make gen        重新生成 sqlc 代码、OpenAPI 契约与前端类型' \
		'make web        构建两个前端 SPA 到 internal/web/dist' \
		'make build      构建内嵌前端的单二进制 bin/$(BINARY)' \
		'make test       运行 Go 与前端测试' \
		'make test-db    启动集成测试用的临时 PostgreSQL 18' \
		'make e2e        浏览器冒烟测试（需要 make test-db 与 npx playwright install chromium）' \
		'make lint       gofmt 检查、go vet 与前端类型检查'

dev:
	@printf '%s\n' \
		'本地开发需要三个终端：' \
		'  make dev-api     Go API（:8080，读取 .env）' \
		'  make dev-shop    商城前台 Vite（http://localhost:5173）' \
		'  make dev-admin   运营后台 Vite（http://localhost:5174/admin/）'

dev-api:
	@set -a; [ ! -f .env ] || . ./.env; set +a; go run ./cmd/liteshop serve

dev-shop: web-install
	npm --prefix web run dev:shop

dev-admin: web-install
	npm --prefix web run dev:admin

gen:
	go tool sqlc generate
	go run ./cmd/liteshop openapi > api/openapi.json
	cd web && npm run gen:api

web-install:
	@test -d web/node_modules || npm --prefix web ci --no-audit --no-fund

web: web-install
	npm --prefix web run build

build: web
	CGO_ENABLED=0 go build -tags fullstack -trimpath -ldflags '$(LDFLAGS)' -o bin/$(BINARY) ./cmd/liteshop

test: test-go test-web

test-go:
	@[ -n "$(TEST_DATABASE_URL)" ] || echo '提示：未设置 TEST_DATABASE_URL，需要 PostgreSQL 的集成测试将被跳过（见 make test-db）'
	TEST_DATABASE_URL='$(TEST_DATABASE_URL)' go test ./cmd/... ./internal/...

test-db:
	@docker inspect $(TEST_PG_NAME) >/dev/null 2>&1 || docker run -d --name $(TEST_PG_NAME) \
		-e POSTGRES_USER=liteshop -e POSTGRES_PASSWORD=liteshop -e POSTGRES_DB=liteshop \
		-p 127.0.0.1:$(TEST_PG_PORT):5432 postgres:18-alpine >/dev/null
	@docker start $(TEST_PG_NAME) >/dev/null
	@echo "export TEST_DATABASE_URL='postgres://liteshop:liteshop@127.0.0.1:$(TEST_PG_PORT)/postgres?sslmode=disable'"

test-db-stop:
	-docker rm -f $(TEST_PG_NAME)

# 浏览器冒烟测试：对着内嵌前端的二进制与一个全新的数据库运行。
e2e: build
	docker exec $(TEST_PG_NAME) psql -q -U liteshop -d postgres \
		-c 'DROP DATABASE IF EXISTS liteshop_e2e WITH (FORCE)' -c 'CREATE DATABASE liteshop_e2e'
	E2E_DATABASE_URL='postgres://liteshop:liteshop@127.0.0.1:$(TEST_PG_PORT)/liteshop_e2e?sslmode=disable' npm --prefix web run e2e

test-web: web-install
	npm --prefix web test

lint: web-install
	@unformatted="$$(gofmt -l cmd internal)"; if [ -n "$$unformatted" ]; then echo "需要 gofmt："; echo "$$unformatted"; exit 1; fi
	go vet ./cmd/... ./internal/...
	npm --prefix web run typecheck

tidy:
	go mod tidy

clean:
	rm -rf bin internal/web/dist
