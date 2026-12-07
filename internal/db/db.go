// Package db 负责数据库连接与 schema 迁移。
package db

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivermigrate"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// RequiredMajorVersion 是 schema 依赖的 PostgreSQL 主版本。
const RequiredMajorVersion = 18

// Open 建立连接池并确认数据库可达。
func Open(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		// pgx 的解析错误可能带出连接串里的密码，不向上传递原文。
		return nil, errors.New("DATABASE_URL 无法解析")
	}
	cfg.MaxConnLifetime = time.Hour
	cfg.MaxConnIdleTime = 10 * time.Minute
	cfg.ConnConfig.ConnectTimeout = 10 * time.Second

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("创建数据库连接池: %w", err)
	}
	pingCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("连接数据库: %w", err)
	}
	return pool, nil
}

// MigrateResult 汇总一次迁移实际应用的版本。
type MigrateResult struct {
	Schema []string // 本次应用的业务迁移文件名
	River  []int    // 本次应用的 River 队列迁移版本
}

// Migrate 把业务 schema 与 River 队列表升级到最新版本，可重复执行。
func Migrate(ctx context.Context, pool *pgxpool.Pool) (*MigrateResult, error) {
	if err := checkServerVersion(ctx, pool); err != nil {
		return nil, err
	}

	migrations, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		return nil, err
	}
	sqlDB := stdlib.OpenDBFromPool(pool)
	defer sqlDB.Close()

	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrations)
	if err != nil {
		return nil, fmt.Errorf("加载迁移文件: %w", err)
	}
	applied, err := provider.Up(ctx)
	if err != nil {
		return nil, fmt.Errorf("应用业务迁移: %w", err)
	}
	result := &MigrateResult{}
	for _, m := range applied {
		result.Schema = append(result.Schema, m.Source.Path)
	}

	riverMigrator, err := rivermigrate.New(riverpgxv5.New(pool), nil)
	if err != nil {
		return nil, fmt.Errorf("初始化队列迁移: %w", err)
	}
	riverResult, err := riverMigrator.Migrate(ctx, rivermigrate.DirectionUp, nil)
	if err != nil {
		return nil, fmt.Errorf("应用队列迁移: %w", err)
	}
	for _, v := range riverResult.Versions {
		result.River = append(result.River, v.Version)
	}
	return result, nil
}

// Pending 报告是否还有未应用的业务迁移；serve 启动时用它拒绝在旧 schema 上运行。
func Pending(ctx context.Context, pool *pgxpool.Pool) (bool, error) {
	migrations, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		return false, err
	}
	sqlDB := stdlib.OpenDBFromPool(pool)
	defer sqlDB.Close()
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrations)
	if err != nil {
		return false, err
	}
	return provider.HasPending(ctx)
}

func checkServerVersion(ctx context.Context, pool *pgxpool.Pool) error {
	var num int
	if err := pool.QueryRow(ctx, "SELECT current_setting('server_version_num')::int").Scan(&num); err != nil {
		return fmt.Errorf("读取 PostgreSQL 版本: %w", err)
	}
	if major := num / 10000; major < RequiredMajorVersion {
		return fmt.Errorf("需要 PostgreSQL %d 或更高版本，当前是 %d", RequiredMajorVersion, major)
	}
	return nil
}
