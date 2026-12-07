// liteshop 是 LiteShop 的单二进制入口。
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"liteshop/internal/api"
	"liteshop/internal/config"
	"liteshop/internal/crypto"
	"liteshop/internal/db"
	"liteshop/internal/jobs"
	"liteshop/internal/notify"
	"liteshop/internal/payment"
	"liteshop/internal/ratelimit"
	"liteshop/internal/service"
	"liteshop/internal/web"
	"liteshop/internal/worker"
)

// version 由发布构建通过 -ldflags "-X main.version=..." 注入。
var version = "v1.0.0-dev"

const usage = `LiteShop ` + "%s" + `

用法：liteshop <命令>

  serve        启动 HTTP 服务（API、Webhook、双 SPA；默认内嵌 Worker）
  worker       只运行后台任务（WORKER_MODE=external 时与 serve 分开部署）
  migrate      把数据库升级到最新 schema（可重复执行）
  seed         创建店主账号（读取 ADMIN_USER / ADMIN_PASSWORD；已有账号时不做任何事）
  openapi      向标准输出打印 OpenAPI 3.1 契约（不需要数据库）
  healthcheck  探测本机服务健康状态（供容器 HEALTHCHECK 使用）
  version      输出版本号
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintf(os.Stderr, usage, version)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var err error
	switch os.Args[1] {
	case "serve":
		err = serve(ctx)
	case "worker":
		err = runWorker(ctx)
	case "migrate":
		err = migrate(ctx)
	case "seed":
		err = seed(ctx)
	case "openapi":
		var spec []byte
		if spec, err = api.OpenAPI(); err == nil {
			_, err = os.Stdout.Write(append(spec, '\n'))
		}
	case "healthcheck":
		err = healthcheck(ctx)
	case "version", "--version", "-v":
		fmt.Println(version)
	case "help", "--help", "-h":
		fmt.Printf(usage, version)
	default:
		fmt.Fprintf(os.Stderr, "未知命令 %q\n\n"+usage, os.Args[1], version)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func newLogger(level string) *slog.Logger {
	var lv slog.Level
	if err := lv.UnmarshalText([]byte(level)); err != nil {
		lv = slog.LevelInfo
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: lv}))
}

func serve(ctx context.Context) error {
	cfg, err := config.Load(config.CmdServe, os.Getenv)
	if err != nil {
		return err
	}
	logger := newLogger(cfg.LogLevel)
	slog.SetDefault(logger)

	pool, err := openDatabase(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	svc, cleanup, err := newService(cfg, pool, logger)
	if err != nil {
		return err
	}
	defer cleanup()
	var runner *worker.Runner
	if cfg.WorkerMode == config.WorkerEmbedded {
		if runner, err = worker.New(pool, svc, logger, worker.Options{}); err != nil {
			return err
		}
		if err := runner.Start(ctx); err != nil {
			return fmt.Errorf("启动后台任务: %w", err)
		}
	}
	// 无论 HTTP 服务如何退出，都让在途任务收尾后再关连接池。
	defer func() {
		if runner != nil {
			if err := runner.Stop(); err != nil {
				logger.Error("后台任务停止失败", "error", err)
			}
		}
	}()

	spa := web.NotEmbedded()
	if dist, ok := web.Dist(); ok {
		handler, err := web.New(dist, cfg.AdminPath)
		if err != nil {
			return fmt.Errorf("加载内嵌前端: %w", err)
		}
		spa = handler
	} else {
		logger.Warn("此二进制未嵌入前端，仅提供 API（开发构建）")
	}

	server := &http.Server{
		Addr: cfg.ListenAddr,
		Handler: api.NewRouter(api.Options{
			AdminPath: cfg.AdminPath, SPA: spa, Health: pool.Ping, Service: svc,
			SecureCookies: cfg.SiteURL.Scheme == "https",
		}),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}

	listener, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("监听 %s: %w", cfg.ListenAddr, err)
	}
	logger.Info("LiteShop 已启动", "version", version, "addr", listener.Addr().String(), "admin_path", cfg.AdminPath, "payment_driver", cfg.PaymentDriver, "worker_mode", cfg.WorkerMode)

	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(listener) }()

	select {
	case err := <-serveErr:
		return err
	case <-ctx.Done():
	}

	logger.Info("收到停止信号，等待进行中的请求结束")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("优雅停机超时: %w", err)
	}
	if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// openDatabase 连接数据库并确认 schema 已是当前版本。
func openDatabase(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	pool, err := db.Open(ctx, databaseURL)
	if err != nil {
		return nil, err
	}
	// 在旧 schema 上运行会在请求时才暴露为零散的 SQL 错误，启动时就拒绝更清楚。
	if pending, err := db.Pending(ctx, pool); err != nil {
		pool.Close()
		return nil, fmt.Errorf("检查数据库迁移状态: %w", err)
	} else if pending {
		pool.Close()
		return nil, errors.New("数据库尚未升级到当前版本，请先运行 liteshop migrate")
	}
	return pool, nil
}

// newService 组装领域服务及其外部依赖；cleanup 释放发信连接。
func newService(cfg *config.Config, pool *pgxpool.Pool, logger *slog.Logger) (*service.Service, func(), error) {
	keys := make([]crypto.Key, len(cfg.EncryptionKeys))
	for i, k := range cfg.EncryptionKeys {
		keys[i] = crypto.Key{ID: k.ID, Secret: k.Key}
	}
	keyring, err := crypto.NewKeyring(keys)
	if err != nil {
		return nil, nil, fmt.Errorf("DATA_ENCRYPTION_KEYS: %w", err)
	}
	signer, err := crypto.NewSigner(cfg.SessionSecret)
	if err != nil {
		return nil, nil, fmt.Errorf("SESSION_SECRET: %w", err)
	}
	inserter, err := jobs.NewInserter(pool)
	if err != nil {
		return nil, nil, fmt.Errorf("创建任务队列客户端: %w", err)
	}
	// LitePay 适配器始终注册：即使当前驱动是 mock，历史 LitePay 订单的回调与撤单仍要能处理。
	adapters := map[payment.Channel]payment.Adapter{payment.ChannelLitePay: payment.NewLitePay()}
	if cfg.PaymentDriver == config.PaymentMock {
		adapters[payment.ChannelMock] = payment.NewMock()
	}
	// seed 不需要 SITE_URL 与 PAYMENT_DRIVER（它不生成对外链接，也不收款），
	// 此时用占位值满足服务的必填项。
	siteURL := "http://localhost"
	if cfg.SiteURL != nil {
		siteURL = cfg.SiteURL.String()
	}
	driver := payment.Channel(cfg.PaymentDriver)
	if driver == "" {
		driver = payment.ChannelLitePay
	}
	mailer := notify.NewMailer()
	svc, err := service.New(service.Deps{
		Pool: pool, Keyring: keyring, Signer: signer, River: inserter, Limiter: ratelimit.New(pool),
		Driver: driver, Adapters: adapters, SiteURL: siteURL,
		Mailer: mailer, Telegram: notify.NewTelegram(), Turnstile: notify.NewTurnstile(), Logger: logger,
	})
	if err != nil {
		return nil, nil, err
	}
	return svc, mailer.Close, nil
}

// runWorker 只运行后台任务，直到收到停止信号。
func runWorker(ctx context.Context) error {
	cfg, err := config.Load(config.CmdWorker, os.Getenv)
	if err != nil {
		return err
	}
	logger := newLogger(cfg.LogLevel)
	slog.SetDefault(logger)
	pool, err := openDatabase(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	svc, cleanup, err := newService(cfg, pool, logger)
	if err != nil {
		return err
	}
	defer cleanup()
	runner, err := worker.New(pool, svc, logger, worker.Options{})
	if err != nil {
		return err
	}
	if err := runner.Start(ctx); err != nil {
		return fmt.Errorf("启动后台任务: %w", err)
	}
	logger.Info("LiteShop Worker 已启动", "version", version)
	<-ctx.Done()
	logger.Info("收到停止信号，等待在途任务结束")
	return runner.Stop()
}

// seed 创建店主账号。密码只从环境变量读取，不出现在命令行参数里。
func seed(ctx context.Context) error {
	cfg, err := config.Load(config.CmdSeed, os.Getenv)
	if err != nil {
		return err
	}
	username, password := strings.TrimSpace(os.Getenv("ADMIN_USER")), os.Getenv("ADMIN_PASSWORD")
	if username == "" || password == "" {
		return errors.New("请通过环境变量 ADMIN_USER 与 ADMIN_PASSWORD 提供店主账号与密码")
	}
	pool, err := openDatabase(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	svc, cleanup, err := newService(cfg, pool, newLogger(cfg.LogLevel))
	if err != nil {
		return err
	}
	defer cleanup()
	created, err := svc.SeedOwner(ctx, username, password)
	if err != nil {
		return err
	}
	if created {
		fmt.Printf("已创建店主账号 %s\n", username)
	} else {
		fmt.Println("已存在运营账号，未做任何修改")
	}
	return nil
}

func migrate(ctx context.Context) error {
	cfg, err := config.Load(config.CmdMigrate, os.Getenv)
	if err != nil {
		return err
	}
	pool, err := db.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	result, err := db.Migrate(ctx, pool)
	if err != nil {
		return err
	}
	if len(result.Schema) == 0 && len(result.River) == 0 {
		fmt.Println("数据库已是最新版本")
		return nil
	}
	for _, name := range result.Schema {
		fmt.Println("已应用业务迁移", name)
	}
	if len(result.River) > 0 {
		fmt.Println("已应用队列迁移版本", result.River)
	}
	return nil
}

// healthcheck 请求本机 /api/health。distroless 镜像没有 shell 和 curl，
// 所以探针内置在二进制里。
func healthcheck(ctx context.Context) error {
	cfg, err := config.Load(config.CmdHealthcheck, os.Getenv)
	if err != nil {
		return err
	}
	host, port, err := net.SplitHostPort(cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("LISTEN_ADDR 无效: %w", err)
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+net.JoinHostPort(host, port)+"/api/health", nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return fmt.Errorf("健康检查失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("健康检查失败: HTTP %s", strings.TrimSpace(resp.Status))
	}
	return nil
}
