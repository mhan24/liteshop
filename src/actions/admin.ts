"use server";

import { revalidatePath } from "next/cache";
import { and, eq, inArray, sql } from "drizzle-orm";
import { DatabaseError } from "pg";
import { z } from "zod";
import { isUniqueViolation } from "@/server/db-tx";
import { db } from "@/db";
import { productDeletionVersion } from "@/server/catalog";
import { categories, cards, orderItems, orders, products, skus } from "@/db/schema";
import { adminFormError, auditAdminWrite, AdminInputError, type AdminActionResult, withAdmin, withOwner } from "@/server/admin-form";
import { normalizeHttpUrl, normalizeSiteOrigin } from "@/lib/http-url";
import { isPositiveInt32, textFormError } from "@/lib/form-data";
import { toMinorUnits } from "@/lib/money";
import { isPostgresText } from "@/lib/postgres-text";
import { encryptSecret, revealSecret } from "@/lib/secret-box";
import {
  audit,
  endAdminSession,
  changeAdminCredentials,
  loginAdmin,
  type AdminSession,
} from "@/server/admin-auth";
import {
  adminCloseOrder,
  resolveReconcilingAsNotCreated,
  resolveReconcilingAsPaid,
  retryDelivery,
  type RecordOrderAudit,
} from "@/server/orders";
import { sendTestEmail, validSmtpSender } from "@/server/mail";
import { sendTestNotification } from "@/server/notify";
import {
  DEFAULT_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  validLitepayCurrencies,
} from "@/server/payments/litepay";
import { configVersion, updateConfig, type AppConfig, type ConfigGroup } from "@/server/settings";

/** 管理后台 Server Actions（统一 useActionState 内联反馈，POST 直返，无 GET 重定向） */

function revalidateStorefront(): void {
  revalidatePath("/", "layout");
}

/* ===== 登录 / 登出 ===== */

export async function loginAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  const submittedName = formData.get("username");
  const username = typeof submittedName === "string" ? submittedName.trim() : "";
  const password = formData.get("password");
  if (!username || !isPostgresText(username) || typeof password !== "string" || !password)
    return { ok: false, message: "请输入用户名与密码" };
  const formError = textFormError(formData);
  if (formError) return { ok: false, message: formError };
  try {
    const session = await loginAdmin(username, password);
    if (!session) return { ok: false, message: "用户名或密码错误（连续失败 5 次将锁定 15 分钟）" };
    return { ok: true, message: "登录成功" };
  } catch (error) {
    return adminFormError(error);
  }
}

export async function logoutAction(): Promise<void> {
  await endAdminSession();
}

/* ===== 分类 ===== */

function readEditVersion(form: FormData) {
  const version = Number(form.get("editVersion"));
  if (!isPositiveInt32(version))
    throw new AdminInputError("请刷新商品页后再操作。");
  return version;
}

const categorySchema = z.object({
  name: z.string().trim().min(1).max(50),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
    .optional(),
  description: z.string().max(500).optional(),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
});

export async function saveCategoryAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withAdmin(formData, async (session) => {
    const parsed = categorySchema.safeParse({
      name: formData.get("name"),
      slug: String(formData.get("slug") ?? "").trim() || undefined,
      description: formData.get("description") ?? undefined,
      sortOrder: formData.get("sortOrder") ?? undefined,
    });
    if (!parsed.success) return { ok: false, message: "请填写分类名称；URL 标识仅支持小写字母、数字和短横线" };
    const slug =
      parsed.data.slug ??
      (parsed.data.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || `cat-${crypto.randomUUID()}`);
    try {
      const error = await db.transaction(async (tx) => {
        let savedSlug = slug;
        if (formData.has("id")) {
          const id = Number(formData.get("id"));
          if (!isPositiveInt32(id)) return { ok: false, message: "分类无效" };
          const [row] = await tx.update(categories)
            .set({ ...parsed.data, slug: formData.has("slug") ? slug : undefined,
              updatedAt: new Date(), editVersion: sql`${categories.editVersion} + 1` })
            .where(and(eq(categories.id, id), eq(categories.editVersion, readEditVersion(formData))))
            .returning({ slug: categories.slug });
          if (!row) return { ok: false, message: "分类已变更或被删除，请刷新后核对。" };
          savedSlug = row.slug;
        } else {
          await tx.insert(categories).values({ ...parsed.data, slug });
        }
        await auditAdminWrite(tx, session, "category.save", savedSlug);
        return null;
      });
      if (error) return error;
    } catch (error) {
      if (isUniqueViolation(error, "categories_slug_unique")) return { ok: false, message: "分类 URL 标识已被使用" };
      throw error;
    }
    revalidateStorefront();
    return { ok: true, message: "分类已保存" };
  });
}

export async function deleteCategoryAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withAdmin(formData, async (session) => {
    const id = Number(formData.get("id"));
    if (!isPositiveInt32(id)) return { ok: false, message: "参数错误" };
    const error = await db.transaction(async (tx) => {
      const [category] = await tx.select({ id: categories.id }).from(categories)
        .where(and(eq(categories.id, id), eq(categories.editVersion, readEditVersion(formData)))).for("update");
      if (!category) return { ok: false, message: "分类已变更或被删除，请刷新后核对。" };
      await tx.update(products).set({ categoryId: null, editVersion: sql`${products.editVersion} + 1`, updatedAt: new Date() })
        .where(eq(products.categoryId, id));
      await tx.delete(categories).where(eq(categories.id, id));
      await auditAdminWrite(tx, session, "category.delete", String(id));
      return null;
    });
    if (error) return error;
    revalidateStorefront();
    return { ok: true, message: "分类已删除，其下商品已保留并设为无分类" };
  });
}

/* ===== 商品 ===== */

const productSchema = z.object({
  name: z.string().trim().min(1).max(200),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,127}$/),
  description: z.string().max(20_000).optional(),
  status: z.enum(["on", "off"]).optional(),
  imageUrl: z.string().trim().max(2000).refine(value => !value || normalizeHttpUrl(value) !== null)
    .transform(value => value || null).optional(),
  seoDescription: z.string().trim().max(300).transform(value => value || null).optional(),
  categoryId: z.string().trim().transform(value => value ? Number(value) : null).pipe(z.int32().positive().nullable()).optional(),
});

function parseProductForm(formData: FormData): z.infer<typeof productSchema> | null {
  return productSchema.safeParse(Object.fromEntries(formData)).data ?? null;
}

export async function createProductAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withAdmin(formData, async (session) => {
    const input = parseProductForm(formData);
    if (!input) return { ok: false, message: "请检查商品名称、URL 标识和图片链接" };
    try {
      const sku = parseSkuForm(formData);
      if (!sku) return { ok: false, message: "请检查首个规格的名称、编码、单价和交付设置" };
      await db.transaction(async (tx) => {
        const [product] = await tx.insert(products).values(input).returning({ id: products.id });
        await tx.insert(skus).values({ ...sku, productId: product!.id });
        await auditAdminWrite(tx, session, "product.create", input.slug);
      });
    } catch (error) {
      if (isUniqueViolation(error, "products_slug_unique")) return { ok: false, message: "商品 URL 标识已被使用" };
      if (isUniqueViolation(error, "skus_code_unique")) return { ok: false, message: "规格编码已被使用" };
      throw error;
    }
    revalidateStorefront();
    return { ok: true, message: "商品已创建" };
  });
}

export async function updateProductAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withAdmin(formData, async (session) => {
    const id = Number(formData.get("id"));
    if (!isPositiveInt32(id)) return { ok: false, message: "参数错误" };
    const input = parseProductForm(formData);
    if (!input) return { ok: false, message: "商品信息不合法，请检查各字段格式" };
    try {
      const error = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(products)
          .set({ ...input, updatedAt: new Date(), editVersion: sql`${products.editVersion} + 1` })
          .where(and(eq(products.id, id), eq(products.editVersion, readEditVersion(formData))))
          .returning({ id: products.id });
        if (!updated) return { ok: false, message: "商品已变更或被删除，请刷新后核对。" };
        await auditAdminWrite(tx, session, "product.update", input.slug);
        return null;
      });
      if (error) return error;
    } catch (error) {
      if (isUniqueViolation(error, "products_slug_unique")) return { ok: false, message: "商品 URL 标识已被使用" };
      throw error;
    }
    revalidateStorefront();
    return { ok: true, message: "商品已保存" };
  });
}

export async function deleteProductAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withAdmin(formData, async (session) => {
    const id = Number(formData.get("id"));
    if (!isPositiveInt32(id)) return { ok: false, message: "参数错误" };
    const result = await db.transaction(async (tx) => {
      const [product] = await tx.select({ editVersion: products.editVersion })
        .from(products).where(eq(products.id, id)).for("update");
      if (!product) return "商品已被删除，请刷新后核对。";
      const variants = await tx.select({ id: skus.id, editVersion: skus.editVersion }).from(skus)
        .where(eq(skus.productId, id)).orderBy(skus.id).for("no key update");
      if (formData.get("editVersion") !== productDeletionVersion(product.editVersion, variants))
        return "商品、规格或库存已变更，请刷新后核对。";
      const [used] = await tx.select({ status: cards.status }).from(cards).innerJoin(skus, eq(cards.skuId, skus.id))
        .where(and(eq(skus.productId, id), inArray(cards.status, ["reserved", "sold"]))).limit(1);
      if (used) return used.status === "sold"
        ? "该商品已有售出卡密，须保留批次与交付记录。如需停售，请下架。"
        : "该商品仍有卡密被未完成订单锁定，请先下架";
      // 未完成订单可能已经缺卡，仍需商品关联来补货发卡。
      const [openItem] = await tx.select({ id: orderItems.id }).from(orderItems)
        .innerJoin(orders, eq(orders.id, orderItems.orderId))
        .where(and(eq(orderItems.productId, id), inArray(orders.status, ["pending", "reconciling", "paid"])))
        .limit(1);
      if (openItem) return "该商品仍有关联的未完成订单，请先下架，待订单处理结束后再删除";
      await tx.delete(products).where(eq(products.id, id));
      await auditAdminWrite(tx, session, "product.delete", String(id));
      return null;
    });
    if (result) return { ok: false, message: result };
    revalidateStorefront();
    return { ok: true, message: "商品及关联卡密已删除" };
  });
}

const skuPriceUsd = z.string().regex(/^(?:\d{1,6}|\d{0,6}\.\d{1,2})$/)
  .transform((usd) => toMinorUnits(usd.startsWith(".") ? `0${usd}` : usd));

const skuSchema = z.object({
  code: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  name: z.string().trim().min(1).max(100),
  priceCents: z.coerce.number().int().min(1).max(99_999_999),
  status: z.enum(["on", "off"]),
  fulfillmentType: z.enum(["auto", "manual"]),
  manualStock: z.coerce.number().int().min(0).max(1_000_000),
  inputFields: z.array(z.string().min(1).max(50).refine(isPostgresText)).max(10),
});

function parseSkuForm(form: FormData) {
  const fulfillmentType = form.get("fulfillmentType");
  const fields = String(form.get("inputFields") ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (fields.some((field) => field === "prototype" || field in Object.prototype) || new Set(fields).size !== fields.length) return null;
  const priceCents = skuPriceUsd.safeParse(form.get("priceUsd")).data;
  return skuSchema.safeParse({
    code: form.get("code"), name: form.get("skuName"), priceCents,
    status: form.get("skuStatus"), fulfillmentType,
    manualStock: fulfillmentType === "manual" ? (form.get("manualStock") || 0) : 0,
    inputFields: fulfillmentType === "manual" ? fields : [],
  }).data ?? null;
}

export async function saveSkuAction(_prev: AdminActionResult | null, form: FormData): Promise<AdminActionResult> {
  return withAdmin(form, async (session) => {
    const sku = parseSkuForm(form);
    const productId = Number(form.get("productId"));
    if (!sku || !isPositiveInt32(productId)) return { ok: false, message: "请检查规格编码、单价、库存和交付字段" };
    const { manualStock, ...details } = sku;
    try {
      const error = await db.transaction(async (tx) => {
        if (form.has("skuId")) {
          const id = Number(form.get("skuId"));
          const version = readEditVersion(form);
          const delta = Number(form.get("stockDelta") || 0);
          if (!isPositiveInt32(id)) return { ok: false, message: "规格编号无效，请刷新后重试。" };
          if (!Number.isInteger(delta) || Math.abs(delta) > 1_000_000) {
            return { ok: false, message: "库存调整量须为整数，绝对值不超过 100 万" };
          }
          const [updated] = await tx.update(skus).set({
            ...details,
            inputFields: form.has("inputFields") ? details.inputFields : undefined,
            editVersion: sql`${skus.editVersion} + 1`,
            manualStock: details.fulfillmentType === "manual" ? sql`${skus.manualStock} + ${delta}` : undefined,
          }).where(and(eq(skus.id, id), eq(skus.productId, productId), eq(skus.editVersion, version),
            eq(skus.fulfillmentType, sku.fulfillmentType), sql`${skus.manualStock} + ${delta} >= 0`)).returning({id: skus.id});
          if (!updated) return { ok: false, message: "规格已变更或可售库存不足，请刷新后核对" };
        } else {
          await tx.insert(skus).values({ ...details, manualStock, productId });
        }
        await auditAdminWrite(tx, session, "sku.save", sku.code);
        return null;
      });
      if (error) return error;
    } catch (error) {
      if (isUniqueViolation(error, "skus_code_unique")) return { ok: false, message: "规格编码已被使用" };
      throw error;
    }
    revalidateStorefront();
    return { ok: true, message: "规格已保存" };
  });
}

/* ===== 卡密 ===== */

export async function importCardsAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withAdmin(formData, async (session) => {
    const skuId = Number(formData.get("skuId"));
    const label = String(formData.get("label") ?? "").trim();
    const content = String(formData.get("content") ?? "");
    if (!isPostgresText(label) || !isPostgresText(content))
      return { ok: false, message: "批次名称或卡密含有无法保存的字符，请检查后再导入。" };
    const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!isPositiveInt32(skuId) || !label || label.length > 100 || !lines.length) {
      return { ok: false, message: "请选择规格、填写批次名称，并粘贴卡密（每行一条）" };
    }
    if (lines.length > 10_000) return { ok: false, message: "单次最多导入 10000 条" };
    const inserted = await db.transaction(async (tx) => {
      // 同一规格逐批入库，避免交叉批次按相反顺序等待唯一索引。
      const [sku] = await tx.select({ type: skus.fulfillmentType }).from(skus).where(eq(skus.id, skuId)).for("no key update");
      if (sku?.type !== "auto") return null;
      // ON CONFLICT 在分配 serial 编号后才跳过。先在规格锁内筛掉已入库的卡。
      const { rowCount } = await tx.execute(sql`
        WITH fresh AS (
          SELECT input.content, input.position
          FROM unnest(${sql.param([...new Set(lines)])}::text[]) WITH ORDINALITY AS input(content, position)
          WHERE NOT EXISTS (SELECT FROM cards WHERE sku_id = ${skuId} AND content = input.content)
        ), batch AS (
          INSERT INTO card_batches (sku_id, label)
          SELECT ${skuId}, ${label} WHERE EXISTS (SELECT FROM fresh)
          RETURNING id
        )
        INSERT INTO cards (sku_id, batch_id, content)
        SELECT ${skuId}, batch.id, fresh.content FROM fresh CROSS JOIN batch ORDER BY fresh.position
      `).catch((error: unknown) => {
        const cause = error instanceof Error ? error.cause : null;
        if (cause instanceof DatabaseError && cause.code === "54000" &&
            (cause.constraint === "cards_sku_content_uq" || cause.routine === "index_form_tuple_context"))
          throw new AdminInputError("单条卡密过长，无法建立去重索引。请核对卡密是否按行分隔，整批均未导入。");
        throw error;
      });
      const count = rowCount ?? 0;
      if (count) await tx.update(skus).set({ editVersion: sql`${skus.editVersion} + 1` }).where(eq(skus.id, skuId));
      await auditAdminWrite(tx, session, "cards.import", `${skuId} x${count}`);
      return count;
    });
    if (inserted === null) return { ok: false, message: "请选择自动发卡规格" };
    const skipped = lines.length - inserted;
    revalidateStorefront();
    return {
      ok: true,
      message: skipped > 0 ? `已导入 ${inserted} 条，跳过重复 ${skipped} 条` : `已导入 ${inserted} 条`,
    };
  });
}

export async function deleteCardAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withAdmin(formData, async (session) => {
    const id = Number(formData.get("id"));
    if (!isPositiveInt32(id)) return { ok: false, message: "参数错误" };
    // 只允许删除未售未锁的卡：reserved 属于待付订单，sold 是交付凭据
    const error = await db.transaction(async (tx) => {
      const deleted = await tx
        .delete(cards)
        .where(and(eq(cards.id, id), eq(cards.status, "available")))
        .returning({ id: cards.id });
      if (!deleted[0]) return { ok: false, message: "仅可删除可售状态的卡密，已锁定或已售出的不可删除" };
      await auditAdminWrite(tx, session, "cards.delete", String(id));
      return null;
    });
    if (error) return error;
    revalidateStorefront();
    return { ok: true, message: "卡密已删除" };
  });
}

/* ===== 订单操作 ===== */

function withOrderUpdate(form: FormData, update: (orderNo: string, record: RecordOrderAudit) => Promise<AdminActionResult>) {
  return withAdmin(form, async (session) => {
    const result = await update(String(form.get("orderNo") ?? ""), (tx, action, detail) => auditAdminWrite(tx, session, action, detail));
    // 核实或重试可能只完成部分明细，也要同步当前待办。
    revalidatePath("/admin", "layout");
    return result;
  });
}

export async function closeOrderAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOrderUpdate(formData, adminCloseOrder);
}

export async function resolveReconcilingAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOrderUpdate(formData, async (orderNo, recordAudit) => {
    const decision = formData.get("asPaid");
    if (decision !== "1" && decision !== "0") return { ok: false, message: "请选择核实结果" };
    return decision === "1"
      ? resolveReconcilingAsPaid(orderNo, recordAudit)
      : resolveReconcilingAsNotCreated(orderNo, recordAudit);
  });
}

export async function retryDeliveryAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOrderUpdate(formData, retryDelivery);
}

/* ===== 支付网关（LitePay，单实例） ===== */

function saveSettingsGroup(form: FormData, group: ConfigGroup, owner: AdminSession, detail: string,
  patch: (current: AppConfig) => Partial<AppConfig>) {
  return updateConfig((current) => {
    if (form.get("editVersion") !== configVersion(current, group))
      throw new AdminInputError("这组设置已更新，请刷新页面核对后再保存。");
    return patch(current);
  }, (tx) => auditAdminWrite(tx, owner, `settings.${group}`, detail));
}

/** 凭据输入框语义：留空 = 保持原值；__CLEAR__ = 清除；其它 = 加密后替换 */
function nextSecret(submitted: string, existing: string, requiredMessage?: string, changedDestination?: string): string {
  if (!submitted && existing && changedDestination) throw new AdminInputError(changedDestination);
  const value = submitted === "__CLEAR__" ? "" : submitted === "" ? existing : encryptSecret(submitted);
  if (requiredMessage && !revealSecret(value)) throw new AdminInputError(requiredMessage);
  return value;
}

/**
 * 保存 LitePay 网关配置：地址、接口令牌、订单有效期、收银台币种与重选开关。
 * 令牌不回显：留空 = 保持原值，输入 __CLEAR__ 表示清除。
 */
export async function saveLitepayAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOwner(formData, async (session) => {

    const enabled = String(formData.get("litepayEnabled") ?? "") === "on";
    const apiBaseRaw = String(formData.get("litepayApiBase") ?? "").trim();
    const submitted = String(formData.get("litepayToken") ?? "").trim();
    const timeoutSeconds = Number(formData.get("litepayTimeout") ?? DEFAULT_TIMEOUT_SECONDS);
    const currencies = String(formData.get("litepayCurrencies") ?? "").trim();
    const reselect = String(formData.get("litepayReselect") ?? "") === "on";

    const apiBase = apiBaseRaw === "" ? "" : normalizeSiteOrigin(apiBaseRaw);
    if (!validLitepayCurrencies(currencies)) return { ok: false, message: "收银台币种列表最多 64 个 UTF-8 字节，请缩短后保存。" };
    if (apiBase === null) return { ok: false, message: "网关地址请只填 http(s) 协议、域名与可选端口" };
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < MIN_TIMEOUT_SECONDS || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
      return { ok: false, message: `订单有效期需为 ${MIN_TIMEOUT_SECONDS}–${MAX_TIMEOUT_SECONDS} 秒之间的整数` };
    }
    if (enabled && !apiBase) {
      return { ok: false, message: "启用网关前请填写网关地址与接口令牌（已保存的令牌留空即可沿用）" };
    }

    await saveSettingsGroup(formData, "litepay", session, `enabled=${enabled}`, (current) => ({
      litepayEnabled: enabled,
      litepayApiBase: apiBase,
      litepayTokenEnc: nextSecret(submitted, current.litepayTokenEnc, enabled ? "启用网关前请填写有效的接口令牌" : undefined,
        current.litepayApiBase !== apiBase ? "网关地址已更改，请填写该网关的接口令牌，或输入 __CLEAR__ 清除旧令牌。" : undefined),
      litepayTimeoutSeconds: timeoutSeconds,
      litepayCurrencies: currencies,
      litepayReselect: reselect,
    }));
    revalidateStorefront();
    return {
      ok: true,
      message: enabled ? "支付网关配置已保存并启用" : "支付网关配置已保存（当前停用，前台无法下单）",
    };
  });
}

/* ===== 站点设置 ===== */

export async function saveSiteSettingsAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOwner(formData, async (session) => {
    const siteName = String(formData.get("siteName") ?? "").trim();
    const rawSiteUrl = String(formData.get("siteUrl") ?? "").trim();
    const siteUrl = rawSiteUrl ? normalizeSiteOrigin(rawSiteUrl) : "";
    const supportUrl = String(formData.get("supportUrl") ?? "").trim();
    const threshold = Number(formData.get("threshold") ?? 5);

    // 先全部校验，再一次性写入：不会出现「站点名已改、地址校验失败」的半保存状态
    if (siteName.length > 50) return { ok: false, message: "店铺名称最多 50 个字符，请缩短后保存。" };
    if (siteUrl === null) return { ok: false, message: "请填写站点根地址，例如 https://shop.example.com" };
    if (supportUrl && !normalizeHttpUrl(supportUrl)) return { ok: false, message: "客服地址需为 http:// 或 https:// 链接" };
    if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100_000) {
      return { ok: false, message: "低库存提醒阈值需为非负整数" };
    }

    await saveSettingsGroup(formData, "site", session, siteName || "site",
      () => ({ siteName, siteUrl, supportUrl, lowStockThreshold: threshold }));
    revalidateStorefront();
    return { ok: true, message: "站点设置已保存" };
  });
}

/* ===== Turnstile 人机验证 ===== */

export async function saveTurnstileAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOwner(formData, async (session) => {
    const enabled = String(formData.get("tsEnabled") ?? "") === "on";
    const siteKey = String(formData.get("tsSiteKey") ?? "").trim();
    const fallback = String(formData.get("tsFallback") ?? "") === "on";
    const submitted = String(formData.get("tsSecretKey") ?? "").trim();

    // 强制校验要求两把 Key 齐备；缺一会 widget 渲染不出来、下单被全量拒绝
    if (enabled && siteKey === "") {
      return { ok: false, message: "启用人机验证需填写 Site Key 与 Secret Key" };
    }
    await saveSettingsGroup(formData, "turnstile", session, `enabled=${enabled} fallback=${fallback}`, (current) => ({
      turnstileEnabled: enabled,
      turnstileSiteKey: siteKey,
      turnstileSecretEnc: nextSecret(submitted, current.turnstileSecretEnc, enabled ? "启用人机验证需填写有效的 Secret Key" : undefined,
        current.turnstileSiteKey !== siteKey ? "Site Key 已更改，请填写配对的 Secret Key，或输入 __CLEAR__ 清除旧密钥。" : undefined),
      turnstileFallback: fallback,
    }));
    revalidateStorefront();
    return { ok: true, message: "人机验证设置已保存" };
  });
}

/* ===== SMTP ===== */

export async function saveSmtpAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOwner(formData, async (session) => {
    const enabled = String(formData.get("smtpEnabled") ?? "") === "on";
    const host = String(formData.get("smtpHost") ?? "").trim();
    const port = Number(formData.get("smtpPort") ?? 465);
    const from = String(formData.get("smtpFrom") ?? "").trim();
    const user = String(formData.get("smtpUser") ?? "").trim();
    const pass = String(formData.get("smtpPass") ?? "");
    const secure = formData.get("smtpSecure") === "on";
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, message: "SMTP 端口无效，需为 1–65535 之间的整数" };
    if (enabled) {
      if (!host) return { ok: false, message: "启用邮件通知需填写 SMTP 服务器地址" };
      if (!validSmtpSender(from)) {
        return { ok: false, message: "发件人邮箱格式无效" };
      }
    }
    await saveSettingsGroup(formData, "smtp", session, `enabled=${enabled}`, (current) => ({
      smtpEnabled: enabled,
      smtpHost: host,
      smtpPort: port,
      smtpSecure: secure,
      smtpUser: user,
      smtpPassEnc: nextSecret(pass, current.smtpPassEnc, enabled && user ? "启用 SMTP 认证需填写有效的密码。" : undefined,
        current.smtpHost.toLowerCase() !== host.toLowerCase() || current.smtpPort !== port || current.smtpSecure !== secure || current.smtpUser !== user
          ? "邮件服务器或认证设置已更改，请重新填写密码，或输入 __CLEAR__ 清除旧密码。" : undefined),
      smtpFrom: from,
    }));
    revalidatePath("/admin/settings");
    return { ok: true, message: "邮件设置已保存" };
  });
}

/* ===== 运营通知（Telegram） ===== */

export async function saveTelegramAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOwner(formData, async (session) => {
    const enabled = String(formData.get("tgEnabled") ?? "") === "on";
    const chatId = String(formData.get("tgChatId") ?? "").trim();
    const submitted = String(formData.get("tgToken") ?? "").trim();
    if (chatId && !/^-?\d{1,20}$|^@[A-Za-z0-9_]{5,32}$/.test(chatId)) {
      return { ok: false, message: "Chat ID 应为数字（群组以 - 开头）或 @频道名" };
    }
    if (enabled && !chatId) return { ok: false, message: "启用通知需填写 Bot Token 与 Chat ID" };
    await saveSettingsGroup(formData, "telegram", session, `enabled=${enabled}`, (current) => ({
      telegramEnabled: enabled,
      telegramBotTokenEnc: nextSecret(submitted, current.telegramBotTokenEnc, enabled ? "启用通知需填写 Bot Token" : undefined),
      telegramChatId: chatId,
    }));
    revalidatePath("/admin/settings");
    return { ok: true, message: enabled ? "通知设置已保存，可发送测试消息验证" : "通知设置已保存（当前停用）" };
  });
}

export async function sendTestNotificationAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOwner(formData, async (session) => {
    const r = await sendTestNotification();
    await audit("settings.telegram_test", r.ok ? "ok" : (r.error ?? ""), session.username);
    return r.ok ? { ok: true, message: "测试消息已发送，请在 Telegram 查看" } : { ok: false, message: `发送失败：${r.error}` };
  });
}

export async function sendTestEmailAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOwner(formData, async (session) => {
    const to = String(formData.get("testTo") ?? "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { ok: false, message: "请输入有效的测试收件邮箱" };
    const result = await sendTestEmail(to);
    await audit("settings.smtp_test", to, session.username);
    return result.ok
      ? { ok: true, message: `测试邮件已发送至 ${to}` }
      : { ok: false, message: `发送失败：${result.error ?? "未知错误"}` };
  });
}

/* ===== 管理员凭据 ===== */

export async function changeCredentialsAction(
  _prev: AdminActionResult | null,
  formData: FormData
): Promise<AdminActionResult> {
  return withOwner(formData, async (session) => {
    const currentPassword = String(formData.get("currentPassword") ?? "");
    const newUsername = String(formData.get("newUsername") ?? "").trim();
    const newPassword = String(formData.get("newPassword") ?? "");
    if (!currentPassword) return { ok: false, message: "请输入当前密码" };
    if (!newPassword && !newUsername) return { ok: false, message: "没有需要修改的内容" };
    if (newUsername.length > 64) return { ok: false, message: "用户名最多 64 个字符" };
    if (newPassword && newPassword.length < 8) return { ok: false, message: "新密码至少 8 位" };

    try {
      if (!await changeAdminCredentials(session, currentPassword, newUsername, newPassword)) {
        return { ok: false, message: "当前密码不正确" };
      }
    } catch (error) {
      if (isUniqueViolation(error, "admins_username_unique")) return { ok: false, message: "用户名已被使用" };
      throw error;
    }
    await endAdminSession();
    return { ok: true, message: "凭据已更新，请重新登录" };
  });
}
