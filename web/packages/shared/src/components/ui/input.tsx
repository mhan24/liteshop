import { ChevronDown } from "lucide-react";
import type { InputHTMLAttributes, Ref, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { cn } from "../../lib/cn";

/** 输入类控件共用外观；aria-invalid 时切换为错误边框。 */
export const inputClass =
  "flex w-full rounded-lg border border-input bg-card px-3 text-sm text-foreground shadow-2xs transition-colors placeholder:text-muted-foreground/70 focus-visible:border-primary focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive/20";

export const Input = ({ className, ref, ...props }: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) => (
  <input ref={ref} className={cn(inputClass, "h-9 py-1.5", className)} {...props} />
);

export const Textarea = ({ className, ref, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) => (
  <textarea ref={ref} className={cn(inputClass, "min-h-[80px] py-2", className)} {...props} />
);

/** 原生 select：移动端体验最好，外观与 Input 一致。 */
export function Select({ className, children, ref, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { ref?: Ref<HTMLSelectElement> }) {
  return (
    <div className="relative">
      <select ref={ref} className={cn(inputClass, "h-9 appearance-none pr-8 py-1.5 cursor-pointer", className)} {...props}>
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
    </div>
  );
}
