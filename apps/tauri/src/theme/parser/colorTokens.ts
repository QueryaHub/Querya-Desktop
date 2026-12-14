/**
 * Design tokens aligned with the design-front mockups (near-black canvas,
 * cyan accent) — 1:1 port of `lib/core/theme/querya_colors.dart` (#2383).
 * Canonical semantic mapping lives in the theme's `colors`; these are named
 * aliases for the presets and for widgets that need the raw accent (glows).
 */
import type { Color } from "./color";

/** Main app background — pure black on reference hero. */
export const queryaCanvas: Color = 0xff000000;

/** Elevated surface (cards, mock window chrome). */
export const queryaSurface: Color = 0xff0c0c0c;

/** Brand accent (CTAs, tree icons, focus ring on dark surfaces). */
export const queryaAccentCyan: Color = 0xff22d3ee;

/** High-contrast brand accent for light surfaces (WCAG AA 4.5:1+). */
export const queryaAccentCyanLight: Color = 0xff0e7490;

/** Text / icons on filled primary buttons. */
export const queryaOnAccent: Color = 0xff0a0a0a;

/** Hairline borders on dark UI. */
export const queryaBorderSubtle: Color = 0xff27272a;

/** Secondary label tone (body muted on mockups). */
export const queryaMutedLabel: Color = 0xff94a3b8;