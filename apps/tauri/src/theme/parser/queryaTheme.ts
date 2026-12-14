/**
 * Full Querya theme: workbench chrome + editor tokens + the widgets' colors
 * — 1:1 port of `lib/core/theme/querya_theme.dart` (#2383). `colorsFromWorkbench`
 * is the derivation the VS Code import path runs on (with the
 * `legibleSecondaryLabel` contrast fallback, or themes drift from Flutter);
 * `lerp` / `tokenColorsHash` are intentionally not ported (animation and
 * Flutter-specific hashing).
 */
import type { Color } from "./color";
import { legibleSecondaryLabel } from "./contrast";
import type { QueryaEditorTheme } from "./editorTheme";
import {
  queryaEditorDarkDefault,
  queryaEditorLightDefault,
} from "./editorTheme";
import { copyWithModel } from "./copyWith";
import type { TokenColorRule } from "./vscodeThemeManifest";
import type { Brightness, QueryaUiColors } from "./uiColors";
import {
  queryaUiDarkColors,
  queryaUiLightColors,
} from "./uiColors";
import type { QueryaWorkbenchTheme } from "./workbenchTheme";
import {
  queryaWorkbenchDarkDefault,
  queryaWorkbenchLightDefault,
} from "./workbenchTheme";

export interface QueryaTheme {
  readonly workbench: QueryaWorkbenchTheme;
  readonly editor: QueryaEditorTheme;
  readonly brightness: Brightness;
  readonly colors: QueryaUiColors;
  /** VS Code `tokenColors` for syntax highlighting (imported themes). */
  readonly tokenColors: readonly TokenColorRule[];
}

export const queryaThemeDarkDefault: QueryaTheme = Object.freeze({
  workbench: queryaWorkbenchDarkDefault,
  editor: queryaEditorDarkDefault,
  brightness: "dark",
  colors: queryaUiDarkColors,
  tokenColors: Object.freeze([]) as readonly TokenColorRule[],
});

export const queryaThemeLightDefault: QueryaTheme = Object.freeze({
  workbench: queryaWorkbenchLightDefault,
  editor: queryaEditorLightDefault,
  brightness: "light",
  colors: queryaUiLightColors,
  tokenColors: Object.freeze([]) as readonly TokenColorRule[],
});

/**
 * Builds `QueryaUiColors` from a `QueryaWorkbenchTheme` (for imported /
 * overridden themes). `mutedForeground` goes through `legibleSecondaryLabel`
 * against the surface — the Flutter derivation the presets must not drift from.
 */
export function colorsFromWorkbench(
  w: QueryaWorkbenchTheme,
  brightness: Brightness,
): QueryaUiColors {
  const isDark = brightness === "dark";
  const fg: Color = isDark ? 0xfff8fafc : 0xff0f172a;
  return Object.freeze({
    brightness,
    background: w.canvas,
    foreground: fg,
    card: w.surface,
    cardForeground: fg,
    popover: w.surface,
    popoverForeground: fg,
    primary: w.accent,
    primaryForeground: w.onAccent,
    secondary: isDark ? 0xff18181b : 0xfff4f4f5,
    secondaryForeground: fg,
    muted: isDark ? 0xff18181b : 0xfff4f4f5,
    mutedForeground: legibleSecondaryLabel({
      candidate: w.mutedForeground,
      background: w.surface,
      fallback: fg,
    }),
    accent: isDark ? 0xff27272a : 0xffe4e4e7,
    accentForeground: fg,
    destructive: w.destructive,
    destructiveForeground: 0xfff8fafc,
    border: w.borderSubtle,
    input: w.borderSubtle,
    ring: w.accent,
    chart1: 0xff2662d9,
    chart2: 0xff2eb88a,
    chart3: 0xffe88c30,
    chart4: 0xffaf57db,
    chart5: 0xffe23670,
  });
}

export function queryaThemeCopyWith(
  t: QueryaTheme,
  patch: Partial<QueryaTheme>,
): QueryaTheme {
  return copyWithModel(t, patch);
}