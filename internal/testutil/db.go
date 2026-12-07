// Package testutil 为集成测试提供隔离的 PostgreSQL 数据库与外部服务桩。
package testutil

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"liteshop/internal/db"
)

// EnvDatabaseURL 指向一个可以创建数据库的 PostgreSQL 18 实例。
// 未设置时集成测试会被跳过；CI 与 make test 都会设置它。
const EnvDatabaseURL = "TEST_DATABASE_URL"

var (
	templateOnce sync.Once
	templateName string
	templateErr  error
)

// NewDB 返回一个只属于当前测试的已迁移数据库，测试结束后自动删除。
//
// 每个测试进程先建一个跑完迁移的模板库，之后每个测试用
// CREATE DATABASE ... TEMPLATE 秒级克隆，测试之间互不可见，可以放心并行。
func NewDB(t testing.TB) *pgxpool.Pool {
	t.Helper()
	adminURL := os.Getenv(EnvDatabaseURL)
	if adminURL == "" {
		t.Skipf("未设置 %s，跳过需要 PostgreSQL 的集成测试", EnvDatabaseURL)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	templateOnce.Do(func() { templateName, templateErr = createTemplate(ctx, adminURL) })
	if templateErr != nil {
		t.Fatalf("准备测试模板库: %v", templateErr)
	}

	name := "ls_test_" + randomSuffix()
	if err := adminExec(ctx, adminURL, fmt.Sprintf(`CREATE DATABASE %s TEMPLATE %s`, pgx.Identifier{name}.Sanitize(), pgx.Identifier{templateName}.Sanitize())); err != nil {
		t.Fatalf("创建测试库: %v", err)
	}
	pool, err := db.Open(ctx, withDatabase(adminURL, name))
	if err != nil {
		t.Fatalf("连接测试库: %v", err)
	}
	t.Cleanup(func() {
		pool.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := adminExec(ctx, adminURL, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, pgx.Identifier{name}.Sanitize())); err != nil {
			t.Logf("删除测试库 %s: %v", name, err)
		}
	})
	return pool
}

// DropTemplate 删除当前进程的模板库；在 TestMain 结束时调用。
func DropTemplate() {
	if templateName == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = adminExec(ctx, os.Getenv(EnvDatabaseURL), fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, pgx.Identifier{templateName}.Sanitize()))
}

// Main 供需要数据库的测试包在 TestMain 中使用，负责清理模板库。
func Main(m *testing.M) {
	code := m.Run()
	DropTemplate()
	os.Exit(code)
}

func createTemplate(ctx context.Context, adminURL string) (string, error) {
	name := "ls_tmpl_" + randomSuffix()
	if err := adminExec(ctx, adminURL, `CREATE DATABASE `+pgx.Identifier{name}.Sanitize()); err != nil {
		return "", err
	}
	pool, err := db.Open(ctx, withDatabase(adminURL, name))
	if err != nil {
		return "", err
	}
	defer pool.Close() // 模板库有活动连接时无法被克隆
	if _, err := db.Migrate(ctx, pool); err != nil {
		return "", err
	}
	return name, nil
}

func adminExec(ctx context.Context, adminURL, sql string) error {
	conn, err := pgx.Connect(ctx, adminURL)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	_, err = conn.Exec(ctx, sql)
	return err
}

func withDatabase(rawURL, name string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		panic(err)
	}
	u.Path = "/" + name
	return u.String()
}

func randomSuffix() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		panic(err)
	}
	return hex.EncodeToString(buf)
}
