import * as MenuPrimitive from "@radix-ui/react-dropdown-menu";
import type { ComponentProps } from "react";
import { cn } from "../../lib/cn";

export const DropdownMenu = MenuPrimitive.Root;
export const DropdownMenuTrigger = MenuPrimitive.Trigger;
export const DropdownMenuGroup = MenuPrimitive.Group;

export const DropdownMenuContent = ({ className, sideOffset = 6, ...props }: ComponentProps<typeof MenuPrimitive.Content>) => (
  <MenuPrimitive.Portal>
    <MenuPrimitive.Content
      sideOffset={sideOffset}
      className={cn("animate-radix-content z-50 min-w-44 rounded-xl border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-xl focus-visible:outline-none", className)}
      {...props}
    />
  </MenuPrimitive.Portal>
);

export const DropdownMenuItem = ({ className, destructive, ...props }: ComponentProps<typeof MenuPrimitive.Item> & { destructive?: boolean }) => (
  <MenuPrimitive.Item
    className={cn(
      "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:h-3.5 [&_svg]:w-3.5 [&_svg]:shrink-0",
      destructive ? "text-destructive data-[highlighted]:bg-destructive/10" : "data-[highlighted]:bg-muted",
      className,
    )}
    {...props}
  />
);

export const DropdownMenuLabel = ({ className, ...props }: ComponentProps<typeof MenuPrimitive.Label>) => (
  <MenuPrimitive.Label className={cn("px-2.5 py-1.5 font-semibold text-muted-foreground", className)} {...props} />
);

export const DropdownMenuSeparator = ({ className, ...props }: ComponentProps<typeof MenuPrimitive.Separator>) => (
  <MenuPrimitive.Separator className={cn("my-1 h-px bg-border", className)} {...props} />
);
