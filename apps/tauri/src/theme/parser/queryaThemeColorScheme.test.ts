/**
 * Port of `test/core/theme/parser/querya_theme_color_scheme_test.dart` (#2383).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { parseQueryaThemeColor } from "./color";
import { queryaThemeDarkDefault, queryaThemeLightDefault } from "./queryaTheme";
import { uiColorsFromQueryaThemeColors } from "./queryaThemeColorScheme";
import { QueryaThemeManifest } from "./queryaThemeManifest";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("uiColorsFromQueryaThemeColors", () => {
  it("the full fixture maps custom shadcn values", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_dark.json"),
    );
    const scheme = uiColorsFromQueryaThemeColors({
      colors: manifest.shadcnColors,
      fallback: queryaThemeDarkDefault,
    });

    expect(scheme.brightness).toBe("dark");
    expect(scheme.background).toBe(parseQueryaThemeColor("#101014"));
    expect(scheme.foreground).toBe(parseQueryaThemeColor("#E2E8F0"));
    expect(scheme.primary).toBe(parseQueryaThemeColor("#38BDF8"));
    expect(scheme.accent).toBe(parseQueryaThemeColor("#6366F1"));
    expect(scheme.chart3).toBe(parseQueryaThemeColor("#F472B6"));
    expect(scheme.chart5).toBe(parseQueryaThemeColor("#34D399"));
  });

  it("missing keys preserve fallback colorScheme values", () => {
    const scheme = uiColorsFromQueryaThemeColors({
      colors: { primary: "#FF00AA" },
      fallback: queryaThemeDarkDefault,
    });
    const fallback = queryaThemeDarkDefault.colors;

    expect(scheme.primary).toBe(parseQueryaThemeColor("#FF00AA"));
    expect(scheme.background).toBe(fallback.background);
    expect(scheme.foreground).toBe(fallback.foreground);
    expect(scheme.border).toBe(fallback.border);
    expect(scheme.chart1).toBe(fallback.chart1);
  });

  it("an invalid optional color uses the fallback value", () => {
    const fallback = queryaThemeDarkDefault.colors;
    const invalid: string[] = [];
    const scheme = uiColorsFromQueryaThemeColors({
      colors: { primary: "not-a-color", background: "#101014" },
      fallback: queryaThemeDarkDefault,
      onInvalidColorKey: (key) => invalid.push(key),
    });

    expect(scheme.primary).toBe(fallback.primary);
    expect(scheme.background).toBe(parseQueryaThemeColor("#101014"));
    expect(invalid).toEqual(["primary"]);
  });

  it("chart colors fall back when omitted", () => {
    const fallback = queryaThemeLightDefault.colors;
    const scheme = uiColorsFromQueryaThemeColors({
      colors: { background: "#FFFFFF" },
      fallback: queryaThemeLightDefault,
    });

    expect(scheme.background).toBe(parseQueryaThemeColor("#FFFFFF"));
    expect(scheme.chart1).toBe(fallback.chart1);
    expect(scheme.chart2).toBe(fallback.chart2);
    expect(scheme.chart3).toBe(fallback.chart3);
    expect(scheme.chart4).toBe(fallback.chart4);
    expect(scheme.chart5).toBe(fallback.chart5);
  });

  it("brightness comes from the fallback theme, not the colors map", () => {
    const scheme = uiColorsFromQueryaThemeColors({
      colors: { background: "#101014", foreground: "#E2E8F0" },
      fallback: queryaThemeLightDefault,
    });
    expect(scheme.brightness).toBe("light");
  });

  it("reports unknown shadcn keys (ignored, never fatal)", () => {
    const unknown: string[] = [];
    const scheme = uiColorsFromQueryaThemeColors({
      colors: { primary: "#FF00AA", nonsense: "#123456" },
      fallback: queryaThemeDarkDefault,
      onUnknownColorKey: (key) => unknown.push(key),
    });
    expect(unknown).toEqual(["nonsense"]);
    expect(scheme.primary).toBe(parseQueryaThemeColor("#FF00AA"));
  });
});