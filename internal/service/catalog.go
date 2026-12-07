package service

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
)

// ---- 前台目录 ----

// StoreSku 是前台可购买的规格。
type StoreSku struct {
	ID          int32
	Code        string
	Name        string
	Price       domain.Cents
	Fulfillment domain.FulfillmentType
	InputFields []string
	Stock       int
}

// StoreProduct 是前台商品及其在售规格。
type StoreProduct struct {
	ID           int32
	Slug         string
	Name         string
	Description  string
	ImageURL     string
	CategorySlug string
	CategoryName string
	Skus         []StoreSku
}

// StoreCategory 是前台分类导航项。
type StoreCategory struct {
	Slug        string
	Name        string
	Description string
}

// StoreQuery 是前台目录筛选条件。
type StoreQuery struct {
	CategorySlug string
	Keyword      string
}

func decodeInputFields(raw []byte) []string {
	var fields []string
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return []string{}
	}
	return fields
}

func groupStoreRows(rows []sqlcgen.ListStoreSkusRow) []StoreProduct {
	products := []StoreProduct{}
	index := map[int32]int{}
	for _, r := range rows {
		i, ok := index[r.ProductID]
		if !ok {
			i = len(products)
			index[r.ProductID] = i
			products = append(products, StoreProduct{
				ID: r.ProductID, Slug: r.Slug, Name: r.ProductName, Description: r.Description,
				ImageURL: deref(r.ImageUrl), CategorySlug: deref(r.CategorySlug), CategoryName: deref(r.CategoryName),
			})
		}
		products[i].Skus = append(products[i].Skus, StoreSku{
			ID: r.SkuID, Code: r.Code, Name: r.SkuName, Price: domain.Cents(r.PriceCents),
			Fulfillment: domain.FulfillmentType(r.FulfillmentType), InputFields: decodeInputFields(r.InputFields),
			Stock: int(r.Stock),
		})
	}
	return products
}

// StoreCatalog 返回前台在售商品。
func (s *Service) StoreCatalog(ctx context.Context, query StoreQuery) ([]StoreProduct, error) {
	rows, err := s.queries.ListStoreSkus(ctx, sqlcgen.ListStoreSkusParams{
		CategorySlug: strPtr(strings.TrimSpace(query.CategorySlug)),
		Keyword:      likePattern(query.Keyword),
	})
	if err != nil {
		return nil, err
	}
	return groupStoreRows(rows), nil
}

// StoreProductBySlug 返回单个在售商品。
func (s *Service) StoreProductBySlug(ctx context.Context, slug string) (StoreProduct, error) {
	slug = strings.TrimSpace(slug)
	if slug == "" || !storable(slug) {
		return StoreProduct{}, errNotFound
	}
	rows, err := s.queries.ListStoreSkus(ctx, sqlcgen.ListStoreSkusParams{ProductSlug: &slug})
	if err != nil {
		return StoreProduct{}, err
	}
	products := groupStoreRows(rows)
	if len(products) == 0 {
		return StoreProduct{}, errNotFound
	}
	return products[0], nil
}

// StoreCategories 返回前台分类导航。
func (s *Service) StoreCategories(ctx context.Context) ([]StoreCategory, error) {
	rows, err := s.queries.ListCategories(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]StoreCategory, 0, len(rows))
	for _, r := range rows {
		out = append(out, StoreCategory{Slug: r.Slug, Name: r.Name, Description: r.Description})
	}
	return out, nil
}

// QuoteSku 是购物车里一个规格的最新报价。
type QuoteSku struct {
	ID          int32
	SkuName     string
	ProductName string
	ProductSlug string
	Price       domain.Cents
	Fulfillment domain.FulfillmentType
	InputFields []string
	Stock       int
}

// Quote 返回购物车中仍可购买的规格；已下架或删除的规格不在结果里。
func (s *Service) Quote(ctx context.Context, skuIDs []int32) ([]QuoteSku, error) {
	if len(skuIDs) == 0 {
		return []QuoteSku{}, nil
	}
	if len(skuIDs) > 50 {
		return nil, domain.Errorf(domain.CodeInvalidInput, "购物车商品过多")
	}
	rows, err := s.queries.GetQuoteSkus(ctx, skuIDs)
	if err != nil {
		return nil, err
	}
	out := make([]QuoteSku, 0, len(rows))
	for _, r := range rows {
		out = append(out, QuoteSku{
			ID: r.ID, SkuName: r.SkuName, ProductName: r.ProductName, ProductSlug: r.ProductSlug,
			Price: domain.Cents(r.PriceCents), Fulfillment: domain.FulfillmentType(r.FulfillmentType),
			InputFields: decodeInputFields(r.InputFields), Stock: int(r.Stock),
		})
	}
	return out, nil
}

// ---- 后台：分类 ----

var (
	slugPattern    = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	skuCodePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
)

const sortOrderLimit = 100_000

// Category 是后台分类。
type Category struct {
	ID          int32
	Slug        string
	Name        string
	Description string
	SortOrder   int
	Version     int32
}

// CategoryInput 是分类的可编辑字段。
type CategoryInput struct {
	Slug        string
	Name        string
	Description string
	SortOrder   int
}

func toCategory(r sqlcgen.Category) Category {
	return Category{ID: r.ID, Slug: r.Slug, Name: r.Name, Description: r.Description, SortOrder: int(r.SortOrder), Version: r.Version}
}

func validateSlug(slug string) error {
	if len(slug) > 64 || !slugPattern.MatchString(slug) {
		return domain.FieldError("slug", "标识只能包含小写字母、数字与连字符，最长 64 位")
	}
	return nil
}

func validateName(field, name string, limit int) error {
	if name == "" || runeLen(name) > limit || !storable(name) {
		return domain.FieldError(field, fmt.Sprintf("名称需为 1–%d 个字符", limit))
	}
	return nil
}

func validateSortOrder(n int) error {
	if n < -sortOrderLimit || n > sortOrderLimit {
		return domain.FieldError("sortOrder", "排序值超出范围")
	}
	return nil
}

func (in *CategoryInput) normalize() error {
	in.Slug = strings.TrimSpace(in.Slug)
	in.Name = strings.TrimSpace(in.Name)
	in.Description = strings.TrimSpace(in.Description)
	if err := validateSlug(in.Slug); err != nil {
		return err
	}
	if err := validateName("name", in.Name, 60); err != nil {
		return err
	}
	if runeLen(in.Description) > 500 || !storable(in.Description) {
		return domain.FieldError("description", "描述最多 500 个字符")
	}
	return validateSortOrder(in.SortOrder)
}

// ListCategories 返回全部分类（后台）。
func (s *Service) ListCategories(ctx context.Context) ([]Category, error) {
	rows, err := s.queries.ListCategories(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Category, 0, len(rows))
	for _, r := range rows {
		out = append(out, toCategory(r))
	}
	return out, nil
}

// CreateCategory 新建分类。
func (s *Service) CreateCategory(ctx context.Context, actor domain.Actor, in CategoryInput) (Category, error) {
	if err := in.normalize(); err != nil {
		return Category{}, err
	}
	var out Category
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		row, err := q.InsertCategory(ctx, sqlcgen.InsertCategoryParams{
			Slug: in.Slug, Name: in.Name, Description: in.Description, SortOrder: int32(in.SortOrder),
		})
		if err != nil {
			return err
		}
		out = toCategory(row)
		return s.audit(ctx, q, actor, "category.create", in.Slug)
	})
	if isUniqueViolation(err, "categories_slug_key") {
		return Category{}, domain.FieldError("slug", "该标识已被其它分类使用")
	}
	return out, err
}

// UpdateCategory 修改分类。
func (s *Service) UpdateCategory(ctx context.Context, actor domain.Actor, id, version int32, in CategoryInput) (Category, error) {
	if err := in.normalize(); err != nil {
		return Category{}, err
	}
	var out Category
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		row, err := q.UpdateCategory(ctx, sqlcgen.UpdateCategoryParams{
			Slug: in.Slug, Name: in.Name, Description: in.Description, SortOrder: int32(in.SortOrder), ID: id, Version: version,
		})
		if isNoRows(err) {
			return s.missingOrStale(ctx, func() error { _, e := q.GetCategory(ctx, id); return e })
		}
		if err != nil {
			return err
		}
		out = toCategory(row)
		return s.audit(ctx, q, actor, "category.update", in.Slug)
	})
	if isUniqueViolation(err, "categories_slug_key") {
		return Category{}, domain.FieldError("slug", "该标识已被其它分类使用")
	}
	return out, err
}

// DeleteCategory 删除分类；其下商品变为未分类。
func (s *Service) DeleteCategory(ctx context.Context, actor domain.Actor, id, version int32) error {
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		if _, err := q.DeleteCategory(ctx, sqlcgen.DeleteCategoryParams{ID: id, Version: version}); isNoRows(err) {
			return s.missingOrStale(ctx, func() error { _, e := q.GetCategory(ctx, id); return e })
		} else if err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "category.delete", fmt.Sprint(id))
	})
}

// missingOrStale 在带版本条件的写入没有命中时区分「记录不存在」与「版本已过期」。
func (s *Service) missingOrStale(_ context.Context, get func() error) error {
	if err := get(); isNoRows(err) {
		return errNotFound
	} else if err != nil {
		return err
	}
	return errVersionConflict
}

// ---- 后台：商品 ----

// AdminProduct 是后台商品。
type AdminProduct struct {
	ID           int32
	CategoryID   *int32
	CategoryName string
	Slug         string
	Name         string
	Description  string
	Status       string
	ImageURL     string
	SortOrder    int
	Version      int32
	SkuCount     int
	MinPrice     domain.Cents
}

// AdminSku 是后台规格。
type AdminSku struct {
	ID          int32
	ProductID   int32
	Code        string
	Name        string
	Price       domain.Cents
	Status      string
	Fulfillment domain.FulfillmentType
	// Stock 是当前可售数量：自动规格为可用卡密数，人工规格为人工库存。
	Stock       int
	InputFields []string
	SortOrder   int
	Version     int32
}

// ProductInput 是商品的可编辑字段。
type ProductInput struct {
	CategoryID  *int32
	Slug        string
	Name        string
	Description string
	Status      string
	ImageURL    string
	SortOrder   int
}

// SkuInput 是规格的可编辑字段。Fulfillment 与 ManualStock 只在新建时生效：
// 交付方式不可更改，人工库存之后通过 AdjustManualStock 增减。
type SkuInput struct {
	Code        string
	Name        string
	Price       domain.Cents
	Status      string
	Fulfillment domain.FulfillmentType
	ManualStock int
	InputFields []string
	SortOrder   int
}

func validateStatus(status string) error {
	if status != string(sqlcgen.CatalogStatusOn) && status != string(sqlcgen.CatalogStatusOff) {
		return domain.FieldError("status", "状态无效")
	}
	return nil
}

func (in *ProductInput) normalize() error {
	in.Slug = strings.TrimSpace(in.Slug)
	in.Name = strings.TrimSpace(in.Name)
	in.Description = strings.TrimSpace(in.Description)
	in.ImageURL = strings.TrimSpace(in.ImageURL)
	if err := validateSlug(in.Slug); err != nil {
		return err
	}
	if err := validateName("name", in.Name, 100); err != nil {
		return err
	}
	if runeLen(in.Description) > 5000 || !storable(in.Description) {
		return domain.FieldError("description", "描述最多 5000 个字符")
	}
	if err := validateStatus(in.Status); err != nil {
		return err
	}
	if in.ImageURL != "" {
		u, err := url.Parse(in.ImageURL)
		if err != nil || len(in.ImageURL) > 500 || !storable(in.ImageURL) || u.Scheme != "https" || u.Host == "" || u.User != nil {
			return domain.FieldError("imageUrl", "图片需为 https 地址")
		}
	}
	return validateSortOrder(in.SortOrder)
}

func (in *SkuInput) normalize(fulfillment domain.FulfillmentType) error {
	in.Code = strings.TrimSpace(in.Code)
	in.Name = strings.TrimSpace(in.Name)
	if !skuCodePattern.MatchString(in.Code) {
		return domain.FieldError("code", "编码只能包含字母、数字与 . _ -，最长 64 位")
	}
	if err := validateName("name", in.Name, 100); err != nil {
		return err
	}
	if in.Price < 1 || in.Price > 99_999_999 {
		return domain.FieldError("price", "价格需在 0.01 到 999999.99 之间")
	}
	if err := validateStatus(in.Status); err != nil {
		return err
	}
	fields := make([]string, 0, len(in.InputFields))
	seen := map[string]bool{}
	for _, f := range in.InputFields {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		if runeLen(f) > 30 || !storable(f) || seen[f] {
			return domain.FieldError("inputFields", "买家资料字段需互不重复且不超过 30 个字符")
		}
		seen[f] = true
		fields = append(fields, f)
	}
	if len(fields) > 10 {
		return domain.FieldError("inputFields", "买家资料字段最多 10 个")
	}
	if fulfillment == domain.FulfillAuto && len(fields) > 0 {
		return domain.FieldError("inputFields", "自动发卡规格不需要买家资料")
	}
	in.InputFields = fields
	return validateSortOrder(in.SortOrder)
}

func toAdminSku(r sqlcgen.Sku, availableCards int32) AdminSku {
	stock := int(r.ManualStock)
	if r.FulfillmentType == sqlcgen.FulfillmentTypeAuto {
		stock = int(availableCards)
	}
	return AdminSku{
		ID: r.ID, ProductID: r.ProductID, Code: r.Code, Name: r.Name, Price: domain.Cents(r.PriceCents),
		Status: string(r.Status), Fulfillment: domain.FulfillmentType(r.FulfillmentType), Stock: stock,
		InputFields: decodeInputFields(r.InputFields), SortOrder: int(r.SortOrder), Version: r.Version,
	}
}

func toAdminProduct(r sqlcgen.Product) AdminProduct {
	return AdminProduct{
		ID: r.ID, CategoryID: r.CategoryID, Slug: r.Slug, Name: r.Name, Description: r.Description,
		Status: string(r.Status), ImageURL: deref(r.ImageUrl), SortOrder: int(r.SortOrder), Version: r.Version,
	}
}

// ProductFilter 是后台商品列表的筛选条件。
type ProductFilter struct {
	CategoryID *int32
	Status     string
	Keyword    string
}

// ListAdminProducts 分页返回后台商品。
func (s *Service) ListAdminProducts(ctx context.Context, filter ProductFilter, page Page) ([]AdminProduct, int, error) {
	limit, offset := page.normalize(20, 100)
	params := sqlcgen.ListAdminProductsParams{
		CategoryID: filter.CategoryID, Keyword: likePattern(filter.Keyword), PageSize: limit, PageOffset: offset,
	}
	if filter.Status != "" {
		if err := validateStatus(filter.Status); err != nil {
			return nil, 0, err
		}
		status := sqlcgen.CatalogStatus(filter.Status)
		params.Status = &status
	}
	rows, err := s.queries.ListAdminProducts(ctx, params)
	if err != nil {
		return nil, 0, err
	}
	out := make([]AdminProduct, 0, len(rows))
	total := 0
	for _, r := range rows {
		total = int(r.Total)
		out = append(out, AdminProduct{
			ID: r.ID, CategoryID: r.CategoryID, CategoryName: deref(r.CategoryName), Slug: r.Slug, Name: r.Name,
			Description: r.Description, Status: string(r.Status), ImageURL: deref(r.ImageUrl),
			SortOrder: int(r.SortOrder), Version: r.Version, SkuCount: int(r.SkuCount), MinPrice: domain.Cents(r.MinPriceCents),
		})
	}
	return out, total, nil
}

// GetAdminProduct 返回商品及其全部规格。
func (s *Service) GetAdminProduct(ctx context.Context, id int32) (AdminProduct, []AdminSku, error) {
	row, err := s.queries.GetProduct(ctx, id)
	if isNoRows(err) {
		return AdminProduct{}, nil, errNotFound
	}
	if err != nil {
		return AdminProduct{}, nil, err
	}
	skuRows, err := s.queries.ListProductSkus(ctx, id)
	if err != nil {
		return AdminProduct{}, nil, err
	}
	skus := make([]AdminSku, 0, len(skuRows))
	for _, r := range skuRows {
		skus = append(skus, toAdminSku(sqlcgen.Sku{
			ID: r.ID, ProductID: r.ProductID, Code: r.Code, Name: r.Name, PriceCents: r.PriceCents, Status: r.Status,
			FulfillmentType: r.FulfillmentType, ManualStock: r.ManualStock, InputFields: r.InputFields,
			SortOrder: r.SortOrder, Version: r.Version,
		}, r.AvailableCards))
	}
	product := toAdminProduct(row)
	product.SkuCount = len(skus)
	return product, skus, nil
}

func (s *Service) checkCategory(ctx context.Context, q *sqlcgen.Queries, id *int32) error {
	if id == nil {
		return nil
	}
	if _, err := q.GetCategory(ctx, *id); isNoRows(err) {
		return domain.FieldError("categoryId", "分类不存在")
	} else if err != nil {
		return err
	}
	return nil
}

func productConflict(err error) error {
	if isUniqueViolation(err, "products_slug_key") {
		return domain.FieldError("slug", "该标识已被其它商品使用")
	}
	if isUniqueViolation(err, "skus_code_key") {
		return domain.FieldError("code", "该编码已被其它规格使用")
	}
	return err
}

// CreateProduct 新建商品（不含规格）。
func (s *Service) CreateProduct(ctx context.Context, actor domain.Actor, in ProductInput) (AdminProduct, error) {
	if err := in.normalize(); err != nil {
		return AdminProduct{}, err
	}
	var out AdminProduct
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		if err := s.checkCategory(ctx, q, in.CategoryID); err != nil {
			return err
		}
		row, err := q.InsertProduct(ctx, sqlcgen.InsertProductParams{
			CategoryID: in.CategoryID, Slug: in.Slug, Name: in.Name, Description: in.Description,
			Status: sqlcgen.CatalogStatus(in.Status), ImageUrl: strPtr(in.ImageURL), SortOrder: int32(in.SortOrder),
		})
		if err != nil {
			return err
		}
		out = toAdminProduct(row)
		return s.audit(ctx, q, actor, "product.create", in.Slug)
	})
	return out, productConflict(err)
}

// UpdateProduct 修改商品。
func (s *Service) UpdateProduct(ctx context.Context, actor domain.Actor, id, version int32, in ProductInput) (AdminProduct, error) {
	if err := in.normalize(); err != nil {
		return AdminProduct{}, err
	}
	var out AdminProduct
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		if err := s.checkCategory(ctx, q, in.CategoryID); err != nil {
			return err
		}
		row, err := q.UpdateProduct(ctx, sqlcgen.UpdateProductParams{
			CategoryID: in.CategoryID, Slug: in.Slug, Name: in.Name, Description: in.Description,
			Status: sqlcgen.CatalogStatus(in.Status), ImageUrl: strPtr(in.ImageURL), SortOrder: int32(in.SortOrder),
			ID: id, Version: version,
		})
		if isNoRows(err) {
			return s.missingOrStale(ctx, func() error { _, e := q.GetProduct(ctx, id); return e })
		}
		if err != nil {
			return err
		}
		out = toAdminProduct(row)
		return s.audit(ctx, q, actor, "product.update", in.Slug)
	})
	return out, productConflict(err)
}

// ensureSkusRemovable 检查规格是否还被订单依赖。已锁定或已售出的卡密是订单的交付依据，
// 未终结的订单还可能需要归还库存，这些情况下只能下架，不能删除。
func (s *Service) ensureSkusRemovable(ctx context.Context, q *sqlcgen.Queries, skuIDs []int32) error {
	if len(skuIDs) == 0 {
		return nil
	}
	held, err := q.CountHeldCardsForSkus(ctx, skuIDs)
	if err != nil {
		return err
	}
	if held.Sold > 0 || held.Reserved > 0 {
		return domain.Errorf(domain.CodeConflict, "已有卡密被订单锁定或售出，不能删除，请改为下架")
	}
	open, err := q.CountOpenOrderItemsForSkus(ctx, skuIDs)
	if err != nil {
		return err
	}
	if open > 0 {
		return domain.Errorf(domain.CodeConflict, "还有未完结的订单包含该规格，不能删除，请改为下架")
	}
	return nil
}

func (s *Service) removeSkus(ctx context.Context, q *sqlcgen.Queries, skuIDs []int32) error {
	if len(skuIDs) == 0 {
		return nil
	}
	if _, err := q.DeleteAvailableCardsForSkus(ctx, skuIDs); err != nil {
		return err
	}
	return q.DeleteBatchesForSkus(ctx, skuIDs)
}

// DeleteProduct 删除商品及其全部规格与未售卡密。
func (s *Service) DeleteProduct(ctx context.Context, actor domain.Actor, id, version int32) error {
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		product, err := q.LockProduct(ctx, id)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if product.Version != version {
			return errVersionConflict
		}
		locked, err := q.LockProductSkus(ctx, id)
		if err != nil {
			return err
		}
		skuIDs := make([]int32, 0, len(locked))
		for _, r := range locked {
			skuIDs = append(skuIDs, r.ID)
		}
		if err := s.ensureSkusRemovable(ctx, q, skuIDs); err != nil {
			return err
		}
		if err := s.removeSkus(ctx, q, skuIDs); err != nil {
			return err
		}
		if err := q.DeleteProductSkus(ctx, id); err != nil {
			return err
		}
		if err := q.DeleteProduct(ctx, id); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "product.delete", product.Slug)
	})
}

// ---- 后台：规格 ----

// CreateSku 为商品新建规格。
func (s *Service) CreateSku(ctx context.Context, actor domain.Actor, productID int32, in SkuInput) (AdminSku, error) {
	if in.Fulfillment != domain.FulfillAuto && in.Fulfillment != domain.FulfillManual {
		return AdminSku{}, domain.FieldError("fulfillment", "交付方式无效")
	}
	if err := in.normalize(in.Fulfillment); err != nil {
		return AdminSku{}, err
	}
	if in.Fulfillment == domain.FulfillAuto {
		in.ManualStock = 0
	} else if in.ManualStock < 0 || in.ManualStock > 1_000_000 {
		return AdminSku{}, domain.FieldError("manualStock", "库存需在 0–1000000 之间")
	}
	fields, _ := json.Marshal(in.InputFields)
	var out AdminSku
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		if _, err := q.GetProduct(ctx, productID); isNoRows(err) {
			return errNotFound
		} else if err != nil {
			return err
		}
		row, err := q.InsertSku(ctx, sqlcgen.InsertSkuParams{
			ProductID: productID, Code: in.Code, Name: in.Name, PriceCents: int64(in.Price),
			Status: sqlcgen.CatalogStatus(in.Status), FulfillmentType: sqlcgen.FulfillmentType(in.Fulfillment),
			ManualStock: int32(in.ManualStock), InputFields: fields, SortOrder: int32(in.SortOrder),
		})
		if err != nil {
			return err
		}
		out = toAdminSku(row, 0)
		return s.audit(ctx, q, actor, "sku.create", in.Code)
	})
	return out, productConflict(err)
}

// UpdateSku 修改规格（交付方式与库存除外）。
func (s *Service) UpdateSku(ctx context.Context, actor domain.Actor, id, version int32, in SkuInput) (AdminSku, error) {
	var out AdminSku
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		current, err := q.LockSku(ctx, id)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if current.Version != version {
			return errVersionConflict
		}
		if err := in.normalize(domain.FulfillmentType(current.FulfillmentType)); err != nil {
			return err
		}
		fields, _ := json.Marshal(in.InputFields)
		row, err := q.UpdateSku(ctx, sqlcgen.UpdateSkuParams{
			Code: in.Code, Name: in.Name, PriceCents: int64(in.Price), Status: sqlcgen.CatalogStatus(in.Status),
			InputFields: fields, SortOrder: int32(in.SortOrder), ID: id, Version: version,
		})
		if err != nil {
			return err
		}
		stock, err := q.GetSkuStock(ctx, id)
		if err != nil {
			return err
		}
		out = toAdminSku(row, stock.Stock)
		return s.audit(ctx, q, actor, "sku.update", in.Code)
	})
	return out, productConflict(err)
}

// AdjustManualStock 增减人工交付规格的库存；结果不能为负。
func (s *Service) AdjustManualStock(ctx context.Context, actor domain.Actor, id, version int32, delta int) (AdminSku, error) {
	if delta == 0 || delta < -1_000_000 || delta > 1_000_000 {
		return AdminSku{}, domain.FieldError("delta", "调整数量无效")
	}
	var out AdminSku
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		current, err := q.LockSku(ctx, id)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		switch {
		case current.Version != version:
			return errVersionConflict
		case current.FulfillmentType != sqlcgen.FulfillmentTypeManual:
			return domain.Errorf(domain.CodeConflict, "自动发卡规格的库存由卡密决定")
		case int(current.ManualStock)+delta < 0:
			return domain.FieldError("delta", "库存不足以扣减")
		case int(current.ManualStock)+delta > 1_000_000:
			return domain.FieldError("delta", "库存超出上限")
		}
		row, err := q.AdjustManualStock(ctx, sqlcgen.AdjustManualStockParams{Delta: int32(delta), ID: id, Version: version})
		if err != nil {
			return err
		}
		out = toAdminSku(row, 0)
		return s.audit(ctx, q, actor, "sku.stock", fmt.Sprintf("%s %+d", current.Code, delta))
	})
	return out, err
}

// DeleteSku 删除规格及其未售卡密。
func (s *Service) DeleteSku(ctx context.Context, actor domain.Actor, id, version int32) error {
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		current, err := q.LockSku(ctx, id)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if current.Version != version {
			return errVersionConflict
		}
		ids := []int32{id}
		if err := s.ensureSkusRemovable(ctx, q, ids); err != nil {
			return err
		}
		if err := s.removeSkus(ctx, q, ids); err != nil {
			return err
		}
		if err := q.DeleteSku(ctx, id); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "sku.delete", current.Code)
	})
}
