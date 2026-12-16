/**
 * Port of `test/core/theme/parser/color_parser_test.dart` (#2383) — colors
 * are 32-bit ARGB ints, so every `Color(0x…)` literal ports unchanged.
 */
import { describe, expect, it } from "vitest";

import {
  colorAlpha,
  colorFromArgb,
  formatQueryaThemeColor,
  formatVsCodeColor,
  parseQueryaThemeColor,
  parseVsCodeColor,
} from "./color";

describe("parseVsCodeColor", () => {
  it("parses 6-digit hex", () => {
    expect(parseVsCodeColor("#1e1e1e")).toBe(0xff1e1e1e);
  });

  it("parses 8-digit RRGGBBAA", () => {
    const c = parseVsCodeColor("#11223344");
    expect(colorAlpha(c)).toBe(0x44);
  });

  it("parses 3-digit shorthand", () => {
    expect(parseVsCodeColor("#abc")).toBe(0xffaabbcc);
  });

  it("parses 4-digit shorthand with alpha", () => {
    const c = parseVsCodeColor("#abcd");
    expect(typeof c).toBe("number");
    expect(colorAlpha(c)).toBe(0xdd);
  });

  it("throws on invalid input", () => {
    expect(() => parseVsCodeColor("nope")).toThrow(/Unsupported color format/);
  });

  it("round-trips through formatVsCodeColor", () => {
    const c = 0xff1e1e1e;
    expect(formatVsCodeColor(c)).toBe("#1e1e1e");
    expect(parseVsCodeColor(formatVsCodeColor(c))).toBe(c);
  });
});

describe("parseQueryaThemeColor", () => {
  it("parses hash-prefixed RRGGBB", () => {
    expect(parseQueryaThemeColor("#1E1E1E")).toBe(0xff1e1e1e);
  });

  it("parses bare RRGGBB", () => {
    expect(parseQueryaThemeColor("1E1E1E")).toBe(0xff1e1e1e);
  });

  it("parses hash-prefixed AARRGGBB", () => {
    expect(parseQueryaThemeColor("#801E1E1E")).toBe(0x801e1e1e);
  });

  it("parses bare AARRGGBB", () => {
    expect(parseQueryaThemeColor("FF1E1E1E")).toBe(0xff1e1e1e);
  });

  it("accepts lowercase hex", () => {
    expect(parseQueryaThemeColor("#ff1e1e1e")).toBe(0xff1e1e1e);
    expect(parseQueryaThemeColor("1e1e1e")).toBe(0xff1e1e1e);
  });

  it("delegates shorthand RGB to parseVsCodeColor", () => {
    expect(parseQueryaThemeColor("#abc")).toBe(0xffaabbcc);
  });

  it("invalid length mentions value", () => {
    expect(() => parseQueryaThemeColor("12345")).toThrow(
      "Invalid Querya theme color: 12345",
    );
  });

  it("invalid characters mention value", () => {
    expect(() => parseQueryaThemeColor("GGHHII")).toThrow(
      "Invalid Querya theme color: GGHHII",
    );
  });

  it("empty string mentions value", () => {
    expect(() => parseQueryaThemeColor("   ")).toThrow(
      "Invalid Querya theme color:    ",
    );
  });
});

describe("formatQueryaThemeColor (#2390)", () => {
  it("writes 6-digit for opaque colors", () => {
    expect(formatQueryaThemeColor(0xff1e1e1e)).toBe("#1e1e1e");
  });

  it("writes alpha-FIRST 8-digit, the order parseQueryaThemeColor reads", () => {
    expect(formatQueryaThemeColor(0x33006400)).toBe("#33006400");
    // formatVsCodeColor's alpha-last output re-read through the Querya
    // parser flips the channels — the Studio export must not use it.
    expect(formatVsCodeColor(0x33006400)).toBe("#00640033");
  });

  it("every channel value round-trips through format and parse", () => {
    for (let v = 0; v < 256; v++) {
      const c = colorFromArgb(v ^ 0x33, v, 255 - v, v ^ 0x5a);
      expect(parseQueryaThemeColor(formatQueryaThemeColor(c)), `v=${v}`).toBe(
        c,
      );
    }
  });
});

describe("hex scanner (#1541)", () => {
  it("4-digit shorthand is RGBA, each nibble doubled", () => {
    expect(parseVsCodeColor("#1234")).toBe(0x44112233);
    expect(parseVsCodeColor("f08c")).toBe(0xccff0088);
  });

  it("8-digit VS Code value is RRGGBBAA, Querya value is AARRGGBB", () => {
    expect(parseVsCodeColor("#11223344")).toBe(0x44112233);
    expect(parseQueryaThemeColor("#44112233")).toBe(0x44112233);
  });

  it("upper and lower case digits parse the same", () => {
    expect(parseVsCodeColor("#AbCdEf")).toBe(parseVsCodeColor("#abcdef"));
    expect(parseVsCodeColor("#AbCdEf")).toBe(0xffabcdef);
  });

  it("signs, spaces and non-hex characters are rejected", () => {
    for (const bad of ["#+12345", "#-12345", "#12 456", "#12345g", "#zzz"]) {
      expect(() => parseVsCodeColor(bad), bad).toThrow();
    }
    expect(() => parseQueryaThemeColor("+1234567")).toThrow();
  });

  it("formatVsCodeColor writes lowercase hex and alpha only when needed", () => {
    expect(formatVsCodeColor(0xff000000)).toBe("#000000");
    expect(formatVsCodeColor(0xff0a0b0c)).toBe("#0a0b0c");
    expect(formatVsCodeColor(0x80112233)).toBe("#11223380");
  });

  it("every channel value round-trips through format and parse", () => {
    for (let v = 0; v < 256; v++) {
      const c = colorFromArgb(0xff, v, 255 - v, v ^ 0x5a);
      expect(parseVsCodeColor(formatVsCodeColor(c)), `v=${v}`).toBe(c);
    }
  });
});