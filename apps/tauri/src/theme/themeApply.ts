/**
 * The workbench half of applying an imported theme (#2439) — the loaded
 * `QueryaTheme`'s color tokens become the app's CSS custom properties on
 * :root, overriding tokens.css's preset pair. The editor half rides the
 * #2384 bridge through the theme store (`theme.editor` →
 * `setEditorThemeSource`); the mode attr (`data-theme` via `applyTheme`,
 * the #2388 brightness rule) and the same-mode repaint signal
 * (`data-palette` via `applyPalette`, #2385) are the store's job.
 */
import { formatVsCodeColor } from "./parser/color";
import type { Color } from "./parser/color";
import type { QueryaTheme } from "./parser/queryaTheme";

/**
 * The CSS var ← theme-token map. Chart series are NOT overridden: both
 * presets share the five chart hexes and `colorsFromWorkbench` carries them
 * unchanged, so an override would rewrite identical values. `--q-danger`
 * rides along too — it aliases `--q-destructive` in tokens.css.
 *
 * The apply is pass-through BY DESIGN: the contrast guard
 * (`legibleSecondaryLabel`, the AA rule) lives one layer up in the parser —
 * `colorsFromWorkbench` guards `mutedForeground` exactly where Flutter's
 * `querya_theme.dart:131` does — so re-guarding here would drift the import
 * from the Flutter client.
 */
const THEME_VARS: readonly (readonly [string, (t: QueryaTheme) => Color])[] = [
  ["--q-background", (t) => t.colors.background],
  ["--q-foreground", (t) => t.colors.foreground],
  ["--q-card", (t) => t.colors.card],
  ["--q-card-foreground", (t) => t.colors.cardForeground],
  ["--q-primary", (t) => t.colors.primary],
  ["--q-primary-foreground", (t) => t.colors.primaryForeground],
  ["--q-muted", (t) => t.colors.muted],
  ["--q-muted-foreground", (t) => t.colors.mutedForeground],
  ["--q-accent", (t) => t.colors.accent],
  ["--q-accent-foreground", (t) => t.colors.accentForeground],
  ["--q-destructive", (t) => t.colors.destructive],
  ["--q-destructive-foreground", (t) => t.colors.destructiveForeground],
  ["--q-border", (t) => t.colors.border],
  ["--q-ring", (t) => t.colors.ring],
  ["--q-canvas", (t) => t.workbench.canvas],
  ["--q-surface", (t) => t.workbench.surface],
  ["--q-sidebar-bg", (t) => t.workbench.sidebarBackground],
  ["--q-editor-bg", (t) => t.workbench.editorBackground],
  ["--q-success", (t) => t.workbench.success],
  ["--q-warning", (t) => t.workbench.warning],
];

/** Writes the theme's tokens as inline CSS vars — the tokens.css presets
 * stay the fallback for every var NOT in the map. */
export function applyThemeVars(theme: QueryaTheme): void {
  const root = document.documentElement;
  for (const [name, pick] of THEME_VARS) {
    root.style.setProperty(name, formatVsCodeColor(pick(theme)));
  }
}

/** Drops every override the map wrote — the preset pair takes over again. */
export function clearThemeVars(): void {
  const root = document.documentElement;
  for (const [name] of THEME_VARS) {
    root.style.removeProperty(name);
  }
}