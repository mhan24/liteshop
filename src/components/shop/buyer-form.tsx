"use client";

import { useActionState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { ActionResult } from "@/actions/shop";

export function BuyerForm({
  action,
  children,
  label,
  secondary = false,
}: {
  action: (previous: ActionResult | null, form: FormData) => Promise<ActionResult>;
  children: ReactNode;
  label: string;
  secondary?: boolean;
}) {
  const [state, submit, pending] = useActionState(action, null);
  return (
    <form action={submit} className="space-y-4"
      onReset={(event) => { if (state && !state.ok) event.preventDefault(); }}>
      {children}
      {state && (
        <p role="status" className={state.ok ? "text-sm text-tint-green-fg" : "text-sm text-tint-red-fg"}>
          {state.message}
        </p>
      )}
      <Button type="submit" variant={secondary ? "outline" : "default"} disabled={pending}>
        {pending ? "处理中…" : label}
      </Button>
    </form>
  );
}
