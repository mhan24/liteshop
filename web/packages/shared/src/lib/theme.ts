import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark";

/** 与各应用 public/theme-init.js 中的键保持一致。 */
export const THEME_STORAGE_KEY = "liteshop-theme";

const systemTheme = (): Theme =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";

function activeTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    /* 隐私模式下 localStorage 不可用，跟随系统 */
  }
  return systemTheme();
}

export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(activeTheme);

  useEffect(() => applyTheme(theme), [theme]);

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const sync = () => setTheme(activeTheme());
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY || e.key === null) sync();
    };
    media?.addEventListener?.("change", sync);
    window.addEventListener("storage", onStorage);
    return () => {
      media?.removeEventListener?.("change", sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const toggle = useCallback(() => {
    setTheme((prev) => {
      const next: Theme = prev === "dark" ? "light" : "dark";
      try {
        // 与系统一致时不落盘，之后继续跟随系统切换。
        if (next === systemTheme()) localStorage.removeItem(THEME_STORAGE_KEY);
        else localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        /* 忽略 */
      }
      return next;
    });
  }, []);

  return { theme, toggle };
}
