import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { copyText } from "../../lib/clipboard";
import { cn } from "../../lib/cn";
import { Button, type ButtonSize, type ButtonVariant } from "./button";
import { toast } from "./sonner";

export interface CopyButtonProps {
  value: string;
  label?: string;
  copiedLabel?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
  onCopied?: () => void;
}

export function CopyButton({ value, label = "复制", copiedLabel = "已复制", variant = "outline", size = "sm", className, onCopied }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const handleCopy = async () => {
    if (await copyText(value)) {
      setCopied(true);
      toast.success("已复制到剪贴板");
      onCopied?.();
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("未能复制，请手动选中复制");
    }
  };

  return (
    <Button variant={variant} size={size} onClick={handleCopy} className={cn("shrink-0", className)}>
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      <span>{copied ? copiedLabel : label}</span>
    </Button>
  );
}

/** 带标签的只读值 + 复制按钮（订单号、查单密码、卡密）。 */
export function CopyBox({ label, value, desc, className }: { label: string; value: string; desc?: string; className?: string }) {
  return (
    <div className={cn("rounded-lg border border-border bg-muted/40 px-3.5 py-2.5", className)}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
        <CopyButton value={value} size="xs" variant="ghost" />
      </div>
      <div className="font-mono-num mt-1 text-xs font-semibold break-all text-foreground select-all">{value}</div>
      {desc && <div className="mt-1 text-[11px] text-muted-foreground">{desc}</div>}
    </div>
  );
}
