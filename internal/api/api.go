package api

import (
	"context"
	"encoding/json"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"liteshop/internal/service"
)

// handlers 持有各接口共用的依赖。
type handlers struct {
	svc     *service.Service
	cookies sessionCookies
}

// contractVersion 是接口契约自身的版本，与二进制版本号无关：
// 导出的 api/openapi.json 不会因为每次发版而变动，只有接口变化时才需要重新生成。
const contractVersion = "1"

func humaConfig() huma.Config {
	cfg := huma.DefaultConfig("LiteShop API", contractVersion)
	// 生产环境不对外提供文档与 schema 路由；契约通过 `liteshop openapi` 导出。
	cfg.OpenAPIPath, cfg.DocsPath, cfg.SchemasPath = "", "", ""
	// 去掉默认的 $schema 链接注入：响应体只包含契约里声明的字段。
	cfg.CreateHooks = nil
	cfg.Info.Description = "LiteShop 商城与后台接口。金额字段一律是整数「分」（USD）。"
	return cfg
}

// mount 把全部业务接口挂到 r 上。
func mount(r chi.Router, opts Options) {
	h := &handlers{svc: opts.Service, cookies: sessionCookies{secure: opts.SecureCookies}}
	r.Use(apiBase)

	r.Post("/api/webhooks/{channel}", h.webhook)

	r.Group(func(r chi.Router) {
		if h.svc != nil {
			r.Use(optionalBuyer(h.svc))
		}
		h.registerShop(humachi.New(r, humaConfig()))
	})

	// 登录接口在会话保护之外；其余后台接口都要求有效会话与 CSRF 令牌。
	r.Group(func(r chi.Router) {
		h.registerAdminLogin(humachi.New(r, humaConfig()))
	})
	r.Group(func(r chi.Router) {
		if h.svc != nil {
			r.Use(requireAdmin(h.svc))
		}
		h.registerAdmin(humachi.New(r, humaConfig()))
	})
}

// OpenAPI 返回完整的 OpenAPI 3.1 文档（JSON）。不需要数据库或任何配置。
func OpenAPI() ([]byte, error) {
	h := &handlers{}
	api := humachi.New(chi.NewRouter(), humaConfig())
	h.registerShop(api)
	h.registerAdminLogin(api)
	h.registerAdmin(api)
	return json.MarshalIndent(api.OpenAPI(), "", "  ")
}

// operation 构造一个接口声明。id 同时是生成的 TypeScript 客户端里的操作名。
func operation(method, path, id, summary, tag string) huma.Operation {
	return huma.Operation{Method: method, Path: path, OperationID: id, Summary: summary, Tags: []string{tag}}
}

// 常用的无内容输入输出。
type (
	empty struct{}

	// okBody 用于没有返回数据的写操作，让前端总能解析到 JSON。
	okBody struct {
		OK bool `json:"ok"`
	}
	okOutput struct {
		Body okBody
	}
)

func ok() *okOutput { return &okOutput{Body: okBody{OK: true}} }

// PageQuery 是分页参数。
type PageQuery struct {
	Page     int `query:"page" minimum:"1" default:"1" doc:"页码，从 1 开始"`
	PageSize int `query:"pageSize" minimum:"1" maximum:"200" doc:"每页条数，缺省由接口决定"`
}

func (p PageQuery) page() service.Page { return service.Page{Number: p.Page, Size: p.PageSize} }

// register 是 huma.Register 的薄封装，统一把 service 错误转成 Problem。
func register[I, O any](api huma.API, op huma.Operation, fn func(ctx context.Context, in *I) (*O, error)) {
	huma.Register(api, op, func(ctx context.Context, in *I) (*O, error) {
		out, err := fn(ctx, in)
		if err != nil {
			return nil, fail(ctx, err)
		}
		return out, nil
	})
}

const (
	tagShop     = "shop"
	tagAccount  = "shop-account"
	tagAdmin    = "admin"
	tagCatalog  = "admin-catalog"
	tagOrders   = "admin-orders"
	tagSupport  = "admin-support"
	tagSettings = "admin-settings"
)
