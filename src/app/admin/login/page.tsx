import { BrandMark } from "@/components/ui/brand-mark";
import type { Metadata } from "next";
import { env } from "@/lib/env";
import { LoginForm } from "@/components/admin/login-form";
import { ThemeSelect } from "@/components/ui/theme-select";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "管理后台登录", robots: { index: false, follow: false } };

export default function AdminLoginPage() {
  return (
    <main className="desk-login">
      <header>
        <span className="desk-brand-name">
          <BrandMark />
          LiteShop
        </span>
        <ThemeSelect />
      </header>
      <section aria-labelledby="login-heading">
        <h1 id="login-heading">管理后台登录</h1>
        <LoginForm adminPath={env.ADMIN_PATH} />
        <p>连续失败 5 次将锁定 15 分钟</p>
      </section>
    </main>
  );
}
