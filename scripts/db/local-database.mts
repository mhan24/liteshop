/** 开发启动和单独播种都须先验证目标，再运行任何写操作。 */
export function localDatabaseUrl(): string {
  const url = process.env.DATABASE_URL && URL.parse(process.env.DATABASE_URL);
  if (process.env.NODE_ENV === "production" || !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.searchParams.has("host") ||
    !url.pathname.slice(1)) {
    throw new Error("演示初始化仅支持本机开发数据库");
  }
  return url.href;
}
