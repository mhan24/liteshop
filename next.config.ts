import type { NextConfig } from "next";
import { contentSecurityPolicy } from "./src/lib/security-headers";

const nextConfig: NextConfig = {
  // 单体 standalone 部署（Docker 多阶段构建直接运行 server.js）
  output: "standalone",
  // Next traces the ESM mailer for Web. The standalone Worker loads its CommonJS export.
  outputFileTracingIncludes: { "/api/health": ["./node_modules/nodemailer/dist/cjs/**/*", "./node_modules/nodemailer/dist/well-known/**/*"] },
  serverExternalPackages: ["pg", "@node-rs/argon2", "nodemailer"],
  allowedDevOrigins: ["127.0.0.1"],
  reactStrictMode: true,
  // 保留监听地址，避免后台路径重写把 127.0.0.1 规范化为不同源的 localhost。
  skipProxyUrlNormalize: true,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Content-Security-Policy", value: contentSecurityPolicy(process.env.NODE_ENV !== "production") },
        ],
      },
      // 订单、支付、结算、后台与回调接口禁止被搜索引擎索引（双保险：另有 robots.ts + 页面 metadata）
      ...["/account/:path*", "/orders/:path*", "/checkout/:path*", "/pay/:path*", "/admin/:path*", "/api/:path*"].map(
        (source) => ({
          source,
          headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
        })
      ),
    ];
  },
};

export default nextConfig;
