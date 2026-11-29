import { DrizzleQueryError } from "drizzle-orm";
import { DatabaseError } from "pg";
import { expect, it } from "vitest";
import { errorCategory } from "@/lib/error-category";

it("数据库异常仅输出 SQLSTATE，排除 SQL 参数、数据库详情和异常消息", () => {
  const cause = new DatabaseError("customer@example.test", 1, "error");
  cause.code = "23505";
  cause.detail = "CARD-example";
  expect(errorCategory(new DrizzleQueryError("insert into deliveries", ["CARD-example"], cause))).toBe("SQLSTATE 23505");
  expect(errorCategory(cause)).toBe("SQLSTATE 23505");
  expect(errorCategory(new TypeError("CARD-example"))).toBe("TypeError");
  expect(errorCategory("CARD-example")).toBe("UnknownError");
});
