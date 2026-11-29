import { DatabaseError } from "pg";

/** Drizzle query errors include SQL parameters, and PostgreSQL detail can include row values. */
export function errorCategory(error: unknown): string {
  const cause = error instanceof Error ? error.cause ?? error : error;
  if (cause instanceof DatabaseError && typeof cause.code === "string" && /^[A-Z0-9]{5}$/.test(cause.code))
    return `SQLSTATE ${cause.code}`;
  if (cause instanceof TypeError) return "TypeError";
  if (cause instanceof SyntaxError) return "SyntaxError";
  return cause instanceof Error ? "Error" : "UnknownError";
}
