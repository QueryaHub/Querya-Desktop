/**
 * Port of `test/core/theme/color_contrast_test.dart` and the WCAG minimums
 * of `querya_light_theme_test.dart` (#2383), plus direct coverage of
 * `legibleSecondaryLabel` — the contrast fallback behind `colorsFromWorkbench`.
 */
import { describe, expect, it } from "vitest";

import { colorFromArgb } from "./color";
import {
  colorLuminance,
  contrastRatio,
  legibleSecondaryLabel,
} from "./contrast";
import { queryaEditorLightDefault } from "./editorTheme";
import {
  queryaWorkbenchDarkDefault,
  queryaWorkbenchLightDefault,
} from "./workbenchTheme";

describe("WCAG 2.1 color contrast compliance", () => {
  it("darkDefault theme satisfies contrast minimums", () => {
    const theme = queryaWorkbenchDarkDefault;

    expect(
      contrastRatio(theme.accent, theme.canvas),
      "Dark theme accent on canvas must pass WCAG AA",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(theme.accent, theme.surface),
      "Dark theme accent on surface must pass WCAG AA",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(theme.onAccent, theme.accent),
      "OnAccent on accent button must pass WCAG AA",
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("lightDefault theme satisfies contrast minimums (WCAG AA 4.5:1+)", () => {
    const theme = queryaWorkbenchLightDefault;

    expect(
      contrastRatio(theme.accent, theme.canvas),
      "Light theme accent on canvas must pass WCAG AA",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(theme.accent, theme.surface),
      "Light theme accent on surface must pass WCAG AA",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(theme.onAccent, theme.accent),
      "Light theme onAccent text must pass WCAG AA",
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("light preset primary text on canvas meets WCAG AA (4.5:1)", () => {
    const w = queryaWorkbenchLightDefault;
    expect(contrastRatio(w.canvas, 0xff0f172a)).toBeGreaterThanOrEqual(4.5);
  });

  it("light preset editor foreground on editor background meets WCAG AA", () => {
    const e = queryaEditorLightDefault;
    expect(contrastRatio(e.background, e.foreground)).toBeGreaterThanOrEqual(
      4.5,
    );
  });

  it("luminance of white is 1 and of black is 0", () => {
    expect(colorLuminance(0xffffffff)).toBeCloseTo(1, 10);
    expect(colorLuminance(0xff000000)).toBeCloseTo(0, 10);
  });

  it("contrastRatio is symmetric and ≥ 1", () => {
    const a = 0xff22d3ee;
    const b = 0xff000000;
    expect(contrastRatio(a, b)).toBeCloseTo(contrastRatio(b, a), 10);
    expect(contrastRatio(a, a)).toBe(1);
  });
});

describe("legibleSecondaryLabel", () => {
  it("keeps the candidate when readable on the background", () => {
    const candidate = 0xfff8fafc;
    const background = 0xff0c0c0c;
    expect(
      legibleSecondaryLabel({ candidate, background, fallback: 0xff0f172a }),
    ).toBe(candidate);
  });

  it("softens the fallback (alpha 0.72 → byte 184) when unreadable", () => {
    // #18181b on #18181b — contrast 1, below the 4.5 minimum.
    const candidate = 0xff18181b;
    const background = 0xff18181b;
    const out = legibleSecondaryLabel({
      candidate,
      background,
      fallback: 0xfff8fafc,
    });
    expect(out & 0x00ffffff).toBe(0xfff8fafc & 0x00ffffff);
    expect((out >>> 24) & 0xff).toBe(Math.round(0.72 * 255)); // 184
  });

  it("honours a custom minRatio", () => {
    const candidate = 0xff777777;
    const background = 0xffffffff;
    // ~1.58:1 — passes a lax 1.4 minimum, fails the default 4.5.
    expect(contrastRatio(candidate, background)).toBeLessThan(4.5);
    expect(
      legibleSecondaryLabel({
        candidate,
        background,
        fallback: 0xff000000,
        minRatio: 1.4,
      }),
    ).toBe(candidate);
    expect(
      legibleSecondaryLabel({
        candidate,
        background,
        fallback: 0xff000000,
      }),
    ).not.toBe(candidate);
  });

  it("matches the Flutter derivation on the dark preset muted label", () => {
    // #94a3b8 on the #0c0c0c surface is readable (≥ 4.5) → kept as-is.
    const w = queryaWorkbenchDarkDefault;
    expect(
      legibleSecondaryLabel({
        candidate: w.mutedForeground,
        background: w.surface,
        fallback: 0xfff8fafc,
      }),
    ).toBe(w.mutedForeground);
    expect(colorFromArgb(0xff, 0x94, 0xa3, 0xb8)).toBe(w.mutedForeground);
  });
});