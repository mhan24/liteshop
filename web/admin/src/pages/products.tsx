import {
  Badge, Button, Card, CardContent, CardHeader, CardTitle, ConfirmDialog, EmptyState, Field, Input, Money, Notice, PageHeader, Pagination, Select, Switch,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tabs, TabsContent, TabsList, TabsTrigger, Textarea, isApiError, unwrap,
} from "@liteshop/shared";
import { keepPreviousData, queryOptions, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, FolderTree, Package, Pencil, Plus, Search, Trash2, Upload } from "lucide-react";
import { useState, type FormEvent } from "react";
import { FormDialog, QueryState, useAct } from "../components/common";
import { api, centsToInput, PAGE_SIZE, parseCents, type Category, type Product, type Sku } from "../lib/api";
import { ImportCardsDialog } from "./inventory";

export const categoriesQuery = queryOptions({
  queryKey: ["categories"] as const,
  queryFn: async () => (await unwrap(api.GET("/api/admin/categories"))).items ?? [],
});

const StatusBadge = ({ status }: { status: "on" | "off" }) =>
  status === "on" ? <Badge variant="success" dot>在售</Badge> : <Badge variant="secondary">已下架</Badge>;

export function ProductsPage() {
  const [tab, setTab] = useState("products");
  return (
    <div className="space-y-6">
      <PageHeader title="商品管理" desc="商品由一个或多个规格组成；价格、库存与交付方式都设置在规格上。" />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="products">商品</TabsTrigger>
          <TabsTrigger value="categories">分类</TabsTrigger>
        </TabsList>
        <TabsContent value="products"><ProductList /></TabsContent>
        <TabsContent value="categories"><Categories /></TabsContent>
      </Tabs>
    </div>
  );
}

// ---- 商品列表 ----

function ProductList() {
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [keyword, setKeyword] = useState("");
  const [filters, setFilters] = useState<{ q: string; categoryId: string; status: "" | "on" | "off" }>({ q: "", categoryId: "", status: "" });
  const [creating, setCreating] = useState(false);
  const categories = useQuery(categoriesQuery);
  const products = useQuery({
    queryKey: ["products", filters, page] as const,
    queryFn: () =>
      unwrap(api.GET("/api/admin/products", {
        params: { query: { page, pageSize: PAGE_SIZE, q: filters.q || undefined, status: filters.status || undefined, categoryId: filters.categoryId ? Number(filters.categoryId) : undefined } },
      })),
    placeholderData: keepPreviousData,
  });
  const setFilter = (patch: Partial<typeof filters>) => { setPage(1); setFilters((f) => ({ ...f, ...patch })); };
  const onSearch = (event: FormEvent) => { event.preventDefault(); setFilter({ q: keyword.trim() }); };

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="flex flex-wrap items-end gap-4 p-4">
          <form onSubmit={onSearch} className="flex min-w-56 flex-1 gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="商品名称 / 标识" aria-label="搜索商品" maxLength={100} className="pl-9" />
            </div>
            <Button type="submit" variant="outline">搜索</Button>
          </form>
          <Select aria-label="分类" value={filters.categoryId} onChange={(e) => setFilter({ categoryId: e.target.value })} className="w-40">
            <option value="">全部分类</option>
            {(categories.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <Select aria-label="状态" value={filters.status} onChange={(e) => setFilter({ status: e.target.value as "" | "on" | "off" })} className="w-32">
            <option value="">全部状态</option>
            <option value="on">在售</option>
            <option value="off">已下架</option>
          </Select>
          <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />新建商品</Button>
        </CardContent>
      </Card>

      <QueryState query={products}>
        {(data) => {
          const items = data.items ?? [];
          return (
            <>
              <Card>
                <CardContent className="p-0">
                  {items.length === 0 ? (
                    <EmptyState icon={<Package />} title="没有商品" description="新建商品后再为它添加规格，买家才能购买。" />
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>商品</TableHead>
                            <TableHead>分类</TableHead>
                            <TableHead>状态</TableHead>
                            <TableHead className="text-right">规格数</TableHead>
                            <TableHead className="text-right">最低价</TableHead>
                            <TableHead className="text-right">排序</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {items.map((p) => (
                            <TableRow key={p.id}>
                              <TableCell>
                                <Link to="/products/$id" params={{ id: String(p.id) }} className="text-sm font-semibold text-primary no-underline hover:underline">{p.name}</Link>
                                <p className="font-mono-num mt-0.5 text-[11px] text-muted-foreground">{p.slug}</p>
                              </TableCell>
                              <TableCell className="text-xs">{p.categoryName || <span className="text-muted-foreground">未分类</span>}</TableCell>
                              <TableCell><StatusBadge status={p.status} /></TableCell>
                              <TableCell className="font-mono-num text-right text-xs">
                                {p.skuCount === 0 ? <Badge variant="warning">无规格</Badge> : p.skuCount}
                              </TableCell>
                              <TableCell className="text-right">{p.skuCount > 0 ? <Money cents={p.minPriceCents} className="text-sm" /> : "—"}</TableCell>
                              <TableCell className="font-mono-num text-right text-xs text-muted-foreground">{p.sortOrder}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </CardContent>
              </Card>
              <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} onPageChange={setPage} disabled={products.isFetching} />
            </>
          );
        }}
      </QueryState>
      {creating && (
        <ProductDialog categories={categories.data ?? []} onClose={() => setCreating(false)}
          onSaved={(p) => void navigate({ to: "/products/$id", params: { id: String(p.id) } })} />
      )}
    </div>
  );
}

function ProductDialog({ product, categories, onClose, onSaved }: { product?: Product; categories: Category[]; onClose: () => void; onSaved?: (p: Product) => void }) {
  const [form, setForm] = useState({
    name: product?.name ?? "", slug: product?.slug ?? "", categoryId: product?.categoryId ? String(product.categoryId) : "",
    description: product?.description ?? "", imageUrl: product?.imageUrl ?? "", status: product?.status ?? ("on" as "on" | "off"),
    sortOrder: String(product?.sortOrder ?? 0),
  });
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const act = useAct(
    () => {
      const body = {
        name: form.name.trim(), slug: form.slug.trim(), description: form.description, status: form.status, sortOrder: Number(form.sortOrder) || 0,
        ...(form.imageUrl.trim() ? { imageUrl: form.imageUrl.trim() } : {}),
        ...(form.categoryId ? { categoryId: Number(form.categoryId) } : {}),
      };
      return product
        ? unwrap(api.PUT("/api/admin/products/{id}", { params: { path: { id: product.id } }, body: { ...body, version: product.version } }))
        : unwrap(api.POST("/api/admin/products", { body }));
    },
    { success: product ? "商品已保存" : "商品已创建，请继续添加规格", silentError: true, onDone: (p) => { onClose(); onSaved?.(p); } },
  );
  return (
    <FormDialog open wide onClose={onClose} title={product ? "编辑商品" : "新建商品"} pending={act.isPending} error={act.error} onSubmit={() => act.mutate()}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="商品名称" required><Input required maxLength={120} value={form.name} onChange={(e) => set({ name: e.target.value })} /></Field>
        <Field label="地址标识" required hint="出现在商品链接里：小写字母、数字与连字符。">
          <Input required maxLength={80} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={form.slug} onChange={(e) => set({ slug: e.target.value.toLowerCase() })} className="font-mono-num" />
        </Field>
        <Field label="分类">
          <Select value={form.categoryId} onChange={(e) => set({ categoryId: e.target.value })}>
            <option value="">未分类</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field label="排序" hint="数字越小越靠前。"><Input type="number" min={0} max={99999} value={form.sortOrder} onChange={(e) => set({ sortOrder: e.target.value })} /></Field>
      </div>
      <Field label="图片地址" hint="可选；必须是 https 链接。"><Input type="url" maxLength={500} placeholder="https://" value={form.imageUrl} onChange={(e) => set({ imageUrl: e.target.value })} /></Field>
      <Field label="商品说明"><Textarea rows={5} maxLength={5000} value={form.description} onChange={(e) => set({ description: e.target.value })} /></Field>
      <label className="flex cursor-pointer items-center gap-2.5 text-sm text-foreground">
        <Switch checked={form.status === "on"} onCheckedChange={(on) => set({ status: on ? "on" : "off" })} />
        上架销售
      </label>
    </FormDialog>
  );
}

// ---- 分类 ----

function Categories() {
  const categories = useQuery(categoriesQuery);
  const [editing, setEditing] = useState<Category | "new" | null>(null);
  const [deleting, setDeleting] = useState<Category | null>(null);
  const remove = useAct(
    (c: Category) => unwrap(api.DELETE("/api/admin/categories/{id}", { params: { path: { id: c.id }, query: { version: c.version } } })),
    { success: "分类已删除", onDone: () => setDeleting(null) },
  );
  return (
    <div className="space-y-4">
      <div className="flex justify-end"><Button onClick={() => setEditing("new")}><Plus className="h-4 w-4" />新建分类</Button></div>
      <QueryState query={categories}>
        {(items) => (
          <Card>
            <CardContent className="p-0">
              {items.length === 0 ? (
                <EmptyState icon={<FolderTree />} title="还没有分类" description="分类是可选的：没有分类时，商城首页直接展示全部商品。" />
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow><TableHead>分类</TableHead><TableHead>说明</TableHead><TableHead className="text-right">排序</TableHead><TableHead /></TableRow>
                    </TableHeader>
                    <TableBody>
                      {items.map((c) => (
                        <TableRow key={c.id}>
                          <TableCell>
                            <span className="text-sm font-semibold">{c.name}</span>
                            <p className="font-mono-num mt-0.5 text-[11px] text-muted-foreground">{c.slug}</p>
                          </TableCell>
                          <TableCell className="max-w-80 truncate text-xs text-muted-foreground">{c.description || "—"}</TableCell>
                          <TableCell className="font-mono-num text-right text-xs text-muted-foreground">{c.sortOrder}</TableCell>
                          <TableCell className="text-right whitespace-nowrap">
                            <Button variant="ghost" size="icon-sm" aria-label={`编辑 ${c.name}`} onClick={() => setEditing(c)}><Pencil className="h-4 w-4" /></Button>
                            <Button variant="ghost" size="icon-sm" aria-label={`删除 ${c.name}`} onClick={() => setDeleting(c)}><Trash2 className="h-4 w-4" /></Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </QueryState>
      {editing && <CategoryDialog category={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={deleting !== null} onOpenChange={() => setDeleting(null)} title={`删除分类「${deleting?.name ?? ""}」？`} danger loading={remove.isPending} confirmLabel="删除"
        description="分类下的商品不会被删除，它们会变为未分类。" onConfirm={() => deleting && remove.mutate(deleting)} />
    </div>
  );
}

function CategoryDialog({ category, onClose }: { category?: Category; onClose: () => void }) {
  const [form, setForm] = useState({ name: category?.name ?? "", slug: category?.slug ?? "", description: category?.description ?? "", sortOrder: String(category?.sortOrder ?? 0) });
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const act = useAct(
    () => {
      const body = { name: form.name.trim(), slug: form.slug.trim(), description: form.description.trim(), sortOrder: Number(form.sortOrder) || 0 };
      return category
        ? unwrap(api.PUT("/api/admin/categories/{id}", { params: { path: { id: category.id } }, body: { ...body, version: category.version } }))
        : unwrap(api.POST("/api/admin/categories", { body }));
    },
    { success: "分类已保存", onDone: onClose, silentError: true },
  );
  return (
    <FormDialog open onClose={onClose} title={category ? "编辑分类" : "新建分类"} pending={act.isPending} error={act.error} onSubmit={() => act.mutate()}>
      <Field label="分类名称" required><Input required maxLength={60} value={form.name} onChange={(e) => set({ name: e.target.value })} /></Field>
      <Field label="地址标识" required hint="小写字母、数字与连字符。">
        <Input required maxLength={80} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={form.slug} onChange={(e) => set({ slug: e.target.value.toLowerCase() })} className="font-mono-num" />
      </Field>
      <Field label="说明"><Input maxLength={200} value={form.description} onChange={(e) => set({ description: e.target.value })} /></Field>
      <Field label="排序" hint="数字越小越靠前。"><Input type="number" min={0} max={99999} value={form.sortOrder} onChange={(e) => set({ sortOrder: e.target.value })} /></Field>
    </FormDialog>
  );
}

// ---- 商品详情与规格 ----

type SkuDialogState = { kind: "new" } | { kind: "edit" | "stock" | "import" | "delete"; sku: Sku } | null;

export function ProductDetailPage({ id }: { id: number }) {
  const navigate = useNavigate();
  const categories = useQuery(categoriesQuery);
  const detail = useQuery({
    queryKey: ["product", id] as const,
    queryFn: () => unwrap(api.GET("/api/admin/products/{id}", { params: { path: { id } } })),
    retry: (count, error) => !isApiError(error, "NOT_FOUND") && count < 1,
  });
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [skuDialog, setSkuDialog] = useState<SkuDialogState>(null);
  const closeSku = () => setSkuDialog(null);

  const removeProduct = useAct(
    (p: Product) => unwrap(api.DELETE("/api/admin/products/{id}", { params: { path: { id: p.id }, query: { version: p.version } } })),
    { success: "商品已删除", onDone: () => void navigate({ to: "/products" }) },
  );
  const removeSku = useAct(
    (s: Sku) => unwrap(api.DELETE("/api/admin/skus/{id}", { params: { path: { id: s.id }, query: { version: s.version } } })),
    { success: "规格已删除", onDone: closeSku },
  );

  return (
    <div className="space-y-6">
      <Link to="/products" className="inline-flex items-center gap-1 text-xs text-muted-foreground no-underline hover:text-foreground">
        <ArrowLeft className="h-3.5 w-3.5" />
        返回商品列表
      </Link>
      <QueryState query={detail}>
        {({ product, skus: rawSkus }) => {
          const skus = rawSkus ?? [];
          return (
            <>
              <PageHeader
                title={product.name}
                desc={<span className="font-mono-num">/products/{product.slug}</span>}
                right={
                  <div className="flex items-center gap-2.5">
                    <StatusBadge status={product.status} />
                    <Button variant="outline" onClick={() => setEditing(true)}><Pencil className="h-4 w-4" />编辑</Button>
                    <Button variant="outline" onClick={() => setDeleting(true)}><Trash2 className="h-4 w-4" />删除</Button>
                  </div>
                }
              />
              {product.status === "on" && !skus.some((s) => s.status === "on") && (
                <Notice>商品已上架，但没有在售的规格，买家暂时无法购买。</Notice>
              )}
              <Card>
                <CardContent className="grid gap-4 p-5 text-sm sm:grid-cols-3">
                  <div><p className="text-xs text-muted-foreground">分类</p><p className="mt-0.5">{product.categoryName || "未分类"}</p></div>
                  <div><p className="text-xs text-muted-foreground">排序</p><p className="font-mono-num mt-0.5">{product.sortOrder}</p></div>
                  <div className="min-w-0"><p className="text-xs text-muted-foreground">图片</p><p className="mt-0.5 truncate">{product.imageUrl || "未设置"}</p></div>
                  {product.description && (
                    <div className="sm:col-span-3"><p className="text-xs text-muted-foreground">商品说明</p><p className="mt-0.5 text-sm leading-relaxed break-words whitespace-pre-wrap">{product.description}</p></div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="flex-row items-center justify-between">
                  <CardTitle>规格</CardTitle>
                  <Button size="sm" onClick={() => setSkuDialog({ kind: "new" })}><Plus className="h-4 w-4" />添加规格</Button>
                </CardHeader>
                <CardContent className="p-0">
                  {skus.length === 0 ? (
                    <EmptyState icon={<Package />} title="还没有规格" description="至少添加一个规格（如面值、档位），买家才能下单。" />
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>规格</TableHead><TableHead>交付</TableHead><TableHead>状态</TableHead>
                            <TableHead className="text-right">价格</TableHead><TableHead className="text-right">可售库存</TableHead><TableHead />
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {skus.map((s) => (
                            <TableRow key={s.id}>
                              <TableCell>
                                <span className="text-sm font-semibold">{s.name}</span>
                                <p className="font-mono-num mt-0.5 text-[11px] text-muted-foreground">{s.code}</p>
                                {(s.inputFields ?? []).length > 0 && <p className="mt-0.5 text-[11px] text-muted-foreground">买家需填写：{(s.inputFields ?? []).join("、")}</p>}
                              </TableCell>
                              <TableCell><Badge variant="secondary">{s.fulfillment === "auto" ? "自动发卡" : "人工交付"}</Badge></TableCell>
                              <TableCell><StatusBadge status={s.status} /></TableCell>
                              <TableCell className="text-right"><Money cents={s.priceCents} className="text-sm font-semibold" /></TableCell>
                              <TableCell className="text-right">
                                <span className="font-mono-num text-sm">{s.stock}</span>
                                {s.stock === 0 && <Badge variant="destructive" className="ml-2">售罄</Badge>}
                              </TableCell>
                              <TableCell className="text-right whitespace-nowrap">
                                {s.fulfillment === "auto" ? (
                                  <Button variant="outline" size="xs" onClick={() => setSkuDialog({ kind: "import", sku: s })}><Upload className="h-3.5 w-3.5" />导入卡密</Button>
                                ) : (
                                  <Button variant="outline" size="xs" onClick={() => setSkuDialog({ kind: "stock", sku: s })}>调整库存</Button>
                                )}
                                <Button variant="ghost" size="icon-sm" aria-label={`编辑 ${s.name}`} onClick={() => setSkuDialog({ kind: "edit", sku: s })}><Pencil className="h-4 w-4" /></Button>
                                <Button variant="ghost" size="icon-sm" aria-label={`删除 ${s.name}`} onClick={() => setSkuDialog({ kind: "delete", sku: s })}><Trash2 className="h-4 w-4" /></Button>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </CardContent>
              </Card>

              {editing && <ProductDialog product={product} categories={categories.data ?? []} onClose={() => setEditing(false)} />}
              <ConfirmDialog open={deleting} onOpenChange={() => setDeleting(false)} title={`删除商品「${product.name}」？`} danger loading={removeProduct.isPending} confirmLabel="删除商品"
                description="会同时删除它的全部规格与未售出的卡密，无法恢复。有未完成订单或已售卡密的商品不能删除，可以改为下架。"
                onConfirm={() => removeProduct.mutate(product)} />
              {skuDialog?.kind === "new" && <SkuDialog productId={product.id} onClose={closeSku} />}
              {skuDialog?.kind === "edit" && <SkuDialog productId={product.id} sku={skuDialog.sku} onClose={closeSku} />}
              {skuDialog?.kind === "stock" && <StockDialog sku={skuDialog.sku} onClose={closeSku} />}
              {skuDialog?.kind === "import" && <ImportCardsDialog skuId={skuDialog.sku.id} skuLabel={`${product.name} · ${skuDialog.sku.name}`} onClose={closeSku} />}
              <ConfirmDialog open={skuDialog?.kind === "delete"} onOpenChange={closeSku} danger loading={removeSku.isPending} confirmLabel="删除规格"
                title={`删除规格「${skuDialog?.kind === "delete" ? skuDialog.sku.name : ""}」？`}
                description="会同时删除该规格未售出的卡密。有未完成订单或已售卡密的规格不能删除，可以改为下架。"
                onConfirm={() => skuDialog?.kind === "delete" && removeSku.mutate(skuDialog.sku)} />
            </>
          );
        }}
      </QueryState>
    </div>
  );
}

function SkuDialog({ productId, sku, onClose }: { productId: number; sku?: Sku; onClose: () => void }) {
  const [form, setForm] = useState({
    name: sku?.name ?? "", code: sku?.code ?? "", price: sku ? centsToInput(sku.priceCents) : "", status: sku?.status ?? ("on" as "on" | "off"),
    fulfillment: sku?.fulfillment ?? ("auto" as "auto" | "manual"), manualStock: "0", inputFields: (sku?.inputFields ?? []).join("\n"),
    sortOrder: String(sku?.sortOrder ?? 0),
  });
  const [priceError, setPriceError] = useState("");
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const manual = form.fulfillment === "manual";
  const act = useAct(
    (priceCents: number) => {
      const inputFields = manual ? form.inputFields.split("\n").map((s) => s.trim()).filter(Boolean) : [];
      const body = { name: form.name.trim(), code: form.code.trim(), priceCents, status: form.status, sortOrder: Number(form.sortOrder) || 0, inputFields };
      return sku
        ? unwrap(api.PUT("/api/admin/skus/{id}", { params: { path: { id: sku.id } }, body: { ...body, version: sku.version } }))
        : unwrap(api.POST("/api/admin/products/{id}/skus", {
            params: { path: { id: productId } },
            body: { ...body, fulfillment: form.fulfillment, ...(manual ? { manualStock: Number(form.manualStock) || 0 } : {}) },
          }));
    },
    { success: "规格已保存", onDone: onClose, silentError: true },
  );
  const submit = () => {
    const cents = parseCents(form.price);
    if (cents === null || cents <= 0) {
      setPriceError("请输入正确的价格，例如 9.99");
      return;
    }
    setPriceError("");
    act.mutate(cents);
  };
  return (
    <FormDialog open wide onClose={onClose} title={sku ? "编辑规格" : "添加规格"} pending={act.isPending} error={act.error} onSubmit={submit}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="规格名称" required hint="例如「10 美元面值」「月卡」。"><Input required maxLength={80} value={form.name} onChange={(e) => set({ name: e.target.value })} /></Field>
        <Field label="规格编码" required hint="内部使用的唯一编码。"><Input required maxLength={64} value={form.code} onChange={(e) => set({ code: e.target.value })} className="font-mono-num" /></Field>
        <Field label="价格（USD）" required error={priceError || undefined}>
          <Input required inputMode="decimal" placeholder="0.00" value={form.price} onChange={(e) => set({ price: e.target.value })} className="font-mono-num" />
        </Field>
        <Field label="排序" hint="数字越小越靠前。"><Input type="number" min={0} max={99999} value={form.sortOrder} onChange={(e) => set({ sortOrder: e.target.value })} /></Field>
        <Field label="交付方式" required hint={sku ? "创建后不可更改。" : "自动发卡：付款后从卡密库存发货；人工交付：由你处理后填写结果。"}>
          <Select value={form.fulfillment} disabled={!!sku} onChange={(e) => set({ fulfillment: e.target.value as "auto" | "manual" })}>
            <option value="auto">自动发卡</option>
            <option value="manual">人工交付</option>
          </Select>
        </Field>
        {manual && !sku && (
          <Field label="初始库存" hint="可接单数量；之后可随时调整。"><Input type="number" min={0} max={999999} value={form.manualStock} onChange={(e) => set({ manualStock: e.target.value })} /></Field>
        )}
      </div>
      {manual && (
        <Field label="买家需填写的资料" hint="每行一项，例如「充值账号」。留空表示不需要。">
          <Textarea rows={3} maxLength={500} value={form.inputFields} onChange={(e) => set({ inputFields: e.target.value })} />
        </Field>
      )}
      <label className="flex cursor-pointer items-center gap-2.5 text-sm text-foreground">
        <Switch checked={form.status === "on"} onCheckedChange={(on) => set({ status: on ? "on" : "off" })} />
        上架销售
      </label>
    </FormDialog>
  );
}

function StockDialog({ sku, onClose }: { sku: Sku; onClose: () => void }) {
  const [delta, setDelta] = useState("");
  const value = Number(delta);
  const valid = Number.isInteger(value) && value !== 0;
  const act = useAct(
    () => unwrap(api.POST("/api/admin/skus/{id}/stock", { params: { path: { id: sku.id } }, body: { delta: value, version: sku.version } })),
    { success: "库存已调整", onDone: onClose, silentError: true },
  );
  return (
    <FormDialog open onClose={onClose} title={`调整库存 · ${sku.name}`} description={`当前可售库存 ${sku.stock}。`} pending={act.isPending} error={act.error}
      submitLabel="确认调整" onSubmit={() => { if (valid) act.mutate(); }}>
      <Field label="增减数量" required hint={valid ? `调整后为 ${sku.stock + value}。` : "正数增加，负数减少。"}>
        <Input required type="number" step={1} value={delta} onChange={(e) => setDelta(e.target.value)} placeholder="例如 10 或 -3" className="font-mono-num" />
      </Field>
    </FormDialog>
  );
}
