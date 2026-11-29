import type { Metadata, Viewport } from "next";
import "./globals.css";
import { env } from "@/lib/env";
import { getSiteName, getSiteUrl } from "@/server/settings";
import { themeInitScript } from "@/lib/theme";

export const viewport: Viewport = { colorScheme: "light dark" };

export async function generateMetadata(): Promise<Metadata> {
  let siteName = "liteshop";
  let siteUrl = env.SITE_URL;
  try {
    [siteName, siteUrl] = await Promise.all([getSiteName(), getSiteUrl()]);
  } catch {
    // 数据库尚未初始化（如首次构建）时回落默认值
  }
  return {
    title: {
      default: `${siteName} · 自营数字商城`,
      template: `%s · ${siteName}`,
    },
    description: "选购数字卡密与人工服务。游客凭查单密码查看交付结果，会员可在账户中跟进订单与售后。",
    metadataBase: new URL(siteUrl),
    openGraph: {
      type: "website",
      siteName,
    },
    robots: { index: true, follow: true },
  };
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>
        {children}
      </body>
    </html>
  );
}
