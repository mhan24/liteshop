import { Minus, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";

export interface NumberStepperProps {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  /** 上限（通常是可售库存）。 */
  max?: number;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

/** 把任意输入收敛到 [min, max] 的整数。 */
export function clampQuantity(raw: number, min: number, max: number): number {
  if (!Number.isFinite(raw)) return min;
  return Math.min(Math.max(Math.trunc(raw), min), Math.max(min, max));
}

/**
 * 数量步进器。输入框允许临时清空以便重新输入，失焦时才收敛到合法范围，
 * 因此不会出现「删不掉最后一位数字」的问题。
 */
export function NumberStepper({ value, onChange, min = 1, max = 9999, disabled, className, "aria-label": ariaLabel = "数量" }: NumberStepperProps) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  const commit = (raw: string) => {
    const next = clampQuantity(raw.trim() === "" ? min : Number(raw), min, max);
    setDraft(String(next));
    if (next !== value) onChange(next);
  };
  const step = (delta: number) => {
    const next = clampQuantity(value + delta, min, max);
    if (next !== value) onChange(next);
  };

  const btn = "flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:bg-muted disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent";
  return (
    <div role="group" aria-label={ariaLabel} className={cn("inline-flex h-9 items-stretch overflow-hidden rounded-lg border border-input bg-card shadow-2xs focus-within:border-primary focus-within:ring-3 focus-within:ring-primary/20", disabled && "opacity-50", className)}>
      <button type="button" className={btn} onClick={() => step(-1)} disabled={disabled || value <= min} aria-label="减少数量">
        <Minus className="h-3.5 w-3.5" />
      </button>
      <input
        type="text"
        inputMode="numeric"
        autoComplete="off"
        aria-label={ariaLabel}
        className="font-mono-num w-12 border-x border-input bg-transparent text-center text-sm text-foreground focus-visible:outline-none disabled:cursor-not-allowed"
        value={draft}
        disabled={disabled}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, "").slice(0, 5);
          setDraft(digits);
          // 输入合法值时立即同步，超限或清空留到失焦再收敛。
          const n = Number(digits);
          if (digits !== "" && n >= min && n <= max && n !== value) onChange(n);
        }}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(e.currentTarget.value);
          else if (e.key === "ArrowUp") { e.preventDefault(); step(1); }
          else if (e.key === "ArrowDown") { e.preventDefault(); step(-1); }
        }}
      />
      <button type="button" className={btn} onClick={() => step(1)} disabled={disabled || value >= max} aria-label="增加数量">
        <Plus className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
