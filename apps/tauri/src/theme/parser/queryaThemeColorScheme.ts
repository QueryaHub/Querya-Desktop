/**
 * Builds `QueryaUiColors` from Querya custom `shadcn_colors` (the key names
 * of `querya.theme.v1`) — 1:1 port of `lib/core/theme/parser/querya_theme_color_scheme.dart`
 * (#2383). Missing keys and invalid optional colors fall back to
 * `fallback.colors`; `QueryaUiColors.brightness` always comes from
 * `fallback`, not from the colors map.
 */
import { parseQueryaThemeColor } from "./color";
import type { QueryaTheme } from "./queryaTheme";
import type { QueryaUiColors } from "./uiColors";

const KNOWN_SHADCN_COLOR_KEYS: ReadonlySet<string> = new Set([
  "background",
  "foreground",
  "card",
  "cardForeground",
  "popover",
  "popoverForeground",
  "primary",
  "primaryForeground",
  "secondary",
  "secondaryForeground",
  "muted",
  "mutedForeground",
  "accent",
  "accentForeground",
  "destructive",
  "destructiveForeground",
  "border",
  "input",
  "ring",
  "chart1",
  "chart2",
  "chart3",
  "chart4",
  "chart5",
]);

export function uiColorsFromQueryaThemeColors(options: {
  colors: Readonly<Record<string, string>>;
  fallback: QueryaTheme;
  /** Debug hook: keys outside the shadcn vocabulary (ignored, reported). */
  onUnknownColorKey?: (key: string) => void;
  /** Debug hook: a key whose value failed to parse (fallback kept). */
  onInvalidColorKey?: (key: string, raw: string) => void;
}): QueryaUiColors {
  const base = options.fallback.colors;

  for (const key of Object.keys(options.colors)) {
    if (!KNOWN_SHADCN_COLOR_KEYS.has(key)) {
      options.onUnknownColorKey?.(key);
    }
  }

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

  return Object.freeze({
    brightness: base.brightness,
    background: pick("background", base.background),
    foreground: pick("foreground", base.foreground),
    card: pick("card", base.card),
    cardForeground: pick("cardForeground", base.cardForeground),
    popover: pick("popover", base.popover),
    popoverForeground: pick("popoverForeground", base.popoverForeground),
    primary: pick("primary", base.primary),
    primaryForeground: pick("primaryForeground", base.primaryForeground),
    secondary: pick("secondary", base.secondary),
    secondaryForeground: pick("secondaryForeground", base.secondaryForeground),
    muted: pick("muted", base.muted),
    mutedForeground: pick("mutedForeground", base.mutedForeground),
    accent: pick("accent", base.accent),
    accentForeground: pick("accentForeground", base.accentForeground),
    destructive: pick("destructive", base.destructive),
    // querya.theme.v1 still maps this key; the key is kept.
    destructiveForeground: pick("destructiveForeground", base.destructiveForeground),
    border: pick("border", base.border),
    input: pick("input", base.input),
    ring: pick("ring", base.ring),
    chart1: pick("chart1", base.chart1),
    chart2: pick("chart2", base.chart2),
    chart3: pick("chart3", base.chart3),
    chart4: pick("chart4", base.chart4),
    chart5: pick("chart5", base.chart5),
  });
}