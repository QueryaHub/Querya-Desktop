/** #2686 m8 — display-width math shared by the grid column sizer and the
 * ERD card layout (moved out of erd/layout.ts, #2704 m5). The px/char
 * estimates across the app are Latin widths; CJK / fullwidth / emoji
 * render at ~2×, so width math must count them as two glyph units. */

/** Display width of one character in glyph units — surrogate-safe:
 * iterates code points, so a lone surrogate is never sliced in half. */
export function glyphWidth(ch: string): number {
  const cp = ch.codePointAt(0)!;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff)
  ) {
    return 2;
  }
  return 1;
}

/** The width of `s` in glyph units (sum of glyphWidth over code points). */
export function glyphUnits(s: string): number {
  let units = 0;
  for (const ch of s) units += glyphWidth(ch);
  return units;
}