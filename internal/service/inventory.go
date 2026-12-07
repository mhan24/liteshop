package service

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
)

const (
	maxImportLines  = 10_000
	maxImportBytes  = 4 << 20
	maxCardBytes    = 2000
	maxCardsPerBulk = 500
)

// ImportResult 是一次卡密导入的结果。
type ImportResult struct {
	BatchID  int32
	Imported int
	// DuplicatesInInput 是本次输入内部重复的行数；AlreadyExists 是库中已有的行数。两者都被跳过。
	DuplicatesInInput int
	AlreadyExists     int
}

// ImportCards 为自动发卡规格导入一批卡密（每行一张）。
// 同一规格下内容相同的卡密只保留一张：去重依据是带密钥的内容 HMAC，库里不存明文。
func (s *Service) ImportCards(ctx context.Context, actor domain.Actor, skuID int32, label, text string) (ImportResult, error) {
	label = strings.TrimSpace(label)
	if label == "" || runeLen(label) > 100 || !storable(label) {
		return ImportResult{}, domain.FieldError("label", "批次名称需为 1–100 个字符")
	}
	if len(text) > maxImportBytes || !storable(text) {
		return ImportResult{}, domain.FieldError("cards", "导入内容过大或包含非法字符")
	}
	var result ImportResult
	hashes := make([]string, 0, 256)
	contents := make([]string, 0, 256)
	seen := map[string]bool{}
	lines := 0
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		lines++
		if lines > maxImportLines {
			return ImportResult{}, domain.FieldError("cards", fmt.Sprintf("单次最多导入 %d 张", maxImportLines))
		}
		if len(line) > maxCardBytes {
			return ImportResult{}, domain.FieldError("cards", fmt.Sprintf("第 %d 张卡密过长", lines))
		}
		hash := s.Signer.Hash(crypto.PurposeCardContent, line)
		if seen[hash] {
			result.DuplicatesInInput++
			continue
		}
		seen[hash] = true
		hashes = append(hashes, hash)
		contents = append(contents, line)
	}
	if len(hashes) == 0 {
		return ImportResult{}, domain.FieldError("cards", "请至少填写一张卡密")
	}

	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		// 锁住规格行：并发导入同一规格时串行化，去重检查与插入之间不会被插队。
		sku, err := q.LockSku(ctx, skuID)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if sku.FulfillmentType != sqlcgen.FulfillmentTypeAuto {
			return domain.Errorf(domain.CodeConflict, "只有自动发卡规格可以导入卡密")
		}
		existing, err := q.ListExistingCardHashes(ctx, sqlcgen.ListExistingCardHashesParams{SkuID: skuID, Hashes: hashes})
		if err != nil {
			return err
		}
		exists := make(map[string]bool, len(existing))
		for _, h := range existing {
			exists[h] = true
		}
		newHashes := make([]string, 0, len(hashes))
		newContents := make([]string, 0, len(hashes))
		for i, h := range hashes {
			if exists[h] {
				continue
			}
			enc, err := s.Keyring.Encrypt(crypto.FieldCardContent, contents[i])
			if err != nil {
				return err
			}
			newHashes = append(newHashes, h)
			newContents = append(newContents, enc)
		}
		result.AlreadyExists = len(existing)
		if len(newHashes) == 0 {
			return domain.Errorf(domain.CodeConflict, "这些卡密都已在库中，没有新增")
		}
		var adminID *int32
		if actor.AdminID != 0 {
			adminID = &actor.AdminID
		}
		batchID, err := q.InsertCardBatch(ctx, sqlcgen.InsertCardBatchParams{
			SkuID: skuID, Label: label, ImportedCount: int32(len(newHashes)), CreatedByAdminID: adminID,
		})
		if err != nil {
			return err
		}
		inserted, err := q.InsertCards(ctx, sqlcgen.InsertCardsParams{
			SkuID: skuID, BatchID: batchID, Hashes: newHashes, Contents: newContents,
		})
		if err != nil {
			return err
		}
		result.BatchID = batchID
		result.Imported = int(inserted)
		return s.audit(ctx, q, actor, "cards.import", fmt.Sprintf("%s +%d（%s）", sku.Code, inserted, label))
	})
	if err != nil {
		return ImportResult{}, err
	}
	return result, nil
}

// CardStock 是一个自动发卡规格的库存概览。
type CardStock struct {
	SkuID         int32
	SkuCode       string
	SkuName       string
	SkuStatus     string
	ProductID     int32
	ProductName   string
	ProductStatus string
	Available     int
	Reserved      int
	Sold          int
}

// ListCardStock 返回全部自动发卡规格的库存概览。
func (s *Service) ListCardStock(ctx context.Context) ([]CardStock, error) {
	rows, err := s.queries.ListCardStock(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]CardStock, 0, len(rows))
	for _, r := range rows {
		out = append(out, CardStock{
			SkuID: r.SkuID, SkuCode: r.Code, SkuName: r.SkuName, SkuStatus: string(r.SkuStatus),
			ProductID: r.ProductID, ProductName: r.ProductName, ProductStatus: string(r.ProductStatus),
			Available: int(r.Available), Reserved: int(r.Reserved), Sold: int(r.Sold),
		})
	}
	return out, nil
}

// CardBatch 是一个导入批次。
type CardBatch struct {
	ID          int32
	SkuID       int32
	SkuCode     string
	SkuName     string
	ProductName string
	Label       string
	Imported    int
	Available   int
	Reserved    int
	Sold        int
	CreatedAt   time.Time
}

// ListCardBatches 分页返回导入批次；skuID 为 nil 表示全部规格。
func (s *Service) ListCardBatches(ctx context.Context, skuID *int32, page Page) ([]CardBatch, int, error) {
	limit, offset := page.normalize(20, 100)
	rows, err := s.queries.ListCardBatches(ctx, sqlcgen.ListCardBatchesParams{SkuID: skuID, PageSize: limit, PageOffset: offset})
	if err != nil {
		return nil, 0, err
	}
	out := make([]CardBatch, 0, len(rows))
	total := 0
	for _, r := range rows {
		total = int(r.Total)
		out = append(out, CardBatch{
			ID: r.ID, SkuID: r.SkuID, SkuCode: r.SkuCode, SkuName: r.SkuName, ProductName: r.ProductName, Label: r.Label,
			Imported: int(r.ImportedCount), Available: int(r.Available), Reserved: int(r.Reserved), Sold: int(r.Sold),
			CreatedAt: r.CreatedAt,
		})
	}
	return out, total, nil
}

// Card 是一张卡密（后台视图，含解密后的内容）。
type Card struct {
	ID         int64
	SkuID      int32
	SkuCode    string
	SkuName    string
	BatchID    int32
	BatchLabel string
	Content    string
	Status     string
	OrderNo    string
	SoldAt     *time.Time
	CreatedAt  time.Time
}

// CardFilter 是卡密列表的筛选条件。
type CardFilter struct {
	SkuID   *int32
	BatchID *int32
	Status  string
}

// ListCards 分页返回卡密。
func (s *Service) ListCards(ctx context.Context, filter CardFilter, page Page) ([]Card, int, error) {
	limit, offset := page.normalize(50, 200)
	params := sqlcgen.ListCardsParams{SkuID: filter.SkuID, BatchID: filter.BatchID, PageSize: limit, PageOffset: offset}
	if filter.Status != "" {
		status := sqlcgen.CardStatus(filter.Status)
		if !status.Valid() {
			return nil, 0, domain.FieldError("status", "状态无效")
		}
		params.Status = &status
	}
	rows, err := s.queries.ListCards(ctx, params)
	if err != nil {
		return nil, 0, err
	}
	out := make([]Card, 0, len(rows))
	total := 0
	for _, r := range rows {
		total = int(r.Total)
		content, err := s.Keyring.Decrypt(crypto.FieldCardContent, r.ContentEnc)
		if err != nil {
			return nil, 0, fmt.Errorf("解密卡密 %d: %w", r.ID, err)
		}
		out = append(out, Card{
			ID: r.ID, SkuID: r.SkuID, SkuCode: r.SkuCode, SkuName: r.SkuName, BatchID: r.BatchID, BatchLabel: r.BatchLabel,
			Content: content, Status: string(r.Status), OrderNo: deref(r.OrderNo), SoldAt: r.SoldAt, CreatedAt: r.CreatedAt,
		})
	}
	return out, total, nil
}

// DeleteCards 删除可售状态的卡密，返回实际删除数量。
// 锁定中的卡密属于待付订单，已售的是交付凭据，二者会被跳过。
func (s *Service) DeleteCards(ctx context.Context, actor domain.Actor, ids []int64) (int, error) {
	if len(ids) == 0 || len(ids) > maxCardsPerBulk {
		return 0, domain.Errorf(domain.CodeInvalidInput, "请选择 1–%d 张卡密", maxCardsPerBulk)
	}
	deleted := 0
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		rows, err := q.DeleteAvailableCards(ctx, ids)
		if err != nil {
			return err
		}
		deleted = len(rows)
		if deleted == 0 {
			return nil
		}
		return s.audit(ctx, q, actor, "cards.delete", fmt.Sprintf("删除 %d 张可售卡密", deleted))
	})
	return deleted, err
}
