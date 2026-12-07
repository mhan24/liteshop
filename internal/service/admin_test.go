package service_test

import (
	"strings"
	"testing"

	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/payment"
	"liteshop/internal/service"
)

func TestSettingsVersioningAndSecrets(t *testing.T) {
	e := newEnv(t)

	// 乐观锁：两个人同时打开设置页，后保存的人被拒绝。
	v2, err := e.svc.SaveSiteSettings(e.ctx, e.owner, 1, service.SiteSettings{SiteName: "小店", SupportURL: "https://t.me/shop", LowStockThreshold: 5})
	if err != nil || v2 != 2 {
		t.Fatalf("保存站点设置: %d %v", v2, err)
	}
	_, err = e.svc.SaveSiteSettings(e.ctx, e.owner, 1, service.SiteSettings{SiteName: "覆盖"})
	wantCode(t, err, domain.CodeVersionConflict)
	_, err = e.svc.SaveSiteSettings(e.ctx, e.owner, v2, service.SiteSettings{SiteName: "小店", SupportURL: "javascript:alert(1)"})
	wantCode(t, err, domain.CodeInvalidInput)

	// 密钥：保存后只回报「已设置」；不传值即保持不变；显式清除才会清空。
	password := "smtp-password"
	smtp := service.SMTPSettings{Enabled: true, Host: "smtp.example.com", Port: 465, ImplicitTLS: true, Username: "mailer", From: "Shop <no-reply@example.com>"}
	_, err = e.svc.SaveSMTPSettings(e.ctx, e.owner, 1, smtp, service.SecretInput{})
	wantCode(t, err, domain.CodeInvalidInput) // 有账号必须有密码
	sv, err := e.svc.SaveSMTPSettings(e.ctx, e.owner, 1, smtp, service.SecretInput{Value: &password})
	if err != nil {
		t.Fatal(err)
	}
	smtp.Port = 587
	smtp.ImplicitTLS = false
	if sv, err = e.svc.SaveSMTPSettings(e.ctx, e.owner, sv, smtp, service.SecretInput{}); err != nil {
		t.Fatal(err)
	}
	settings, err := e.svc.AdminSettings(e.ctx, e.owner)
	if err != nil || !settings.SMTPHasPassword || settings.SMTP.Port != 587 || settings.Site.SiteName != "小店" {
		t.Fatalf("设置视图不符: %+v %v", settings, err)
	}
	var raw string
	if err := e.pool.QueryRow(e.ctx, "SELECT data::text FROM settings WHERE group_key = 'smtp'").Scan(&raw); err != nil ||
		strings.Contains(raw, password) || !strings.Contains(raw, "enc:v2:") {
		t.Fatalf("SMTP 密码应加密存储: %s %v", raw, err)
	}
	_, err = e.svc.SaveSMTPSettings(e.ctx, e.owner, sv, smtp, service.SecretInput{Clear: true})
	wantCode(t, err, domain.CodeInvalidInput) // 清掉密码后配置不再自洽

	// 测试邮件走已保存的配置。
	if err := e.svc.SendTestEmail(e.ctx, e.owner, "probe@example.com"); err != nil {
		t.Fatal(err)
	}
	if got := e.mail.last(t, "probe@example.com"); !strings.Contains(got.Subject, "小店") {
		t.Fatalf("测试邮件主题 = %q", got.Subject)
	}

	// LitePay：改网关地址必须重新填令牌；停用后前台不可下单。
	lp := settings.LitePay
	lp.APIBase = "https://other-gateway.example.com/"
	_, err = e.svc.SaveLitePaySettings(e.ctx, e.owner, settings.LitePayVersion, lp, service.SecretInput{})
	wantCode(t, err, domain.CodeInvalidInput)
	lp.APIBase = "https://pay.example.com/api"
	_, err = e.svc.SaveLitePaySettings(e.ctx, e.owner, settings.LitePayVersion, lp, service.SecretInput{})
	wantCode(t, err, domain.CodeInvalidInput) // 只接受根地址
	lp = settings.LitePay
	lp.Enabled = false
	if _, err := e.svc.SaveLitePaySettings(e.ctx, e.owner, settings.LitePayVersion, lp, service.SecretInput{}); err != nil {
		t.Fatal(err)
	}
	sku := e.autoSku(100, 1)
	_, err = e.svc.Checkout(e.ctx, e.checkoutInput("x@example.com", item(sku, 1)))
	wantCode(t, err, domain.CodePaymentUnavailable)
	e.wantCards(sku.skuID, 1, 0, 0)
	if site, _ := e.svc.PublicSite(e.ctx); site.PaymentReady || site.SiteName != "小店" {
		t.Fatalf("前台站点信息不符: %+v", site)
	}

	// Telegram：启用后告警任务能发出；停用后任务静默完成。
	botToken := "123456:bot-token"
	tv, err := e.svc.SaveTelegramSettings(e.ctx, e.owner, 1, service.TelegramSettings{Enabled: true, ChatID: "-100123"}, service.SecretInput{Value: &botToken})
	if err != nil {
		t.Fatal(err)
	}
	alert := jobs.TelegramAlert{AlertKind: jobs.AlertTest, Text: "hello"}
	if err := e.svc.DeliverTelegramAlert(e.ctx, alert); err != nil || len(e.telegram.sent) != 1 {
		t.Fatalf("告警未发出: %v", err)
	}
	if _, err := e.svc.SaveTelegramSettings(e.ctx, e.owner, tv, service.TelegramSettings{Enabled: false, ChatID: "-100123"}, service.SecretInput{}); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.DeliverTelegramAlert(e.ctx, alert); err != nil || len(e.telegram.sent) != 1 {
		t.Fatalf("停用后不应发送: %v %d", err, len(e.telegram.sent))
	}
}

func TestMockDriverNeedsNoGatewaySettings(t *testing.T) {
	e := newEnv(t)
	// 借用同一个库，换成 mock 驱动的服务实例。
	deps := e.svc.Deps
	deps.Driver = payment.ChannelMock
	mock, err := service.New(deps)
	if err != nil {
		t.Fatal(err)
	}
	sku := e.autoSku(990, 1)
	order, err := mock.Checkout(e.ctx, e.checkoutInput("mock@example.com", item(sku, 1)))
	if err != nil || !strings.Contains(order.PaymentURL, "/pay/mock") {
		t.Fatalf("mock 下单: %+v %v", order, err)
	}
	if err := mock.MockPay(e.ctx, order.OrderNo); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(order.OrderNo, domain.OrderCompleted)
	// 生产驱动下模拟支付入口不存在。
	wantCode(t, e.svc.MockPay(e.ctx, order.OrderNo), domain.CodeNotFound)
}

func TestCatalogAndInventoryAdmin(t *testing.T) {
	e := newEnv(t)
	category, err := e.svc.CreateCategory(e.ctx, e.owner, service.CategoryInput{Slug: "games", Name: "游戏"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.CreateCategory(e.ctx, e.owner, service.CategoryInput{Slug: "games", Name: "重复"})
	wantCode(t, err, domain.CodeInvalidInput)
	_, err = e.svc.CreateCategory(e.ctx, e.owner, service.CategoryInput{Slug: "Bad Slug", Name: "x"})
	wantCode(t, err, domain.CodeInvalidInput)

	sku := e.autoSku(1000, 0)
	product, skus, err := e.svc.GetAdminProduct(e.ctx, sku.productID)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := e.svc.UpdateProduct(e.ctx, e.owner, product.ID, product.Version, service.ProductInput{
		CategoryID: &category.ID, Slug: product.Slug, Name: "改名后的商品", Status: "on", ImageURL: "https://img.example.com/a.png",
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.UpdateProduct(e.ctx, e.owner, product.ID, product.Version, service.ProductInput{Slug: product.Slug, Name: "过期版本", Status: "on"})
	wantCode(t, err, domain.CodeVersionConflict)

	// 卡密导入：输入内去重、与库内去重，全部重复时不建空批次。
	imported, err := e.svc.ImportCards(e.ctx, e.owner, sku.skuID, "批次一", "AAA\n\n BBB \nAAA\r\nCCC")
	if err != nil || imported.Imported != 3 || imported.DuplicatesInInput != 1 {
		t.Fatalf("导入结果不符: %+v %v", imported, err)
	}
	again, err := e.svc.ImportCards(e.ctx, e.owner, sku.skuID, "批次二", "CCC\nDDD")
	if err != nil || again.Imported != 1 || again.AlreadyExists != 1 {
		t.Fatalf("二次导入不符: %+v %v", again, err)
	}
	_, err = e.svc.ImportCards(e.ctx, e.owner, sku.skuID, "批次三", "AAA\nBBB")
	wantCode(t, err, domain.CodeConflict)
	batches, total, err := e.svc.ListCardBatches(e.ctx, &sku.skuID, service.Page{})
	if err != nil || total != 2 || batches[0].Label != "批次二" || batches[1].Available != 3 {
		t.Fatalf("批次列表不符: %+v %v", batches, err)
	}
	manual := e.manualSku(100, 1)
	_, err = e.svc.ImportCards(e.ctx, e.owner, manual.skuID, "x", "AAA")
	wantCode(t, err, domain.CodeConflict)

	// 前台目录：按分类与关键词筛选，库存实时。
	store, err := e.svc.StoreCatalog(e.ctx, service.StoreQuery{CategorySlug: "games"})
	if err != nil || len(store) != 1 || store[0].Name != "改名后的商品" || store[0].Skus[0].Stock != 4 {
		t.Fatalf("前台目录不符: %+v %v", store, err)
	}
	if found, _ := e.svc.StoreCatalog(e.ctx, service.StoreQuery{Keyword: "100%"}); len(found) != 0 {
		t.Fatal("关键词里的通配符应按字面匹配")
	}
	quote, err := e.svc.Quote(e.ctx, []int32{sku.skuID, manual.skuID, 99999})
	if err != nil || len(quote) != 2 {
		t.Fatalf("报价不符: %+v %v", quote, err)
	}

	// 下单锁定一张、售出一张后：只能删可售的卡密，规格与商品不能删除。
	paid := e.checkout("cat@example.com", item(sku, 1))
	e.pay(paid.OrderNo, 1000)
	e.checkout("cat@example.com", item(sku, 1))
	cards, _, err := e.svc.ListCards(e.ctx, service.CardFilter{SkuID: &sku.skuID}, service.Page{})
	if err != nil || len(cards) != 4 {
		t.Fatalf("卡密列表: %d %v", len(cards), err)
	}
	ids := make([]int64, len(cards))
	for i, c := range cards {
		ids[i] = c.ID
	}
	deleted, err := e.svc.DeleteCards(e.ctx, e.owner, ids)
	if err != nil || deleted != 2 {
		t.Fatalf("应只删除 2 张可售卡密，实际 %d %v", deleted, err)
	}
	e.wantCards(sku.skuID, 0, 1, 1)
	wantCode(t, e.svc.DeleteSku(e.ctx, e.owner, sku.skuID, skus[0].Version), domain.CodeConflict)
	wantCode(t, e.svc.DeleteProduct(e.ctx, e.owner, product.ID, updated.Version), domain.CodeConflict)

	// 人工库存调整不能为负；未被订单引用的商品可以整体删除。
	_, manualSkus, _ := e.svc.GetAdminProduct(e.ctx, manual.productID)
	_, err = e.svc.AdjustManualStock(e.ctx, e.owner, manual.skuID, manualSkus[0].Version, -2)
	wantCode(t, err, domain.CodeInvalidInput)
	adjusted, err := e.svc.AdjustManualStock(e.ctx, e.owner, manual.skuID, manualSkus[0].Version, 9)
	if err != nil || adjusted.Stock != 10 {
		t.Fatalf("库存调整: %+v %v", adjusted, err)
	}
	manualProduct, _, _ := e.svc.GetAdminProduct(e.ctx, manual.productID)
	if err := e.svc.DeleteProduct(e.ctx, e.owner, manual.productID, manualProduct.Version); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.DeleteCategory(e.ctx, e.owner, category.ID, category.Version); err != nil {
		t.Fatal(err)
	}
	if after, _, _ := e.svc.GetAdminProduct(e.ctx, product.ID); after.CategoryID != nil {
		t.Fatal("删除分类后商品应变为未分类")
	}

	dash, err := e.svc.Dashboard(e.ctx)
	if err != nil || dash.PaidOrders != 1 || dash.PaidAmount != 1000 || len(dash.RecentOrders) != 2 {
		t.Fatalf("概览不符: %+v %v", dash, err)
	}
	if n, err := e.svc.PurgeExpired(e.ctx); err != nil || n != 0 {
		t.Fatalf("没有过期数据时清理应为 0: %d %v", n, err)
	}
}
