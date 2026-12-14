/**
 * Hex color parsing and formatting — 1:1 port of
 * `lib/core/theme/parser/color_parser.dart` (#2383).
 *
 * A `Color` is a 32-bit ARGB integer, the same representation Dart's
 * `dart:ui` `Color` packs to: `0xAARRGGBB`. Channel accessors return 0–255
 * bytes (Dart's `color.r`-style doubles are `byte / 255`); alpha is a byte
 * too — every consumer here (luminance, hex formatting) rounds it back, so
 * the byte form is exact for Dart parity, including
 * `withValues(alpha: 0.72)` → byte `Math.round(0.72 * 255)` = 184.
 */
export type Color = number;

export function colorFromArgb(
  a: number,
  r: number,
  g: number,
  b: number,
): Color {
  return (
    (((a & 0xff) << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)) >>>
    0
  );
}

export function colorAlpha(c: Color): number {
  return (c >>> 24) & 0xff;
}

export function colorRed(c: Color): number {
  return (c >>> 16) & 0xff;
}

export function colorGreen(c: Color): number {
  return (c >>> 8) & 0xff;
}

export function colorBlue(c: Color): number {
  return c & 0xff;
}

/** Replaces the alpha byte, keeping the RGB channels (Flutter `withValues`). */
export function withAlphaByte(c: Color, alpha: number): Color {
  return ((c & 0x00ffffff) | ((alpha & 0xff) << 24)) >>> 0;
}

const HEX_CHARS = "0123456789abcdef";

/**
 * Parses VS Code color strings into a {@link Color}.
 *
 * Accepts `#RGB`, `#RGBA`, `#RRGGBB` and `#RRGGBBAA` (alpha LAST, VS Code
 * order) with or without the `#`. Bad input throws — callers that fold
 * per-color values (the map application, the token resolver) catch per entry,
 * so one bad value never takes the whole theme down.
 */
export function parseVsCodeColor(input: string): Color {
  const s = input.trim();
  if (s.length === 0) {
    throw new Error("Empty color string");
  }
  const from = s.charCodeAt(0) === 0x23 ? 1 : 0; // '#'
  try {
    switch (s.length - from) {
      case 3: // RGB
        return colorFromArgb(
          0xff,
          nibble(s, from) * 17,
          nibble(s, from + 1) * 17,
          nibble(s, from + 2) * 17,
        );
      case 4: // RGBA
        return colorFromArgb(
          nibble(s, from + 3) * 17,
          nibble(s, from) * 17,
          nibble(s, from + 1) * 17,
          nibble(s, from + 2) * 17,
        );
      case 6: // RRGGBB
        return colorFromArgb(
          0xff,
          byte(s, from),
          byte(s, from + 2),
          byte(s, from + 4),
        );
      case 8: // RRGGBBAA
        return colorFromArgb(
          byte(s, from + 6),
          byte(s, from),
          byte(s, from + 2),
          byte(s, from + 4),
        );
    }
  } catch {
    // A bad hex digit anywhere reads the same as a bad length: the Dart
    // `FormatException` catch-all rewraps both as the format message.
    throw new Error(`Unsupported color format: ${input}`);
  }
  throw new Error(`Unsupported color format: ${input}`);
}

/**
 * Parses Querya custom theme hex strings into a {@link Color}.
 *
 * Accepts `#RRGGBB`, `RRGGBB`, `#AARRGGBB`, and `AARRGGBB`. Shorthand `#RGB` /
 * `#RGBA` and 6-digit values delegate to {@link parseVsCodeColor}. Eight-digit
 * values use alpha-first `AARRGGBB` (Querya custom), not VS Code `RRGGBBAA` —
 * the two alpha orders stay separate.
 */
export function parseQueryaThemeColor(raw: string): Color {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`Invalid Querya theme color: ${raw}`);
  }

  let s = trimmed;
  if (s.startsWith("#")) {
    s = s.slice(1);
  }

  if (s.length === 8) {
    try {
      return colorFromArgb(byte(s, 0), byte(s, 2), byte(s, 4), byte(s, 6));
    } catch {
      throw new Error(`Invalid Querya theme color: ${raw}`);
    }
  }

  try {
    return parseVsCodeColor(trimmed.startsWith("#") ? trimmed : `#${s}`);
  } catch {
    throw new Error(`Invalid Querya theme color: ${raw}`);
  }
}

/** Encodes a {@link Color} as a VS Code hex string (`#RRGGBB` or `#RRGGBBAA`). */
export function formatVsCodeColor(color: Color): string {
  const withAlpha = colorAlpha(color) < 0xff;
  let out = "#";
  out += writeHexByte(colorRed(color));
  out += writeHexByte(colorGreen(color));
  out += writeHexByte(colorBlue(color));
  if (withAlpha) out += writeHexByte(colorAlpha(color));
  return out;
}

/**
 * Encodes a {@link Color} for the `querya.theme.v1` maps: `#RRGGBB` when
 * opaque, else `#AARRGGBB` — the alpha-FIRST 8-digit order
 * `parseQueryaThemeColor` reads. `formatVsCodeColor` writes alpha LAST
 * (VS Code order), so re-reading its 8-digit output through the Querya
 * parser flips the channels; the Studio export uses this writer to keep
 * export → import identity (#2390).
 */
export function formatQueryaThemeColor(color: Color): string {
  const alpha = colorAlpha(color);
  if (alpha >= 0xff) return formatVsCodeColor(color);
  let out = "#";
  out += writeHexByte(alpha);
  out += writeHexByte(colorRed(color));
  out += writeHexByte(colorGreen(color));
  out += writeHexByte(colorBlue(color));
  return out;
}

function writeHexByte(value: number): string {
  return (
    HEX_CHARS[value >> 4] + (HEX_CHARS[value & 0xf] as string)
  );
}

/** The hex digit at `at` in `s`, or an Error (Dart `FormatException`). */
function nibble(s: string, at: number): number {
  const c = s.charCodeAt(at);
  if (c >= 0x30 && c <= 0x39) return c - 0x30; // 0-9
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10; // a-f
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10; // A-F
  throw new Error("Invalid hex digit");
}

/** Two hex digits at `at` as one byte. */
function byte(s: string, at: number): number {
  return (nibble(s, at) << 4) | nibble(s, at + 1);
}