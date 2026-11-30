import { DrizzleQueryError } from "drizzle-orm";
import { DatabaseError } from "pg";
import { errorCategory } from "@/lib/error-category";
import { PasswordVerificationUnavailable } from "@/lib/buyer-password";
import { BuyerSessionExpired } from "./buyers";

export function buyerActionError(error: unknown): { ok: false; message: string } {
  if (error instanceof BuyerSessionExpired) return { ok: false, message: error.message };
  if (error instanceof PasswordVerificationUnavailable) {
    console.error("[buyer] 密码验证暂时不可用", errorCategory(error));
    return { ok: false, message: error.message };
  }
  if (!(error instanceof DrizzleQueryError || error instanceof DatabaseError)) throw error;
  console.error("[buyer] 数据库操作失败", errorCategory(error));
  return { ok: false, message: "服务暂时不可用，请稍后重试。" };
}
