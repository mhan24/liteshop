import { BrandMark } from "@/components/ui/brand-mark";
import Link from "next/link";
import { requireAdminPageSession } from "@/server/admin-auth";
import { env } from "@/lib/env";
import { logoutAction } from "@/actions/admin";
import { AdminNav } from "@/components/admin/admin-nav";
import { ThemeSelect } from "@/components/ui/theme-select";

export default async function AdminPanelLayout({ children }: { children: React.ReactNode }) {
  const session = await requireAdminPageSession();
  const base = env.ADMIN_PATH;
  const groups: { name: string; items: [string, string][] }[] = [
    {
      name: "运营",
      items: [
        [base, "概览"],
        [`${base}/orders`, "订单"],
        [`${base}/workbench`, "履约与售后"],
      ],
    },
    {
      name: "商品目录",
      items: [
        [`${base}/products`, "商品"],
        [`${base}/cards`, "卡密库存"],
      ],
    },
  ];
  if (session.role === "owner") groups.push({ name: "管理", items: [[`${base}/settings`, "系统设置"]] });

  async function logout() {
    "use server";
    await logoutAction();
  }

  return (
    <div className="desk-shell">
      <a href="#desk-content" className="desk-skip">
        跳至主要内容
      </a>
      <aside className="desk-rail">
        <Link className="desk-brand" href={base} aria-label="LiteShop 管理后台首页">
          <span className="desk-brand-name">
            <BrandMark />
            LiteShop
          </span>
          <span>管理后台</span>
        </Link>
        <AdminNav base={base} groups={groups} />
        <Link className="desk-store" href="/">
          查看商城 <span aria-hidden="true">↗</span>
        </Link>
      </aside>
      <div className="desk-workspace">
        <header className="desk-toolbar">
          <span className="desk-operator">
            <strong>{session.role === "owner" ? "店主" : "运营"}</strong>
            <span className="data">{session.username}</span>
          </span>
          <div>
            <ThemeSelect />
            <form action={logout}>
              <button type="submit">退出登录</button>
            </form>
          </div>
        </header>
        <main className="desk-content" id="desk-content" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
