package api

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"liteshop/internal/domain"
	"liteshop/internal/service"
)

type categoryDTO struct {
	ID          int32  `json:"id"`
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description"`
	SortOrder   int    `json:"sortOrder"`
	Version     int32  `json:"version"`
}

type CategoryBody struct {
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	SortOrder   int    `json:"sortOrder,omitempty"`
}

func (b CategoryBody) input() service.CategoryInput {
	return service.CategoryInput{Slug: b.Slug, Name: b.Name, Description: b.Description, SortOrder: b.SortOrder}
}

func toCategoryDTO(c service.Category) categoryDTO {
	return categoryDTO{ID: c.ID, Slug: c.Slug, Name: c.Name, Description: c.Description, SortOrder: c.SortOrder, Version: c.Version}
}

type adminProductDTO struct {
	ID            int32  `json:"id"`
	CategoryID    *int32 `json:"categoryId,omitempty"`
	CategoryName  string `json:"categoryName,omitempty"`
	Slug          string `json:"slug"`
	Name          string `json:"name"`
	Description   string `json:"description"`
	Status        string `json:"status" enum:"on,off"`
	ImageURL      string `json:"imageUrl,omitempty"`
	SortOrder     int    `json:"sortOrder"`
	Version       int32  `json:"version"`
	SkuCount      int    `json:"skuCount"`
	MinPriceCents int64  `json:"minPriceCents" doc:"最低规格价；没有规格时为 0"`
}

type adminSkuDTO struct {
	ID          int32    `json:"id"`
	ProductID   int32    `json:"productId"`
	Code        string   `json:"code"`
	Name        string   `json:"name"`
	PriceCents  int64    `json:"priceCents"`
	Status      string   `json:"status" enum:"on,off"`
	Fulfillment string   `json:"fulfillment" enum:"auto,manual"`
	Stock       int      `json:"stock" doc:"可售数量：自动规格为可用卡密数，人工规格为人工库存"`
	InputFields []string `json:"inputFields"`
	SortOrder   int      `json:"sortOrder"`
	Version     int32    `json:"version"`
}

type ProductBody struct {
	CategoryID  *int32 `json:"categoryId,omitempty"`
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Status      string `json:"status" enum:"on,off"`
	ImageURL    string `json:"imageUrl,omitempty"`
	SortOrder   int    `json:"sortOrder,omitempty"`
}

func (b ProductBody) input() service.ProductInput {
	return service.ProductInput{
		CategoryID: b.CategoryID, Slug: b.Slug, Name: b.Name, Description: b.Description, Status: b.Status,
		ImageURL: b.ImageURL, SortOrder: b.SortOrder,
	}
}

type SkuBody struct {
	Code        string   `json:"code"`
	Name        string   `json:"name"`
	PriceCents  int64    `json:"priceCents"`
	Status      string   `json:"status" enum:"on,off"`
	InputFields []string `json:"inputFields,omitempty" doc:"人工交付规格要求买家填写的资料字段"`
	SortOrder   int      `json:"sortOrder,omitempty"`
}

func (b SkuBody) input() service.SkuInput {
	return service.SkuInput{
		Code: b.Code, Name: b.Name, Price: domain.Cents(b.PriceCents), Status: b.Status,
		InputFields: b.InputFields, SortOrder: b.SortOrder,
	}
}

func toAdminProductDTO(p service.AdminProduct) adminProductDTO {
	return adminProductDTO{
		ID: p.ID, CategoryID: p.CategoryID, CategoryName: p.CategoryName, Slug: p.Slug, Name: p.Name,
		Description: p.Description, Status: p.Status, ImageURL: p.ImageURL, SortOrder: p.SortOrder, Version: p.Version,
		SkuCount: p.SkuCount, MinPriceCents: int64(p.MinPrice),
	}
}

func toAdminSkuDTO(s service.AdminSku) adminSkuDTO {
	return adminSkuDTO{
		ID: s.ID, ProductID: s.ProductID, Code: s.Code, Name: s.Name, PriceCents: int64(s.Price), Status: s.Status,
		Fulfillment: string(s.Fulfillment), Stock: s.Stock, InputFields: s.InputFields, SortOrder: s.SortOrder, Version: s.Version,
	}
}

// VersionQuery 携带删除操作的乐观锁版本。
type VersionQuery struct {
	Version int32 `query:"version" required:"true" doc:"读取时拿到的版本号"`
}

func (h *handlers) registerAdminCatalog(api huma.API) {
	// ---- 分类 ----
	type categoriesOutput struct {
		Body struct {
			Items []categoryDTO `json:"items"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/categories", "listCategories", "分类列表", tagCatalog),
		func(ctx context.Context, _ *empty) (*categoriesOutput, error) {
			rows, err := h.svc.ListCategories(ctx)
			if err != nil {
				return nil, err
			}
			out := &categoriesOutput{}
			out.Body.Items = make([]categoryDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, toCategoryDTO(r))
			}
			return out, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/categories", "createCategory", "新建分类", tagCatalog),
		func(ctx context.Context, in *struct{ Body CategoryBody }) (*struct{ Body categoryDTO }, error) {
			c, err := h.svc.CreateCategory(ctx, actor(ctx), in.Body.input())
			if err != nil {
				return nil, err
			}
			return &struct{ Body categoryDTO }{toCategoryDTO(c)}, nil
		})

	register(api, operation(http.MethodPut, "/api/admin/categories/{id}", "updateCategory", "修改分类", tagCatalog),
		func(ctx context.Context, in *struct {
			ID   int32 `path:"id"`
			Body struct {
				CategoryBody
				Version int32 `json:"version"`
			}
		}) (*struct{ Body categoryDTO }, error) {
			c, err := h.svc.UpdateCategory(ctx, actor(ctx), in.ID, in.Body.Version, in.Body.input())
			if err != nil {
				return nil, err
			}
			return &struct{ Body categoryDTO }{toCategoryDTO(c)}, nil
		})

	register(api, operation(http.MethodDelete, "/api/admin/categories/{id}", "deleteCategory", "删除分类（其下商品变为未分类）", tagCatalog),
		func(ctx context.Context, in *struct {
			ID int32 `path:"id"`
			VersionQuery
		}) (*okOutput, error) {
			return ok(), h.svc.DeleteCategory(ctx, actor(ctx), in.ID, in.Version)
		})

	// ---- 商品 ----
	type productsOutput struct {
		Body struct {
			Items []adminProductDTO `json:"items"`
			Total int               `json:"total"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/products", "listProducts", "商品列表", tagCatalog),
		func(ctx context.Context, in *struct {
			PageQuery
			CategoryID int32  `query:"categoryId" doc:"按分类筛选；0 表示不限"`
			Status     string `query:"status" enum:"on,off"`
			Keyword    string `query:"q" maxLength:"100"`
		}) (*productsOutput, error) {
			filter := service.ProductFilter{Status: in.Status, Keyword: in.Keyword}
			if in.CategoryID > 0 {
				filter.CategoryID = &in.CategoryID
			}
			rows, total, err := h.svc.ListAdminProducts(ctx, filter, in.page())
			if err != nil {
				return nil, err
			}
			out := &productsOutput{}
			out.Body.Total = total
			out.Body.Items = make([]adminProductDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, toAdminProductDTO(r))
			}
			return out, nil
		})

	type productDetail struct {
		Body struct {
			Product adminProductDTO `json:"product"`
			Skus    []adminSkuDTO   `json:"skus"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/products/{id}", "getProduct", "商品详情（含规格）", tagCatalog),
		func(ctx context.Context, in *struct {
			ID int32 `path:"id"`
		}) (*productDetail, error) {
			p, skus, err := h.svc.GetAdminProduct(ctx, in.ID)
			if err != nil {
				return nil, err
			}
			out := &productDetail{}
			out.Body.Product = toAdminProductDTO(p)
			out.Body.Skus = make([]adminSkuDTO, 0, len(skus))
			for _, s := range skus {
				out.Body.Skus = append(out.Body.Skus, toAdminSkuDTO(s))
			}
			return out, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/products", "createProduct", "新建商品", tagCatalog),
		func(ctx context.Context, in *struct{ Body ProductBody }) (*struct{ Body adminProductDTO }, error) {
			p, err := h.svc.CreateProduct(ctx, actor(ctx), in.Body.input())
			if err != nil {
				return nil, err
			}
			return &struct{ Body adminProductDTO }{toAdminProductDTO(p)}, nil
		})

	register(api, operation(http.MethodPut, "/api/admin/products/{id}", "updateProduct", "修改商品", tagCatalog),
		func(ctx context.Context, in *struct {
			ID   int32 `path:"id"`
			Body struct {
				ProductBody
				Version int32 `json:"version"`
			}
		}) (*struct{ Body adminProductDTO }, error) {
			p, err := h.svc.UpdateProduct(ctx, actor(ctx), in.ID, in.Body.Version, in.Body.input())
			if err != nil {
				return nil, err
			}
			return &struct{ Body adminProductDTO }{toAdminProductDTO(p)}, nil
		})

	register(api, operation(http.MethodDelete, "/api/admin/products/{id}", "deleteProduct", "删除商品及其规格与未售卡密", tagCatalog),
		func(ctx context.Context, in *struct {
			ID int32 `path:"id"`
			VersionQuery
		}) (*okOutput, error) {
			return ok(), h.svc.DeleteProduct(ctx, actor(ctx), in.ID, in.Version)
		})

	// ---- 规格 ----
	register(api, operation(http.MethodPost, "/api/admin/products/{id}/skus", "createSku", "新建规格", tagCatalog),
		func(ctx context.Context, in *struct {
			ID   int32 `path:"id"`
			Body struct {
				SkuBody
				Fulfillment string `json:"fulfillment" enum:"auto,manual" doc:"交付方式，创建后不可更改"`
				ManualStock int    `json:"manualStock,omitempty" doc:"人工交付规格的初始库存"`
			}
		}) (*struct{ Body adminSkuDTO }, error) {
			input := in.Body.input()
			input.Fulfillment = domain.FulfillmentType(in.Body.Fulfillment)
			input.ManualStock = in.Body.ManualStock
			s, err := h.svc.CreateSku(ctx, actor(ctx), in.ID, input)
			if err != nil {
				return nil, err
			}
			return &struct{ Body adminSkuDTO }{toAdminSkuDTO(s)}, nil
		})

	register(api, operation(http.MethodPut, "/api/admin/skus/{id}", "updateSku", "修改规格", tagCatalog),
		func(ctx context.Context, in *struct {
			ID   int32 `path:"id"`
			Body struct {
				SkuBody
				Version int32 `json:"version"`
			}
		}) (*struct{ Body adminSkuDTO }, error) {
			s, err := h.svc.UpdateSku(ctx, actor(ctx), in.ID, in.Body.Version, in.Body.input())
			if err != nil {
				return nil, err
			}
			return &struct{ Body adminSkuDTO }{toAdminSkuDTO(s)}, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/skus/{id}/stock", "adjustManualStock", "增减人工库存", tagCatalog),
		func(ctx context.Context, in *struct {
			ID   int32 `path:"id"`
			Body struct {
				Version int32 `json:"version"`
				Delta   int   `json:"delta" doc:"正数增加，负数减少"`
			}
		}) (*struct{ Body adminSkuDTO }, error) {
			s, err := h.svc.AdjustManualStock(ctx, actor(ctx), in.ID, in.Body.Version, in.Body.Delta)
			if err != nil {
				return nil, err
			}
			return &struct{ Body adminSkuDTO }{toAdminSkuDTO(s)}, nil
		})

	register(api, operation(http.MethodDelete, "/api/admin/skus/{id}", "deleteSku", "删除规格及其未售卡密", tagCatalog),
		func(ctx context.Context, in *struct {
			ID int32 `path:"id"`
			VersionQuery
		}) (*okOutput, error) {
			return ok(), h.svc.DeleteSku(ctx, actor(ctx), in.ID, in.Version)
		})
}

// ---- 卡密库存 ----

type cardStockDTO struct {
	SkuID         int32  `json:"skuId"`
	SkuCode       string `json:"skuCode"`
	SkuName       string `json:"skuName"`
	SkuStatus     string `json:"skuStatus" enum:"on,off"`
	ProductID     int32  `json:"productId"`
	ProductName   string `json:"productName"`
	ProductStatus string `json:"productStatus" enum:"on,off"`
	Available     int    `json:"available"`
	Reserved      int    `json:"reserved"`
	Sold          int    `json:"sold"`
}

type cardBatchDTO struct {
	ID          int32     `json:"id"`
	SkuID       int32     `json:"skuId"`
	SkuCode     string    `json:"skuCode"`
	SkuName     string    `json:"skuName"`
	ProductName string    `json:"productName"`
	Label       string    `json:"label"`
	Imported    int       `json:"imported"`
	Available   int       `json:"available"`
	Reserved    int       `json:"reserved"`
	Sold        int       `json:"sold"`
	CreatedAt   time.Time `json:"createdAt"`
}

type cardDTO struct {
	ID         int64      `json:"id"`
	SkuID      int32      `json:"skuId"`
	SkuCode    string     `json:"skuCode"`
	SkuName    string     `json:"skuName"`
	BatchID    int32      `json:"batchId"`
	BatchLabel string     `json:"batchLabel"`
	Content    string     `json:"content"`
	Status     string     `json:"status" enum:"available,reserved,sold"`
	OrderNo    string     `json:"orderNo,omitempty"`
	SoldAt     *time.Time `json:"soldAt,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
}

func (h *handlers) registerAdminInventory(api huma.API) {
	type stockOutput struct {
		Body struct {
			Items []cardStockDTO `json:"items"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/cards/stock", "listCardStock", "卡密库存概览", tagCatalog),
		func(ctx context.Context, _ *empty) (*stockOutput, error) {
			rows, err := h.svc.ListCardStock(ctx)
			if err != nil {
				return nil, err
			}
			out := &stockOutput{}
			out.Body.Items = make([]cardStockDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, cardStockDTO{
					SkuID: r.SkuID, SkuCode: r.SkuCode, SkuName: r.SkuName, SkuStatus: r.SkuStatus, ProductID: r.ProductID,
					ProductName: r.ProductName, ProductStatus: r.ProductStatus, Available: r.Available, Reserved: r.Reserved, Sold: r.Sold,
				})
			}
			return out, nil
		})

	type batchesOutput struct {
		Body struct {
			Items []cardBatchDTO `json:"items"`
			Total int            `json:"total"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/cards/batches", "listCardBatches", "导入批次", tagCatalog),
		func(ctx context.Context, in *struct {
			PageQuery
			SkuID int32 `query:"skuId" doc:"按规格筛选；0 表示不限"`
		}) (*batchesOutput, error) {
			var skuID *int32
			if in.SkuID > 0 {
				skuID = &in.SkuID
			}
			rows, total, err := h.svc.ListCardBatches(ctx, skuID, in.page())
			if err != nil {
				return nil, err
			}
			out := &batchesOutput{}
			out.Body.Total = total
			out.Body.Items = make([]cardBatchDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, cardBatchDTO{
					ID: r.ID, SkuID: r.SkuID, SkuCode: r.SkuCode, SkuName: r.SkuName, ProductName: r.ProductName, Label: r.Label,
					Imported: r.Imported, Available: r.Available, Reserved: r.Reserved, Sold: r.Sold, CreatedAt: r.CreatedAt,
				})
			}
			return out, nil
		})

	type cardsOutput struct {
		Body struct {
			Items []cardDTO `json:"items"`
			Total int       `json:"total"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/cards", "listCards", "卡密列表", tagCatalog),
		func(ctx context.Context, in *struct {
			PageQuery
			SkuID   int32  `query:"skuId"`
			BatchID int32  `query:"batchId"`
			Status  string `query:"status" enum:"available,reserved,sold"`
		}) (*cardsOutput, error) {
			filter := service.CardFilter{Status: in.Status}
			if in.SkuID > 0 {
				filter.SkuID = &in.SkuID
			}
			if in.BatchID > 0 {
				filter.BatchID = &in.BatchID
			}
			rows, total, err := h.svc.ListCards(ctx, filter, in.page())
			if err != nil {
				return nil, err
			}
			out := &cardsOutput{}
			out.Body.Total = total
			out.Body.Items = make([]cardDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, cardDTO{
					ID: r.ID, SkuID: r.SkuID, SkuCode: r.SkuCode, SkuName: r.SkuName, BatchID: r.BatchID, BatchLabel: r.BatchLabel,
					Content: r.Content, Status: r.Status, OrderNo: r.OrderNo, SoldAt: r.SoldAt, CreatedAt: r.CreatedAt,
				})
			}
			return out, nil
		})

	importOp := operation(http.MethodPost, "/api/admin/skus/{id}/cards", "importCards", "导入卡密", tagCatalog)
	importOp.MaxBodyBytes = 6 << 20 // 卡密文本上限 4MB，JSON 转义后留出余量
	register(api, importOp,
		func(ctx context.Context, in *struct {
			ID   int32 `path:"id"`
			Body struct {
				Label string `json:"label" doc:"批次名称"`
				Cards string `json:"cards" doc:"每行一张卡密"`
			}
		}) (*struct {
			Body struct {
				BatchID           int32 `json:"batchId"`
				Imported          int   `json:"imported"`
				DuplicatesInInput int   `json:"duplicatesInInput" doc:"输入内部重复而跳过的行数"`
				AlreadyExists     int   `json:"alreadyExists" doc:"库中已有而跳过的行数"`
			}
		}, error) {
			r, err := h.svc.ImportCards(ctx, actor(ctx), in.ID, in.Body.Label, in.Body.Cards)
			if err != nil {
				return nil, err
			}
			out := &struct {
				Body struct {
					BatchID           int32 `json:"batchId"`
					Imported          int   `json:"imported"`
					DuplicatesInInput int   `json:"duplicatesInInput" doc:"输入内部重复而跳过的行数"`
					AlreadyExists     int   `json:"alreadyExists" doc:"库中已有而跳过的行数"`
				}
			}{}
			out.Body.BatchID, out.Body.Imported = r.BatchID, r.Imported
			out.Body.DuplicatesInInput, out.Body.AlreadyExists = r.DuplicatesInInput, r.AlreadyExists
			return out, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/cards/delete", "deleteCards", "批量删除可售卡密", tagCatalog),
		func(ctx context.Context, in *struct {
			Body struct {
				IDs []int64 `json:"ids" maxItems:"500"`
			}
		}) (*struct {
			Body struct {
				Deleted int `json:"deleted" doc:"实际删除数量；锁定与已售的卡密会被跳过"`
			}
		}, error) {
			n, err := h.svc.DeleteCards(ctx, actor(ctx), in.Body.IDs)
			if err != nil {
				return nil, err
			}
			out := &struct {
				Body struct {
					Deleted int `json:"deleted" doc:"实际删除数量；锁定与已售的卡密会被跳过"`
				}
			}{}
			out.Body.Deleted = n
			return out, nil
		})
}
