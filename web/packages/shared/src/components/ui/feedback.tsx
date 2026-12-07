import { AlertCircle, AlertTriangle, Info } from "lucide-react";
import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/cn";

const NOTICE_TONE = {
  info: ["border-[#0073e6]/20 bg-[#ebf5ff] text-[#005bb5] dark:border-sky-400/25 dark:bg-sky-500/10 dark:text-sky-200", Info],
  warning: ["border-[#f5a623]/35 bg-[#fff7e6] text-[#7c4700] dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-200", AlertTriangle],
  danger: ["border-destructive/25 bg-[#fff0f3] text-[#c01034] dark:bg-rose-500/12 dark:text-rose-200", AlertCircle],
} as const;

/** 页面内的持久提示条。 */
export function Notice({ tone = "warning", icon, action, className, children }: { tone?: keyof typeof NOTICE_TONE; icon?: ReactNode; action?: ReactNode; className?: string; children: ReactNode }) {
  const [cls, DefaultIcon] = NOTICE_TONE[tone];
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={cn("flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs", cls, className)}>
      <div className="flex min-w-0 flex-1 items-start gap-2.5 leading-relaxed">
        {icon ?? <DefaultIcon className="mt-0.5 h-4 w-4 shrink-0" />}
        <div className="min-w-0 flex-1">{children}</div>
      </div>
      {action}
    </div>
  );
}

export function EmptyState({ icon, title, description, action, className }: { icon?: ReactNode; title: string; description?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center px-6 py-12 text-center", className)}>
      {icon && <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:h-5 [&_svg]:w-5">{icon}</div>}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description && <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export const Skeleton = ({ className, ...props }: HTMLAttributes<HTMLDivElement>) => (
  <div aria-hidden="true" className={cn("animate-pulse rounded-md bg-muted", className)} {...props} />
);

export function PageHeader({ title, desc, right }: { title: string; desc?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">{title}</h1>
        {desc && <p className="mt-1 text-sm text-muted-foreground">{desc}</p>}
      </div>
      {right}
    </div>
  );
}
