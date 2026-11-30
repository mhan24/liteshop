/** 表单中的数据库编号和编辑版本使用 PostgreSQL 的正 int4 范围。 */
export function isPositiveInt32(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}

/** 每个字段只接受一个文本值，避免同一操作指向不同的账号或订单。 */
export function textFormError(form: FormData): string | null {
  const fields = new Set<string>();
  for (const [name, value] of form) {
    if (typeof value !== "string") return "请在表单中填写文本，文件无法作为处理内容提交。";
    if (fields.has(name)) return "表单含重复字段，请刷新并核对后再提交。";
    fields.add(name);
  }
  return null;
}
