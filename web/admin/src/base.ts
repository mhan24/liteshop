import { readAdminBase } from "@liteshop/shared";

declare global {
  interface Window {
    /** 由构建产物调用，把分包文件名解析为当前 ADMIN_PATH 下的地址。 */
    __lsAdminAsset: (filename: string) => string;
  }
}

/** 后台挂载路径，如 "/admin"（不带结尾斜杠）。 */
export const adminBase = readAdminBase(import.meta.env.BASE_URL);

window.__lsAdminAsset = (filename) => `${adminBase}/${filename}`;
