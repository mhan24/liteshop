import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/cn";

export const TooltipProvider = TooltipPrimitive.Provider;

export const TooltipContent = ({ className, sideOffset = 6, ...props }: ComponentProps<typeof TooltipPrimitive.Content>) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      sideOffset={sideOffset}
      className={cn("animate-radix-overlay z-50 max-w-xs rounded-md bg-[#0a2540] px-2.5 py-1.5 text-[11px] leading-relaxed text-white shadow-lg dark:bg-[#f4f7fb] dark:text-[#0a2540]", className)}
      {...props}
    />
  </TooltipPrimitive.Portal>
);

/** 最常见用法的简写：给单个触发元素加提示。需要上层有 TooltipProvider。 */
export function Tooltip({ content, children, side }: { content: ReactNode; children: ReactNode; side?: ComponentProps<typeof TooltipPrimitive.Content>["side"] }) {
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipContent side={side}>{content}</TooltipContent>
    </TooltipPrimitive.Root>
  );
}
