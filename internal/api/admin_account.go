package api

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"liteshop/internal/domain"
)

type adminSessionDTO struct {
	Username  string `json:"username"`
	Role      string `json:"role" enum:"owner,operator"`
	CSRFToken string `json:"csrfToken" doc:"写操作需在 X-CSRF-Token 头里带上它"`
}

type adminSessionOutput struct {
	SetCookie []http.Cookie `header:"Set-Cookie"`
	Body      adminSessionDTO
}

func (h *handlers) adminSession(token string, a domain.Actor) *adminSessionOutput {
	return &adminSessionOutput{
		SetCookie: []http.Cookie{h.cookies.admin(token)},
		Body:      adminSessionDTO{Username: a.Username, Role: string(a.Role), CSRFToken: h.svc.AdminCSRFToken(token)},
	}
}

// registerAdminLogin 注册不需要会话的后台接口。
func (h *handlers) registerAdminLogin(api huma.API) {
	register(api, operation(http.MethodPost, "/api/admin/login", "loginAdmin", "运营登录", tagAdmin),
		func(ctx context.Context, in *struct {
			Body struct {
				Username string `json:"username"`
				Password string `json:"password"`
			}
		}) (*adminSessionOutput, error) {
			token, a, err := h.svc.LoginAdmin(ctx, in.Body.Username, in.Body.Password, clientIP(ctx))
			if err != nil {
				return nil, err
			}
			return h.adminSession(token, a), nil
		})
}

type adminAccountDTO struct {
	ID        int32     `json:"id"`
	Username  string    `json:"username"`
	Role      string    `json:"role" enum:"owner,operator"`
	CreatedAt time.Time `json:"createdAt"`
}

func (h *handlers) registerAdminAccount(api huma.API) {
	register(api, operation(http.MethodGet, "/api/admin/session", "getAdminSession", "当前运营会话", tagAdmin),
		func(ctx context.Context, _ *empty) (*struct{ Body adminSessionDTO }, error) {
			a := actor(ctx)
			return &struct{ Body adminSessionDTO }{adminSessionDTO{
				Username: a.Username, Role: string(a.Role), CSRFToken: h.svc.AdminCSRFToken(adminToken(ctx)),
			}}, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/logout", "logoutAdmin", "退出登录", tagAdmin),
		func(ctx context.Context, _ *empty) (*struct {
			SetCookie []http.Cookie `header:"Set-Cookie"`
			Body      okBody
		}, error) {
			if err := h.svc.LogoutAdmin(ctx, adminToken(ctx)); err != nil {
				return nil, err
			}
			return &struct {
				SetCookie []http.Cookie `header:"Set-Cookie"`
				Body      okBody
			}{SetCookie: []http.Cookie{h.cookies.clearAdmin()}, Body: okBody{OK: true}}, nil
		})

	register(api, operation(http.MethodPut, "/api/admin/credentials", "changeAdminCredentials", "修改自己的账号与密码", tagAdmin),
		func(ctx context.Context, in *struct {
			Body struct {
				CurrentPassword string `json:"currentPassword"`
				Username        string `json:"username"`
				Password        string `json:"password" doc:"新密码，12–128 位"`
			}
		}) (*adminSessionOutput, error) {
			token, a, err := h.svc.ChangeAdminCredentials(ctx, actor(ctx), in.Body.CurrentPassword, in.Body.Username, in.Body.Password)
			if err != nil {
				return nil, err
			}
			return h.adminSession(token, a), nil
		})

	type operatorsOutput struct {
		Body struct {
			Items []adminAccountDTO `json:"items"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/operators", "listOperators", "运营账号列表（店主）", tagAdmin),
		func(ctx context.Context, _ *empty) (*operatorsOutput, error) {
			rows, err := h.svc.ListAdminAccounts(ctx, actor(ctx))
			if err != nil {
				return nil, err
			}
			out := &operatorsOutput{}
			out.Body.Items = make([]adminAccountDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, adminAccountDTO{ID: r.ID, Username: r.Username, Role: string(r.Role), CreatedAt: r.CreatedAt})
			}
			return out, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/operators", "createOperator", "新建操作员（店主）", tagAdmin),
		func(ctx context.Context, in *struct {
			Body struct {
				Username string `json:"username"`
			}
		}) (*struct {
			Body struct {
				Account  adminAccountDTO `json:"account"`
				Password string          `json:"password" doc:"初始密码，只显示这一次"`
			}
		}, error) {
			account, password, err := h.svc.CreateOperator(ctx, actor(ctx), in.Body.Username)
			if err != nil {
				return nil, err
			}
			out := &struct {
				Body struct {
					Account  adminAccountDTO `json:"account"`
					Password string          `json:"password" doc:"初始密码，只显示这一次"`
				}
			}{}
			out.Body.Account = adminAccountDTO{ID: account.ID, Username: account.Username, Role: string(account.Role), CreatedAt: account.CreatedAt}
			out.Body.Password = password
			return out, nil
		})

	register(api, operation(http.MethodDelete, "/api/admin/operators/{id}", "revokeOperator", "撤销操作员（店主）", tagAdmin),
		func(ctx context.Context, in *struct {
			ID int32 `path:"id"`
		}) (*okOutput, error) {
			return ok(), h.svc.RevokeOperator(ctx, actor(ctx), in.ID)
		})
}

// registerAdmin 注册全部需要会话的后台接口。
func (h *handlers) registerAdmin(api huma.API) {
	h.registerAdminAccount(api)
	h.registerAdminOrders(api)
	h.registerAdminSupport(api)
	h.registerAdminCatalog(api)
	h.registerAdminInventory(api)
	h.registerAdminSettings(api)
}
