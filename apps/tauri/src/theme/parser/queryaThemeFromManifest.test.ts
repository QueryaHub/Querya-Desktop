/**
 * Port of `test/core/theme/parser/querya_theme_from_manifest_test.dart` (#2383).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { parseQueryaThemeColor } from "./color";
import { queryaThemeFromManifest } from "./queryaThemeFromManifest";
import { queryaThemeDarkDefault } from "./queryaTheme";
import { QueryaThemeManifest } from "./queryaThemeManifest";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("queryaThemeFromManifest", () => {
  it("the full dark fixture builds a dark QueryaTheme", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_dark.json"),
    );
    const theme = queryaThemeFromManifest(manifest);

    expect(theme.brightness).toBe("dark");
    expect(theme.colors.primary).toBe(parseQueryaThemeColor("#38BDF8"));
    expect(theme.workbench.canvas).toBe(parseQueryaThemeColor("#09090B"));
    expect(theme.editor.background).toBe(parseQueryaThemeColor("#0F1117"));
    expect(theme.editor.selection).toBe(parseQueryaThemeColor("#264F78"));
  });

  it("the full light fixture builds a light QueryaTheme", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_light.json"),
    );
    const theme = queryaThemeFromManifest(manifest);

    expect(theme.brightness).toBe("light");
    expect(theme.colors.background).toBe(parseQueryaThemeColor("#F8FAFC"));
    expect(theme.workbench.surface).toBe(parseQueryaThemeColor("#FFFFFF"));
    expect(theme.editor.foreground).toBe(parseQueryaThemeColor("#1E293B"));
  });

  it("preserves tokenColors from the manifest", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_dark.json"),
    );
    const theme = queryaThemeFromManifest(manifest);

    expect(theme.tokenColors).toHaveLength(manifest.tokenColors.length);
    expect(theme.tokenColors[0].scopes).toEqual(["comment", "comment.line"]);
  });

  it("the minimal fixture falls back to preset defaults", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_minimal.json"),
    );
    const theme = queryaThemeFromManifest(manifest);
    const fallback = queryaThemeDarkDefault;

    expect(theme.brightness).toBe("dark");
    expect(theme.colors.primary).toBe(parseQueryaThemeColor("#FF00AA"));
    expect(theme.editor.background).toBe(parseQueryaThemeColor("#010203"));
    expect(theme.editor.foreground).toBe(fallback.editor.foreground);
    expect(theme.workbench.canvas).toBe(fallback.workbench.canvas);
    expect(theme.tokenColors).toEqual([]);
  });

  it("hc and hcLight fixtures build dark under the canonical rule (#2388)", () => {
    for (const type of ["hc", "hcLight"] as const) {
      const manifest = new QueryaThemeManifest({
        schema: "querya.theme.v1",
        id: `rule-custom-${type}`,
        name: `Rule ${type}`,
        type,
      });
      const theme = queryaThemeFromManifest(manifest);
      expect(theme.brightness, type).toBe("dark");
    }
  });

  it("builder brightness agrees with the scan on every type (#2388)", () => {
    const cases: { type: "dark" | "light" | "hc" | "hcLight"; isDark: boolean }[] = [
      { type: "dark", isDark: true },
      { type: "hc", isDark: true },
      { type: "hcLight", isDark: true },
      { type: "light", isDark: false },
    ];
    for (const c of cases) {
      const manifest = new QueryaThemeManifest({
        schema: "querya.theme.v1",
        id: "rule",
        name: "Rule",
        type: c.type,
      });
      const theme = queryaThemeFromManifest(manifest);
      expect(theme.brightness, c.type).toBe(c.isDark ? "dark" : "light");
      expect(theme.colors.brightness, c.type).toBe(
        c.isDark ? "dark" : "light",
      );
    }
  });
});