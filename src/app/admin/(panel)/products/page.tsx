import { DeskHeading } from "@/components/admin/desk-heading";
import { listAllProducts, listCategories, productDeletionVersion } from "@/server/catalog";
import type { products } from "@/db/schema";
import { requireAdminPageSession } from "@/server/admin-auth";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { AdminForm } from "@/components/admin/admin-form";
import { SkuFields } from "@/components/admin/sku-fields";
import { saveCategoryAction, createProductAction, deleteCategoryAction, deleteProductAction, updateProductAction, saveSkuAction } from "@/actions/admin";

export const dynamic = "force-dynamic";
type Category = Awaited<ReturnType<typeof listCategories>>[number];

function CategoryFields({ category }: { category?: Category }) {
  const id = `category-${category?.id ?? "new"}`;
  return <>
    {category && <input type="hidden" name="id" value={category.id} />}
    <div><Label htmlFor={id+"-name"}>分类名称</Label><Input id={id+"-name"} name="name" required maxLength={50} defaultValue={category?.name} /></div>
    <div><Label htmlFor={id+"-slug"}>URL 标识</Label><Input id={id+"-slug"} name="slug" maxLength={64} placeholder="留空自动生成" defaultValue={category?.slug} /></div>
    <div><Label htmlFor={id+"-sort"}>排序</Label><Input id={id+"-sort"} name="sortOrder" type="number" min={0} max={9999} defaultValue={category?.sortOrder ?? 0} /></div>
    <div><Label htmlFor={id+"-description"}>分类说明</Label><Input id={id+"-description"} name="description" maxLength={500} defaultValue={category?.description} /></div>
  </>;
}

function ProductFields({ product, categories }: { product?: typeof products.$inferSelect; categories: Category[] }) {
  const id = `product-${product?.id ?? "new"}`;
  return <>
    {product && <input type="hidden" name="id" value={product.id} />}
    <div><Label htmlFor={id+"-name"}>名称</Label><Input id={id+"-name"} name="name" required maxLength={200} defaultValue={product?.name} /></div>
    <div><Label htmlFor={id+"-slug"}>URL 标识（小写字母、数字和短横线）</Label><Input id={id+"-slug"} name="slug" required minLength={2} maxLength={128} defaultValue={product?.slug} /></div>
    <div><Label htmlFor={id+"-status"}>商品状态</Label><Select id={id+"-status"} name="status" defaultValue={product?.status ?? "on"}><option value="on">上架</option><option value="off">下架</option></Select></div>
    <div><Label htmlFor={id+"-category"}>分类</Label><Select id={id+"-category"} name="categoryId" defaultValue={product?.categoryId ?? ""}>
      <option value="">无分类</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
    </Select></div>
    <div><Label htmlFor={id+"-image"}>商品图片链接</Label><Input id={id+"-image"} name="imageUrl" type="url" defaultValue={product?.imageUrl ?? ""} /></div>
    <div><Label htmlFor={id+"-seo"}>搜索引擎简介</Label><Input id={id+"-seo"} name="seoDescription" maxLength={300} defaultValue={product?.seoDescription ?? ""} /></div>
    <div className="sm:col-span-2"><Label htmlFor={id+"-description"}>商品介绍</Label><Textarea id={id+"-description"} name="description" rows={3} defaultValue={product?.description} /></div>
    {!product && <SkuFields />}
  </>;
}

export default async function AdminProductsPage() {
  const { csrf } = await requireAdminPageSession();
  const [items, categories] = await Promise.all([listAllProducts(), listCategories()]);
  return <div className="desk-page">
    <DeskHeading title="商品与分类"><a className="desk-primary" href="#add-product">新建商品 <span aria-hidden="true">↓</span></a></DeskHeading>
    <section className="desk-ledger"><div className="desk-section-title"><h2>全部商品</h2><span className="data">{items.length} 件</span></div>
      {!items.length && <p className="desk-empty">暂无商品</p>}
      {items.map((product) => <details key={product.id} className="desk-product space-y-4">
        <summary className="desk-product-line"><span className="desk-identity"><strong>{product.name}</strong><span className="data">{product.slug}</span></span><span className="data">{product.skus.length} 种规格</span><span>{product.status === "on" ? "已上架" : "已下架"}</span><span className="desk-fold" aria-hidden="true" /></summary>
        <AdminForm csrf={csrf} action={updateProductAction} editVersion={product.editVersion} submitLabel="保存商品" variant="outline" className="grid gap-3 sm:grid-cols-2">
          <ProductFields product={product} categories={categories} />
        </AdminForm>
        {product.skus.map((sku) => <AdminForm key={sku.id} editVersion={sku.editVersion} csrf={csrf} action={saveSkuAction} submitLabel="保存规格" variant="outline">
          <input type="hidden" name="productId" value={product.id} /><SkuFields sku={sku} />
        </AdminForm>)}
        <details className="desk-disclosure"><summary>添加规格</summary><AdminForm csrf={csrf} action={saveSkuAction} submitLabel="添加规格" variant="outline">
          <input type="hidden" name="productId" value={product.id} /><SkuFields />
        </AdminForm></details>
        <AdminForm action={deleteProductAction} editVersion={productDeletionVersion(product.editVersion, product.skus)} csrf={csrf} submitLabel="删除商品" variant="danger" inline confirmText="删除后会永久移除商品、规格和关联卡密。确认删除？"><input type="hidden" name="id" value={product.id} /></AdminForm>
      </details>)}
    </section>
    <div className="desk-catalog-forms">
    <Card className="desk-panel" id="add-product"><CardHeader><CardTitle>新建商品</CardTitle></CardHeader><CardContent>
      <AdminForm action={createProductAction} csrf={csrf} submitLabel="创建商品" variant="outline" className="grid gap-3 sm:grid-cols-2"><ProductFields categories={categories} /></AdminForm>
    </CardContent></Card>
    <Card className="desk-panel"><CardHeader><CardTitle>分类</CardTitle></CardHeader><CardContent className="space-y-3">
      <details className="desk-disclosure"><summary>新建分类</summary>
        <AdminForm action={saveCategoryAction} csrf={csrf} submitLabel="创建分类" variant="outline" className="grid gap-3 pt-3 sm:grid-cols-2"><CategoryFields /></AdminForm>
      </details>
      {categories.map((category) => <details className="desk-disclosure" key={category.id}>
        <summary>{category.name}</summary>
        <AdminForm action={saveCategoryAction} editVersion={category.editVersion} csrf={csrf} submitLabel="保存分类" variant="outline" className="grid gap-3 py-3 sm:grid-cols-2"><CategoryFields category={category} /></AdminForm>
        <AdminForm action={deleteCategoryAction} editVersion={category.editVersion} csrf={csrf} submitLabel="删除分类" variant="danger" inline confirmText="删除后，该分类下的商品会变为无分类。确认删除？"><input type="hidden" name="id" value={category.id} /></AdminForm>
      </details>)}
    </CardContent></Card>
    </div>
  </div>;
}
