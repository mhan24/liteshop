import { Toaster as SonnerToaster, toast } from "sonner";
import { useTheme } from "../../lib/theme";

export { toast };

/** 全局操作反馈。配色沿用 LitePay 的成功 / 警告 / 错误三种语气。 */
export function Toaster() {
  const { theme } = useTheme();
  return (
    <SonnerToaster
      theme={theme}
      position="top-right"
      duration={3600}
      visibleToasts={4}
      toastOptions={{
        unstyled: true,
        classNames: {
          toast: "animate-fade-up pointer-events-auto flex w-80 max-w-[calc(100vw-2rem)] items-start gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs font-medium text-foreground shadow-lg",
          title: "leading-relaxed",
          description: "mt-0.5 font-normal text-muted-foreground leading-relaxed",
          icon: "mt-0.5 shrink-0 [&_svg]:h-4 [&_svg]:w-4",
          success: "!border-[#00b894]/35 !bg-[#e6faf5] !text-[#0b7a5a] dark:!bg-[#0d2624] dark:!text-[#4ef0d4]",
          warning: "!border-[#f5a623]/40 !bg-[#fff7e6] !text-[#7c4700] dark:!bg-[#2a2112] dark:!text-amber-200",
          error: "!border-destructive/35 !bg-[#fff0f3] !text-[#c01034] dark:!bg-[#2a1219] dark:!text-rose-200",
        },
      }}
    />
  );
}
