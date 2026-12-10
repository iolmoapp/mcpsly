import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";

export type McpslyTheme = PluginHostProps["theme"];

let cachedTheme: McpslyTheme | null = null;
const listeners = new Set<() => void>();

export function setCachedTheme(theme: McpslyTheme): void {
  if (
    cachedTheme &&
    cachedTheme.colors.surface0 === theme.colors.surface0 &&
    cachedTheme.colors.surface1 === theme.colors.surface1 &&
    cachedTheme.colors.accent === theme.colors.accent &&
    cachedTheme.colors.foreground === theme.colors.foreground
  ) {
    return;
  }
  cachedTheme = theme;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): McpslyTheme | null {
  return cachedTheme;
}

export function useCachedTheme(): McpslyTheme | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const FALLBACK_DARK: McpslyTheme = {
  colors: {
    surface0: "#141416",
    surface1: "#1c1c20",
    surface2: "#26262c",
    border: "#2e2e36",
    foreground: "#f4f4f6",
    foregroundMuted: "#9b9ba6",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
};

const FALLBACK_LIGHT: McpslyTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f7",
    surface2: "#eaeaef",
    border: "#dcdce4",
    foreground: "#141418",
    foregroundMuted: "#646470",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
};

export interface PillStyleHints {
  backgroundColor?: string;
  borderColor?: string;
  textColor?: string;
  fontSize?: number;
}

export function resolveDraftTheme(
  cached: McpslyTheme | null,
  colorScheme: string | null | undefined,
  hints?: PillStyleHints,
): McpslyTheme {
  if (cached) return cached;
  const base = colorScheme === "light" ? FALLBACK_LIGHT : FALLBACK_DARK;
  return {
    colors: {
      ...base.colors,
      ...(hints?.backgroundColor ? { surface1: hints.backgroundColor } : {}),
      ...(hints?.borderColor ? { border: hints.borderColor } : {}),
      ...(hints?.textColor ? { foregroundMuted: hints.textColor } : {}),
    },
  };
}
