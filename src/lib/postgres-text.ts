/** PostgreSQL 的 UTF-8 文本和 jsonb 字符串都无法保存零字节或孤立的代理码元。 */
export function isPostgresText(value: string): boolean {
  return !value.includes("\0") && value.isWellFormed();
}

/** 第三方诊断信息须能入库，否则记录错误本身会回滚业务事务。 */
export function diagnosticText(value: string, limit: number): string {
  return value.slice(0, limit).replaceAll("\0", "�").toWellFormed();
}
