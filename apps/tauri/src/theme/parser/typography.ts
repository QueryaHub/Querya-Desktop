/**
 * Monospace font stacks — 1:1 port of `lib/core/theme/querya_typography.dart`
 * (#2383). The editor theme defaults reference these; the CJK tail keeps CJK
 * text out of the engine's per-paragraph fallback search (#1553).
 */

/** Primary monospace font family identifier. */
export const queryaMonoFontFamily = "Cascadia Code";

/** Families that have CJK glyphs, to put after the primary family (#1553). */
export const queryaCjkFontFamilyFallback: readonly string[] = [
  // Linux
  "Noto Sans Mono CJK SC",
  "Noto Sans Mono CJK JP",
  "Noto Sans Mono CJK KR",
  "Noto Sans CJK SC",
  "Noto Sans CJK JP",
  "Noto Sans CJK KR",
  "WenQuanYi Micro Hei",
  // macOS
  "PingFang SC",
  "Hiragino Sans",
  "Apple SD Gothic Neo",
  // Windows
  "Microsoft YaHei",
  "Yu Gothic",
  "Malgun Gothic",
];

/**
 * Cross-platform prioritized monospace font fallback list — Windows 11 /
 * legacy, macOS, Linux / BSD, generic system fallback, then the CJK tail.
 */
export const queryaMonoFontFamilyFallback: readonly string[] = [
  "Cascadia Code",
  "Consolas",
  "Menlo",
  "SF Mono",
  "Monaco",
  "Fira Code",
  "Ubuntu Mono",
  "DejaVu Sans Mono",
  "Courier New",
  "monospace",
  ...queryaCjkFontFamilyFallback,
];