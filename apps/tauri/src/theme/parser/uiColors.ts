/**
 * The colours the app's widgets read: surfaces, text, accent, borders and the
 * chart series — 1:1 port of `lib/core/theme/querya_ui_colors.dart` and the
 * `_darkColors` / `_lightColors` presets of `lib/core/theme/querya_theme.dart`
 * (#2383). The theme's colour scheme (the names are shadcn's, which the app
 * grew up on). `lerp` is intentionally not ported (animation-only).
 */
import type { Color } from "./color";
import {
  queryaAccentCyan,
  queryaAccentCyanLight,
  queryaBorderSubtle,
  queryaCanvas,
  queryaMutedLabel,
  queryaOnAccent,
  queryaSurface,
} from "./colorTokens";
import { copyWithModel } from "./copyWith";

/** Flutter `Brightness` — the theme's light/dark side. */
export type Brightness = "light" | "dark";

export interface QueryaUiColors {
  readonly brightness: Brightness;

  /** Page background. */
  readonly background: Color;

  /** Main text and icons. */
  readonly foreground: Color;

  /** Raised surfaces: cards, panels, and their text. */
  readonly card: Color;
  readonly cardForeground: Color;

  /** Menus, dropdowns and other floating surfaces, and their text. */
  readonly popover: Color;
  readonly popoverForeground: Color;

  /** The accent: filled buttons, selection, links; and what sits on it. */
  readonly primary: Color;
  readonly primaryForeground: Color;

  /** Quiet filled surfaces (secondary buttons) and their text. */
  readonly secondary: Color;
  readonly secondaryForeground: Color;

  /** Subdued backgrounds (hover, chips) and secondary text. */
  readonly muted: Color;
  readonly mutedForeground: Color;

  /** Hover and highlight background, and its text. */
  readonly accent: Color;
  readonly accentForeground: Color;

  /** Errors and destructive actions, and what sits on them. */
  readonly destructive: Color;
  readonly destructiveForeground: Color;

  /** Hairlines, control outlines and the outline of an input; the focus ring. */
  readonly border: Color;
  readonly input: Color;
  readonly ring: Color;

  /** Chart series. */
  readonly chart1: Color;
  readonly chart2: Color;
  readonly chart3: Color;
  readonly chart4: Color;
  readonly chart5: Color;
}

/** Chart tokens shared by both presets (Flutter `_darkColors` / `_lightColors`). */
const chartColors = {
  chart1: 0xff2662d9,
  chart2: 0xff2eb88a,
  chart3: 0xffe88c30,
  chart4: 0xffaf57db,
  chart5: 0xffe23670,
} as const;

/** Matches `queryaWorkbenchDarkDefault` (Flutter `QueryaTheme._darkColors`). */
export const queryaUiDarkColors: QueryaUiColors = Object.freeze({
  brightness: "dark",
  background: queryaCanvas,
  foreground: 0xfff8fafc,
  card: queryaSurface,
  cardForeground: 0xfff8fafc,
  popover: queryaSurface,
  popoverForeground: 0xfff8fafc,
  primary: queryaAccentCyan,
  primaryForeground: queryaOnAccent,
  secondary: 0xff18181b,
  secondaryForeground: 0xfff8fafc,
  muted: 0xff18181b,
  mutedForeground: queryaMutedLabel,
  accent: 0xff27272a,
  accentForeground: 0xfff8fafc,
  destructive: 0xffef4444,
  destructiveForeground: 0xfff8fafc,
  border: queryaBorderSubtle,
  input: queryaBorderSubtle,
  ring: queryaAccentCyan,
  ...chartColors,
});

/** Matches `queryaWorkbenchLightDefault` (Flutter `QueryaTheme._lightColors`). */
export const queryaUiLightColors: QueryaUiColors = Object.freeze({
  brightness: "light",
  background: 0xfffafafa,
  foreground: 0xff0f172a,
  card: 0xffffffff,
  cardForeground: 0xff0f172a,
  popover: 0xffffffff,
  popoverForeground: 0xff0f172a,
  primary: queryaAccentCyanLight,
  primaryForeground: 0xffffffff,
  secondary: 0xfff4f4f5,
  secondaryForeground: 0xff0f172a,
  muted: 0xfff4f4f5,
  mutedForeground: 0xff64748b,
  accent: 0xffe4e4e7,
  accentForeground: 0xff0f172a,
  destructive: 0xffdc2626,
  destructiveForeground: 0xfff8fafc,
  border: 0xffe4e4e7,
  input: 0xffe4e4e7,
  ring: queryaAccentCyanLight,
  ...chartColors,
});

export function uiColorsCopyWith(
  c: QueryaUiColors,
  patch: Partial<QueryaUiColors>,
): QueryaUiColors {
  return copyWithModel(c, patch);
}