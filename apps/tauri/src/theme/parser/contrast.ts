/**
 * WCAG contrast helpers — 1:1 port of `lib/core/theme/color_contrast.dart`
 * (#2383). `legibleSecondaryLabel` backs `colorsFromWorkbench`: a workbench
 * `mutedForeground` that is unreadable on the surface gets the softened
 * fallback instead, or themes drift from the Flutter client.
 */
import type { Color } from "./color";
import { colorBlue, colorGreen, colorRed, withAlphaByte } from "./color";

/** Relative luminance (WCAG) for `color`. */
export function colorLuminance(color: Color): number {
  const channel = (byte: number): number => {
    const linear = byte / 255;
    return linear <= 0.03928
      ? linear / 12.92
      : Math.pow((linear + 0.055) / 1.055, 2.4);
  };

  const r = channel(colorRed(color));
  const g = channel(colorGreen(color));
  const b = channel(colorBlue(color));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between `foreground` and `background` (1..21). */
export function contrastRatio(foreground: Color, background: Color): number {
  const l1 = colorLuminance(foreground);
  const l2 = colorLuminance(background);
  const lighter = l1 > l2 ? l1 : l2;
  const darker = l1 > l2 ? l2 : l1;
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Picks `candidate` when readable on `background`, else a softened `fallback`
 * (Flutter `fallback.withValues(alpha: 0.72)` — the alpha byte rounds to 184).
 */
export function legibleSecondaryLabel(options: {
  candidate: Color;
  background: Color;
  fallback: Color;
  minRatio?: number;
}): Color {
  const minRatio = options.minRatio ?? 4.5;
  if (contrastRatio(options.candidate, options.background) >= minRatio) {
    return options.candidate;
  }
  return withAlphaByte(options.fallback, Math.round(0.72 * 255));
}