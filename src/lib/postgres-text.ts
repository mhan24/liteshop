/** PostgreSQL 的 UTF-8 文本和 jsonb 字符串都无法保存零字节或孤立的代理码元。 */
export function isPostgresText(value: string): boolean {
  return !value.includes("\0") && value.isWellFormed();
}
