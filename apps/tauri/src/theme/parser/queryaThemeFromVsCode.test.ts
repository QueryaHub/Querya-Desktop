/**
 * Port of `test/core/theme/parser/theme_fixtures_integration_test.dart`
 * (#2383) plus the builder/scan brightness agreement of the canonical rule
 * group in `theme_registry_service_test.dart` (#2388).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { parseVsCodeColor } from "./color";
import {
  buildQueryaThemeFromVsCodeColors,
  buildQueryaThemeFromVsCodeManifest,
} from "./queryaThemeFromVsCode";
import type { VsCodeColorMappingDiagnostic } from "./vscodeColorMap";
import { queryaThemeDarkDefault, queryaThemeLightDefault } from "./queryaTheme";
import { scanThemeFile } from "./themeDefinition";
import { themeTypeIsDark } from "./themeType";
import { VsCodeThemeManifest } from "./vscodeThemeManifest";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("theme fixtures", () => {
  it("dracula_tokens.json parses colors and tokenColors", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(
      fixture("dracula_tokens.json"),
    );
    expect(manifest.name).toBe("Dracula Fixture");
    expect(manifest.isDark).toBe(true);
    expect(manifest.colors["editor.background"]).toBe("#282a36");
    expect(manifest.tokenColors).toHaveLength(4);
  });

  it("one_dark.json builds a QueryaTheme with the editor background", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(fixture("one_dark.json"));
    const theme = buildQueryaThemeFromVsCodeManifest(manifest, {
      fallback: queryaThemeDarkDefault,
    });
    expect(theme.workbench.editorBackground).toBe(0xff282c34);
    expect(theme.tokenColors).toHaveLength(3);
    expect(theme.editor.comment).toBe(0xff5c6370);
  });

  it("invalid-trailing-comma.jsonc parses after the JSONC strip", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(
      fixture("invalid-trailing-comma.jsonc"),
    );
    expect(manifest.colors["editor.background"]).toBe("#282c34");
    expect(manifest.tokenColors[0].scopes).toEqual(["comment"]);
  });

  it("the bundled cyberpunk-neon theme maps all of its keys", () => {
    const manifest = VsCodeThemeManifest.fromJsonString(
      fixture("cyberpunk-neon.json"),
    );
    let diagnostic: VsCodeColorMappingDiagnostic | null = null;
    const theme = buildQueryaThemeFromVsCodeManifest(manifest, {
      onDiagnostic: (d) => {
        diagnostic = d;
      },
    });
    expect(theme.brightness).toBe("dark");
    // The bundled theme uses every supported key; "17 of 17 mapped".
    expect(diagnostic!.mappedCount).toBe(17);
    expect(diagnostic!.unknownKeys).toEqual([]);
    expect(diagnostic!.invalidEntries).toEqual([]);
    expect(theme.workbench.editorBackground).toBe(0xff0a0a14);
    // RRGGBBAA values keep the VS Code alpha-last order.
    expect(theme.editor.selection).toBe(parseVsCodeColor("#ff2a6d44"));
  });
});

describe("buildQueryaThemeFromVsCodeColors", () => {
  it("merges colors on top of the given fallback", () => {
    const theme = buildQueryaThemeFromVsCodeColors({
      brightness: "dark",
      colors: { "editor.background": "#111111" },
    });
    expect(theme.workbench.editorBackground).toBe(0xff111111);
    expect(theme.brightness).toBe("dark");
  });

  it("an empty colors map returns the base untouched", () => {
    const theme = buildQueryaThemeFromVsCodeColors({
      brightness: "light",
      colors: {},
    });
    expect(theme).toBe(queryaThemeLightDefault);
  });

  it("uses the light default for light brightness", () => {
    const theme = buildQueryaThemeFromVsCodeColors({
      brightness: "light",
      colors: { "editor.background": "#fafafa" },
    });
    expect(theme.brightness).toBe("light");
    expect(theme.workbench.sidebarBackground).toBe(
      queryaThemeLightDefault.workbench.sidebarBackground,
    );
  });
});

describe("builder brightness agrees with the scan (#2388)", () => {
  const vsCodeRuleCases: { type: string | null; isDark: boolean }[] = [
    { type: "dark", isDark: true },
    { type: "hc", isDark: true },
    { type: "hcLight", isDark: true },
    { type: "light", isDark: false },
    { type: null, isDark: true },
  ];

  for (const c of vsCodeRuleCases) {
    it(`vscode scan + builder follow the canonical rule for type ${c.type ?? "missing"}`, () => {
      const raw = `{
        "name": "Rule",
        ${c.type == null ? "" : `"type": "${c.type}",`}
        "colors": { "editor.background": "#101014", "editor.foreground": "#E2E8F0" }
      }`;
      const definition = scanThemeFile(raw, { fileName: "rule.json" });
      expect(definition?.isDark).toBe(c.isDark);

      const manifest = VsCodeThemeManifest.fromJsonString(raw);
      expect(themeTypeIsDark(manifest.type)).toBe(c.isDark);
      const theme = buildQueryaThemeFromVsCodeManifest(manifest);
      expect(theme.brightness).toBe(c.isDark ? "dark" : "light");
      expect(theme.colors.brightness).toBe(theme.brightness);
    });
  }
});