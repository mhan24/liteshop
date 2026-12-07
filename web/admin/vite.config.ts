import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiTarget = process.env.LS_API_TARGET ?? "http://127.0.0.1:8080";

/** 与 internal/web.AdminBasePlaceholder 保持一致。 */
const ADMIN_BASE_PLACEHOLDER = "__LS_ADMIN_BASE__";

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss()],
  // 开发时固定挂在 /admin/；发布构建的资源地址见下方 renderBuiltUrl。
  base: command === "serve" ? (process.env.LS_ADMIN_PATH ?? "/admin") + "/" : "/",
  build: {
    outDir: "../../internal/web/dist/admin",
    emptyOutDir: true,
    target: "es2022",
  },
  experimental: {
    // 后台只构建一次，却要能挂在任意 ADMIN_PATH 下，所以产物里不能写死路径：
    //   - index.html 中的地址写成占位符，Go 服务启动时替换；
    //   - JS 动态加载的分包在运行时拼接（见 src/base.ts）；
    //   - CSS 内引用的资源用相对路径。
    renderBuiltUrl(filename, { hostType }) {
      if (hostType === "html") return `${ADMIN_BASE_PLACEHOLDER}/${filename}`;
      if (hostType === "js") return { runtime: `window.__lsAdminAsset(${JSON.stringify(filename)})` };
      return { relative: true };
    },
  },
  server: {
    port: 5174,
    strictPort: true,
    proxy: { "/api": { target: apiTarget, changeOrigin: false } },
  },
}));
