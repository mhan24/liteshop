import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn";
import { Button } from "./button";

export interface PaginationProps {
  /** 当前页，从 1 开始。 */
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  disabled?: boolean;
  className?: string;
}

export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, pageSize)));
}

export function Pagination({ page, pageSize, total, onPageChange, disabled, className }: PaginationProps) {
  const pages = pageCount(total, pageSize);
  const current = Math.min(Math.max(1, page), pages);
  const from = total === 0 ? 0 : (current - 1) * pageSize + 1;
  const to = Math.min(total, current * pageSize);
  return (
    <nav aria-label="分页" className={cn("flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground", className)}>
      <span className="font-mono-num">
        {from}–{to} / 共 {total} 条
      </span>
      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" disabled={disabled || current <= 1} onClick={() => onPageChange(current - 1)}>
          <ChevronLeft className="h-3.5 w-3.5" />
          上一页
        </Button>
        <span className="font-mono-num" aria-current="page">
          {current} / {pages}
        </span>
        <Button variant="outline" size="sm" disabled={disabled || current >= pages} onClick={() => onPageChange(current + 1)}>
          下一页
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    </nav>
  );
}
