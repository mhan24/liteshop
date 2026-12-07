import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn";

const BADGE_STYLE = {
  default: ["bg-primary/10 text-primary ring-primary/20 dark:bg-primary/18 dark:text-[#b4b0ff] dark:ring-primary/30", "bg-primary"],
  secondary: ["bg-secondary text-muted-foreground ring-border dark:bg-white/8 dark:text-slate-300 dark:ring-white/12", "bg-muted-foreground"],
  outline: ["bg-transparent text-foreground ring-border", "bg-foreground"],
  success: ["bg-[#e6faf5] text-[#0b7a5a] ring-[#00b894]/25 dark:bg-[#00d4b6]/12 dark:text-[#4ef0d4] dark:ring-[#00d4b6]/25", "bg-[#00b894] dark:bg-[#00d4b6]"],
  info: ["bg-[#ebf5ff] text-[#005bb5] ring-[#0073e6]/20 dark:bg-sky-500/14 dark:text-sky-300 dark:ring-sky-400/25", "bg-[#0073e6] dark:bg-sky-400"],
  warning: ["bg-[#fff7e6] text-[#9a5b00] ring-[#f5a623]/30 dark:bg-amber-500/14 dark:text-amber-300 dark:ring-amber-400/25", "bg-[#f5a623] dark:bg-amber-400"],
  destructive: ["bg-[#fff0f3] text-[#c01034] ring-[#df1b41]/25 dark:bg-rose-500/14 dark:text-rose-300 dark:ring-rose-400/25", "bg-[#df1b41] dark:bg-rose-400"],
} as const;

export type BadgeVariant = keyof typeof BADGE_STYLE;

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
  dot?: boolean;
  pulse?: boolean;
}

export function Badge({ className, variant = "secondary", dot, pulse, children, ...props }: BadgeProps) {
  const [tone, dotColor] = BADGE_STYLE[variant];
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset transition-colors", tone, className)} {...props}>
      {dot && <span className={cn("h-1.5 w-1.5 rounded-full", dotColor, pulse && "animate-pulse")} />}
      {children}
    </span>
  );
}
