import {
  Button, CopyButton, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Notice, OrderTime, Skeleton, errorMessage, toast,
} from "@liteshop/shared";
import { useMutation, type UseQueryResult } from "@tanstack/react-query";
import type { FormEvent, ReactNode } from "react";
import { refreshAll } from "../lib/api";

/**
 * 后台写操作的统一封装：成功提示、失败提示（服务端给出的中文说明），
 * 无论成败都刷新数据——版本冲突时用户马上能看到别人改过的最新内容。
 */
export function useAct<TVars = void, TData = unknown>(
  fn: (vars: TVars) => Promise<TData>,
  options: { success?: string | ((data: TData) => string); onDone?: (data: TData, vars: TVars) => void; silentError?: boolean } = {},
) {
  return useMutation({
    mutationFn: fn,
    onSuccess: (data, vars) => {
      const message = typeof options.success === "function" ? options.success(data) : options.success;
      if (message) toast.success(message);
      options.onDone?.(data, vars);
    },
    onError: (error) => {
      if (!options.silentError) toast.error(errorMessage(error));
    },
    onSettled: () => void refreshAll(),
  });
}

/** 查询的加载与失败状态；成功时渲染 children。 */
export function QueryState<T>({ query, children, skeleton }: { query: UseQueryResult<T>; children: (data: T) => ReactNode; skeleton?: ReactNode }) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.isError) {
    return (
      <Notice tone="danger" action={<Button size="sm" variant="outline" onClick={() => query.refetch()}>重试</Button>}>
        {errorMessage(query.error, "加载失败，请稍后再试")}
      </Notice>
    );
  }
  return <>{skeleton ?? <Skeleton className="h-64 rounded-xl" />}</>;
}

/** 带表单的对话框：提交期间禁止关闭，错误显示在表单内。 */
export function FormDialog({
  open, onClose, title, description, submitLabel = "保存", danger, pending, error, onSubmit, children, wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  submitLabel?: string;
  danger?: boolean;
  pending: boolean;
  error?: unknown;
  onSubmit: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const submit = (event: FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!pending) onSubmit();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <DialogContent className={wide ? "sm:max-w-2xl" : undefined}>
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          {children}
          {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>取消</Button>
            <Button type="submit" variant={danger ? "destructive" : "default"} loading={pending}>{submitLabel}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** 卡密等敏感内容：保留原始换行，便于整段复制。 */
export function SecretBlock({ label, content, time }: { label: string; content: string; time?: string }) {
  return (
    <div className="rounded-lg border border-border bg-muted/40">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          {label}
          {time && <> · <OrderTime value={time} /></>}
        </span>
        <CopyButton value={content} size="xs" variant="ghost" />
      </div>
      <pre className="font-mono-num max-h-72 overflow-auto px-3.5 py-2.5 text-xs leading-relaxed break-all whitespace-pre-wrap text-foreground">{content}</pre>
    </div>
  );
}

/** 标签 + 值的小块，用于详情页的信息栅格。 */
export function Info({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm break-words text-foreground">{children}</dd>
    </div>
  );
}

/** 买家下单时填写的资料。 */
export function InputValues({ values }: { values: Record<string, string> | undefined }) {
  const entries = Object.entries(values ?? {});
  if (entries.length === 0) return null;
  return (
    <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
      {entries.map(([k, v]) => (
        <div key={k} className="flex items-center gap-2">
          <dt className="shrink-0 text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-all text-foreground">{v}</dd>
          <CopyButton value={v} size="xs" variant="ghost" label="" />
        </div>
      ))}
    </dl>
  );
}
