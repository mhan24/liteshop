"use client";

import { Flash } from "./flash-view";
import { Fragment, useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

/**
 * 后台通用表单壳：useActionState + 内联结果 + 单一提交按钮。
 * 所有后台 Server Action 统一 (prev, formData) => {ok, message} 签名。
 *
 * variant：主操作用 default（每个区块一个），危险操作用 danger，其余 outline。
 * confirmText：不可撤销的操作（删除、关单、人工确认到账）提交前二次确认。
 */
export function AdminForm<S extends { ok: boolean; message: string }>({
  action,
  csrf,
  children,
  submitLabel,
  editVersion,
  lastEventId,
  className,
  variant = "default",
  confirmText,
  inline = false,
}: {
  action: (prev: S | null, formData: FormData) => Promise<S>;
  csrf: string;
  children: React.ReactNode;
  submitLabel: string;
  editVersion?: string | number;
  lastEventId?: number;
  className?: string;
  variant?: "default" | "outline" | "danger" | "ghost";
  confirmText?: string;
  /** 行内操作（列表里的删除等）：按钮收紧、结果提示紧跟按钮 */
  inline?: boolean;
}) {
  const [state, formAction, pending] = useActionState<S | null, FormData>(action, null);
  const [draftEventId, setDraftEventId] = useState<number>();
  const needsReview = draftEventId !== undefined && draftEventId !== lastEventId;
  return (
    <form
      action={formAction}
      onChange={lastEventId === undefined ? undefined : () => setDraftEventId(draftEventId ?? lastEventId)}
      onReset={(event) => {
        if (state && !state.ok) event.preventDefault();
        else setDraftEventId(undefined);
      }}
      onSubmit={(e) => {
        if (needsReview || (confirmText && !window.confirm(confirmText))) e.preventDefault();
      }}
      className={cn(inline ? "desk-inline-form flex flex-wrap items-center gap-2" : "desk-form", className)}
    >
      <input type="hidden" name="csrf" value={csrf} />
      {lastEventId !== undefined && <input type="hidden" name="lastEventId" value={draftEventId ?? lastEventId} />}
      <Fragment key={editVersion}>
        {editVersion !== undefined && <input type="hidden" name="editVersion" value={editVersion} />}
        {children}
      </Fragment>
      {state && !inline ? (
        <Flash ok={state.ok ? state.message : undefined} err={state.ok ? undefined : state.message} />
      ) : null}
      <div className="desk-form-actions flex flex-wrap items-center gap-3">
        {needsReview && (
          <>
            <span role="status" className="text-sm text-muted">工单有新记录。请核对后再提交草稿。</span>
            <Button type="button" variant="outline" onClick={() => setDraftEventId(lastEventId)}>已核对最新记录</Button>
          </>
        )}
        <Button type="submit" variant={variant} disabled={pending || needsReview} className={inline ? "min-h-10 px-3 text-xs" : undefined}>
          {pending ? "处理中…" : submitLabel}
        </Button>
      </div>
      {state && inline ? (
        <span role="status" className={cn("text-xs", state.ok ? "text-tint-green-fg" : "text-tint-red-fg")}>{state.message}</span>
      ) : null}
    </form>
  );
}
