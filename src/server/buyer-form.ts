import { DrizzleQueryError } from "drizzle-orm";
import { DatabaseError } from "pg";
import { errorCategory } from "@/lib/error-category";

export function buyerActionError(error: unknown): { ok: false; message: string } {
  if (!(error instanceof DrizzleQueryError || error instanceof DatabaseError)) throw error;
  console.error("[buyer] 数据库操作失败", errorCategory(error));
  return { ok: false, message: "服务暂时不可用，请稍后重试。" };
}
