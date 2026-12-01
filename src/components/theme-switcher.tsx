"use client";

import { useEffect, useState } from "react";
import { Monitor, Moon, Sun, BookOpen } from "lucide-react";

export type ThemeId = "light" | "paper" | "dark";

export const THEMES: { id: ThemeId; label: string; Icon: typeof Sun }[] = [
  { id: "light", label: "冷灰", Icon: Sun },
  { id: "paper", label: "暖纸", Icon: BookOpen },
  { id: "dark", label: "深夜", Icon: Moon },
];

export const THEME_STORAGE_KEY = "cospace-theme";

export function isThemeId(value: string | null | undefined): value is ThemeId {
  return value === "light" || value === "paper" || value === "dark";
}

export function applyTheme(theme: ThemeId) {
  document.documentElement.dataset.theme = theme;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

export default function ThemeSwitcher({
  compact = false,
}: {
  compact?: boolean;
}) {
  const [theme, setTheme] = useState<ThemeId>("light");

  useEffect(() => {
    const current = document.documentElement.dataset.theme;
    if (isThemeId(current)) {
      setTheme(current);
      return;
    }
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (isThemeId(saved)) {
        document.documentElement.dataset.theme = saved;
        setTheme(saved);
      }
    } catch {
      // Default to light when storage is unavailable.
    }
  }, []);

  return (
    <div
      className={"theme-switcher" + (compact ? " compact" : "")}
      role="group"
      aria-label="切换界面主题"
    >
      {THEMES.map(({ id, label, Icon }) => {
        const active = theme === id;
        return (
          <button
            key={id}
            type="button"
            className={active ? "active" : ""}
            aria-pressed={active}
            aria-label={`切换到${label}主题`}
            title={`${label}主题`}
            onClick={() => {
              setTheme(id);
              applyTheme(id);
            }}
          >
            <Icon size={13} />
            {!compact && <span>{label}</span>}
          </button>
        );
      })}
    </div>
  );
}

export { Monitor };
