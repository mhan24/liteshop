/**
 * 后台挂载路径。发布构建的 index.html 里写的是占位符，Go 服务启动时把它替换成
 * 实际的 ADMIN_PATH；开发模式下占位符原样保留，回退到 Vite 的 base。
 */
const PLACEHOLDER = ["__LS", "ADMIN", "BASE__"].join("_");

export function resolveAdminBase(metaContent: string | null | undefined, fallback: string): string {
  const value = (metaContent ?? "").trim();
  const base = value && value !== PLACEHOLDER ? value : fallback;
  const trimmed = base.replace(/\/+$/, "");
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function readAdminBase(fallback: string): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="ls-admin-base"]');
  return resolveAdminBase(meta?.content, fallback);
}
