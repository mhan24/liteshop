// Package web 托管内嵌的前台商城与运营后台两个 SPA。
package web

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"strings"
)

// AdminBasePlaceholder 是后台构建产物入口 HTML 中的占位符。
// 后台以固定占位符构建一次，启动时再替换成实际的 ADMIN_PATH，
// 因此同一份二进制可以挂在任意后台路径下。
const AdminBasePlaceholder = "__LS_ADMIN_BASE__"

const (
	cacheImmutable  = "public, max-age=31536000, immutable"
	cacheRevalidate = "no-cache"
	robotsNoIndex   = "noindex, nofollow"
)

// Handler 按路径把请求分发给两个 SPA。API 路由应在它之前匹配。
type Handler struct {
	adminPath string
	shop      *spa
	admin     *spa
}

type spa struct {
	files fs.FS
	index []byte
}

// New 从 dist（根目录含 shop/ 与 admin/）创建处理器。
// adminPath 必须已通过 config.ValidateAdminPath 校验。
func New(dist fs.FS, adminPath string) (*Handler, error) {
	shop, err := loadSPA(dist, "shop")
	if err != nil {
		return nil, err
	}
	admin, err := loadSPA(dist, "admin")
	if err != nil {
		return nil, err
	}
	if !bytes.Contains(admin.index, []byte(AdminBasePlaceholder)) {
		return nil, fmt.Errorf("admin/index.html 缺少 %s 占位符，后台无法挂载到 ADMIN_PATH", AdminBasePlaceholder)
	}
	admin.index = bytes.ReplaceAll(admin.index, []byte(AdminBasePlaceholder), []byte(adminPath))
	if bytes.Contains(shop.index, []byte(AdminBasePlaceholder)) {
		return nil, errors.New("shop/index.html 不应包含后台占位符")
	}
	return &Handler{adminPath: adminPath, shop: shop, admin: admin}, nil
}

func loadSPA(dist fs.FS, name string) (*spa, error) {
	files, err := fs.Sub(dist, name)
	if err != nil {
		return nil, err
	}
	index, err := fs.ReadFile(files, "index.html")
	if err != nil {
		return nil, fmt.Errorf("读取 %s/index.html: %w", name, err)
	}
	return &spa{files: files, index: index}, nil
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	path := r.URL.Path
	if path == h.adminPath || strings.HasPrefix(path, h.adminPath+"/") {
		w.Header().Set("X-Robots-Tag", robotsNoIndex)
		h.admin.serve(w, r, strings.TrimPrefix(strings.TrimPrefix(path, h.adminPath), "/"))
		return
	}
	h.shop.serve(w, r, strings.TrimPrefix(path, "/"))
}

// serve 处理 SPA 根目录下的相对路径 rel。
//   - assets/ 下是带内容哈希的文件：命中则长期缓存，未命中直接 404，
//     不回退入口页（否则旧版本页面会把 HTML 当脚本执行）。
//   - 其余真实存在的文件（favicon、主题脚本）每次重新校验。
//   - 其他路径一律交给前端路由，返回入口 HTML。
func (s *spa) serve(w http.ResponseWriter, r *http.Request, rel string) {
	if strings.HasPrefix(rel, "assets/") {
		if !s.isFile(rel) {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", cacheImmutable)
		http.ServeFileFS(w, r, s.files, rel)
		return
	}
	w.Header().Set("Cache-Control", cacheRevalidate)
	if rel != "" && rel != "index.html" && s.isFile(rel) {
		http.ServeFileFS(w, r, s.files, rel)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(s.index)
}

func (s *spa) isFile(rel string) bool {
	if !fs.ValidPath(rel) {
		return false
	}
	info, err := fs.Stat(s.files, rel)
	return err == nil && info.Mode().IsRegular()
}

// NotEmbedded 用于未带 fullstack 标签的开发构建。
func NotEmbedded() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "前端未嵌入此二进制：开发时请运行 make dev 使用 Vite，发布构建请使用 -tags fullstack。", http.StatusNotFound)
	})
}
