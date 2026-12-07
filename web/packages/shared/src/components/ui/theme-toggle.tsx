import { Moon, Sun } from "lucide-react";
import { cn } from "../../lib/cn";
import { useTheme } from "../../lib/theme";
import { Button } from "./button";

export function ThemeToggle({ className }: { className?: string }) {
  const { theme, toggle } = useTheme();
  const label = theme === "dark" ? "切换浅色主题" : "切换深色主题";
  return (
    <Button variant="outline" size="icon" onClick={toggle} title={label} aria-label={label} className={cn("shrink-0", className)}>
      {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </Button>
  );
}
