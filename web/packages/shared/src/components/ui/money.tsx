import { cn } from "../../lib/cn";
import { formatCents } from "../../lib/format";

/** 金额（单位：分）。统一等宽数字与货币符号。 */
export function Money({ cents, className, symbol = "$" }: { cents: number; className?: string; symbol?: string }) {
  return (
    <span className={cn("font-mono-num whitespace-nowrap", className)}>
      {symbol}
      {formatCents(cents)}
    </span>
  );
}
