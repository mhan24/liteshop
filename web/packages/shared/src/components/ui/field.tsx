import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Label } from "./label";

export interface FieldProps {
  label: ReactNode;
  /** 输入框下方的说明文字。 */
  hint?: ReactNode;
  /** 字段级错误；存在时控件标记 aria-invalid 并显示红色提示。 */
  error?: string;
  required?: boolean;
  className?: string;
  /** 单个表单控件。Field 会为它注入 id 与无障碍属性。 */
  children: ReactNode;
}

interface ControlProps {
  id?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}

/** 统一标签、说明与字段级错误，并把它们与控件正确关联。 */
export function Field({ label, hint, error, required, className, children }: FieldProps) {
  const autoId = useId();
  const child = isValidElement(children) ? (children as ReactElement<ControlProps>) : null;
  const id = child?.props.id ?? autoId;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [child?.props["aria-describedby"], errorId, hintId].filter(Boolean).join(" ") || undefined;

  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={id}>
        {label}
        {required && <span className="ml-0.5 text-destructive" aria-hidden="true">*</span>}
      </Label>
      {child ? cloneElement(child, { id, "aria-invalid": error ? true : child.props["aria-invalid"], "aria-describedby": describedBy }) : children}
      {error && <p id={errorId} role="alert" className="text-[11px] font-medium text-destructive">{error}</p>}
      {hint && <p id={hintId} className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}
