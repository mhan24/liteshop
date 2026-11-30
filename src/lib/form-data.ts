/** 结算和后台写入表单的每个字段都只接受一个文本值。 */
export function textFormError(form: FormData): string | null {
  const fields = new Set<string>();
  for (const [name, value] of form) {
    if (typeof value !== "string") return "请在表单中填写文本，文件无法作为处理内容提交。";
    if (fields.has(name)) return "表单含重复字段，请刷新并核对后再提交。";
    fields.add(name);
  }
  return null;
}
