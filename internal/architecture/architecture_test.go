// Package architecture 用 Go AST 守住分层 import 红线。
//
// 规则只有在被测试强制执行时才不会随迭代腐化；新增一层时在 rules 里补一条。
package architecture

import (
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const module = "liteshop"

// rule 禁止 pkg（internal/ 下的目录前缀）导入匹配 forbidden 前缀的包。
type rule struct {
	pkg       string
	forbidden []string
	reason    string
}

var rules = []rule{
	{
		pkg: "internal/domain",
		forbidden: []string{
			"github.com/jackc/pgx", "github.com/go-chi/chi", "github.com/danielgtaylor/huma",
			"github.com/riverqueue/river", "net/http", module + "/internal/",
		},
		reason: "domain 只放状态机、金额与错误码等纯值对象，零框架依赖",
	},
	{
		pkg: "internal/api",
		forbidden: []string{
			module + "/internal/db", "github.com/jackc/pgx", "database/sql",
		},
		reason: "api 不直接访问数据库或开启事务，所有读写经由 internal/service",
	},
	{
		pkg: "internal/service",
		forbidden: []string{
			"github.com/go-chi/chi", "github.com/danielgtaylor/huma", "net/http", module + "/internal/api",
		},
		reason: "service 只接收纯值对象上下文（Actor、ClientIP），不感知 HTTP",
	},
	{
		pkg:       "internal/crypto",
		forbidden: []string{module + "/internal/"},
		reason:    "crypto 是叶子包",
	},
}

func TestLayerImports(t *testing.T) {
	root := repoRoot(t)
	internalDir := filepath.Join(root, "internal")
	fset := token.NewFileSet()

	err := filepath.WalkDir(internalDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		rel = filepath.ToSlash(rel)
		pkgDir := filepath.ToSlash(filepath.Dir(rel))
		isTest := strings.HasSuffix(path, "_test.go")

		file, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, r := range rules {
			if pkgDir != r.pkg && !strings.HasPrefix(pkgDir, r.pkg+"/") {
				continue
			}
			for _, imp := range file.Imports {
				importPath, _ := strconv.Unquote(imp.Path.Value)
				// 测试可以借助 testutil 与 httptest 搭环境，不影响生产依赖方向。
				if isTest && (importPath == module+"/internal/testutil" || strings.HasPrefix(importPath, "net/http")) {
					continue
				}
				// 同一层内部的子包互相引用不算越层。
				if strings.HasPrefix(importPath, module+"/"+r.pkg) {
					continue
				}
				for _, bad := range r.forbidden {
					if importPath == strings.TrimSuffix(bad, "/") || strings.HasPrefix(importPath, bad) {
						t.Errorf("%s 导入了 %s：%s", rel, importPath, r.reason)
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("找不到 go.mod")
		}
		dir = parent
	}
}
