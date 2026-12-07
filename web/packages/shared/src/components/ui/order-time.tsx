import { cn } from "../../lib/cn";
import { formatBeijingTime } from "../../lib/format";

/** 时间戳，统一按北京时间展示。 */
export function OrderTime({ value, withSeconds, className }: { value: string | number | Date | null | undefined; withSeconds?: boolean; className?: string }) {
  if (value === null || value === undefined || value === "") return <span className={cn("text-muted-foreground", className)}>—</span>;
  const date = value instanceof Date ? value : new Date(value);
  const iso = Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  return (
    <time dateTime={iso} title="北京时间" className={cn("font-mono-num whitespace-nowrap", className)}>
      {formatBeijingTime(date, withSeconds)}
    </time>
  );
}
