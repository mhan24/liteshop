package web

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func testDist() fstest.MapFS {
	return fstest.MapFS{
		"shop/index.html":           {Data: []byte(`<html><script src="/assets/shop-abc.js"></script>shop</html>`)},
		"shop/assets/shop-abc.js":   {Data: []byte(`console.log("shop")`)},
		"shop/theme-init.js":        {Data: []byte(`/* theme */`)},
		"admin/index.html":          {Data: []byte(`<html><meta name="ls-admin-base" content="__LS_ADMIN_BASE__"><script src="__LS_ADMIN_BASE__/assets/admin-xyz.js"></script>admin</html>`)},
		"admin/assets/admin-xyz.js": {Data: []byte(`console.log("admin")`)},
	}
}

func get(t *testing.T, h http.Handler, method, path string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	return rec
}

func TestAdminBaseIsReplacedForAnyAdminPath(t *testing.T) {
	for _, adminPath := range []string{"/admin", "/ops/console-7"} {
		h, err := New(testDist(), adminPath)
		if err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{adminPath, adminPath + "/", adminPath + "/orders/LS123", adminPath + "/index.html"} {
			rec := get(t, h, http.MethodGet, path)
			body := rec.Body.String()
			if rec.Code != 200 || !strings.Contains(body, `content="`+adminPath+`"`) || !strings.Contains(body, `src="`+adminPath+`/assets/admin-xyz.js"`) {
				t.Errorf("%s: 后台入口未按 %s 替换: %d %s", path, adminPath, rec.Code, body)
			}
			if strings.Contains(body, AdminBasePlaceholder) {
				t.Errorf("%s: 占位符残留", path)
			}
			if got := rec.Header().Get("X-Robots-Tag"); got != "noindex, nofollow" {
				t.Errorf("%s: X-Robots-Tag = %q", path, got)
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
				t.Errorf("%s: Cache-Control = %q", path, got)
			}
		}
		rec := get(t, h, http.MethodGet, adminPath+"/assets/admin-xyz.js")
		if rec.Code != 200 || rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" || rec.Header().Get("X-Robots-Tag") == "" {
			t.Errorf("后台静态资源响应不符: %d %v", rec.Code, rec.Header())
		}
	}
}

func TestShopRoutes(t *testing.T) {
	h, err := New(testDist(), "/admin")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/", "/products/vip", "/pay/LS1", "/administrator", "/index.html"} {
		rec := get(t, h, http.MethodGet, path)
		if rec.Code != 200 || !strings.HasSuffix(rec.Body.String(), "shop</html>") {
			t.Errorf("%s 应返回商城入口: %d %s", path, rec.Code, rec.Body)
		}
		if rec.Header().Get("X-Robots-Tag") != "" || rec.Header().Get("Cache-Control") != "no-cache" {
			t.Errorf("%s 响应头不符: %v", path, rec.Header())
		}
	}
	rec := get(t, h, http.MethodGet, "/assets/shop-abc.js")
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" || !strings.Contains(rec.Header().Get("Content-Type"), "javascript") {
		t.Errorf("商城静态资源响应不符: %d %v", rec.Code, rec.Header())
	}
	rec = get(t, h, http.MethodGet, "/theme-init.js")
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-cache" || rec.Body.String() != "/* theme */" {
		t.Errorf("根目录文件应每次重新校验: %d %v", rec.Code, rec.Header())
	}
}

func TestMissingAssetsNeverFallBackToIndex(t *testing.T) {
	h, _ := New(testDist(), "/admin")
	for _, path := range []string{"/assets/old-hash.js", "/admin/assets/old-hash.js", "/assets/", "/assets/../index.html"} {
		if rec := get(t, h, http.MethodGet, path); rec.Code != 404 {
			t.Errorf("%s 应为 404，得到 %d", path, rec.Code)
		}
	}
}

func TestOnlyReadMethods(t *testing.T) {
	h, _ := New(testDist(), "/admin")
	if rec := get(t, h, http.MethodPost, "/"); rec.Code != 405 {
		t.Errorf("POST 应为 405，得到 %d", rec.Code)
	}
	rec := get(t, h, http.MethodHead, "/admin")
	if rec.Code != 200 || rec.Body.Len() != 0 {
		t.Errorf("HEAD 应无响应体: %d", rec.Code)
	}
}

func TestNewRejectsBrokenBuilds(t *testing.T) {
	dist := testDist()
	dist["admin/index.html"] = &fstest.MapFile{Data: []byte(`<html>admin</html>`)}
	if _, err := New(dist, "/admin"); err == nil {
		t.Error("后台入口缺少占位符时应当启动失败")
	}
	dist = testDist()
	delete(dist, "shop/index.html")
	if _, err := New(dist, "/admin"); err == nil {
		t.Error("缺少商城入口时应当启动失败")
	}
}
