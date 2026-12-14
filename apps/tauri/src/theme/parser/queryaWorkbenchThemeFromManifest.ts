/**
 * Builds `QueryaWorkbenchTheme` from Querya custom `editor_colors` — 1:1 port
 * of `lib/core/theme/parser/querya_workbench_theme_from_manifest.dart` (#2383).
 * Missing keys and invalid optional colors fall back to `fallback`.
 *
 * Workbench keys accepted in `editor_colors`; the editor syntax/surface keys
 * of the same map are mapped separately by `queryaEditorThemeFromManifest.ts`.
 * The generic `background` key is intentionally not mapped to canvas /
 * editorBackground.
 */
import { parseQueryaThemeColor } from "./color";
import type { QueryaWorkbenchTheme } from "./workbenchTheme";
import { workbenchCopyWith } from "./workbenchTheme";

export const knownWorkbenchColorKeys: ReadonlySet<string> = new Set([
  "canvas",
  "surface",
  "sidebarBackground",
  "editorBackground",
  "mutedForeground",
  "accent",
  "onAccent",
  "borderSubtle",
  "destructive",
  "success",
  "warning",
  "gitModified",
  "gitUntracked",
]);

export function workbenchThemeFromQueryaColors(options: {
  colors: Readonly<Record<string, string>>;
  fallback: QueryaWorkbenchTheme;
  /** Debug hook: a key whose value failed to parse (fallback kept). */
  onInvalidColorKey?: (key: string, raw: string) => void;
}): QueryaWorkbenchTheme {
  const fallback = options.fallback;

  const pick = (key: string, defaultValue: number): number => {
    const raw = options.colors[key];
    if (raw === undefined) return defaultValue;
    try {
      return parseQueryaThemeColor(raw);
    } catch {
      options.onInvalidColorKey?.(key, raw);
      return defaultValue;
    }
  };

  return workbenchCopyWith(fallback, {
    canvas: pick("canvas", fallback.canvas),
    surface: pick("surface", fallback.surface),
    sidebarBackground: pick("sidebarBackground", fallback.sidebarBackground),
    editorBackground: pick("editorBackground", fallback.editorBackground),
    mutedForeground: pick("mutedForeground", fallback.mutedForeground),
    accent: pick("accent", fallback.accent),
    onAccent: pick("onAccent", fallback.onAccent),
    borderSubtle: pick("borderSubtle", fallback.borderSubtle),
    destructive: pick("destructive", fallback.destructive),
    success: pick("success", fallback.success),
    warning: pick("warning", fallback.warning),
    gitModified: pick("gitModified", fallback.gitModified),
    gitUntracked: pick("gitUntracked", fallback.gitUntracked),
  });
}