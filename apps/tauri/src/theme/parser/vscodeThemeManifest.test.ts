/**
 * Port of `test/core/theme/parser/vscode_theme_manifest_test.dart` (#2383).
 */
import { describe, expect, it } from "vitest";

import {
  VsCodeThemeManifest,
  VsCodeThemeParseException,
  tryParseTokenColorRule,
} from "./vscodeThemeManifest";

describe("VsCodeThemeManifest", () => {
  it("parses a minimal dark theme with JSONC", () => {
    const src = `{
  // theme
  "name": "Test Dark",
  "type": "dark",
  "colors": {
    "editor.background": "#1e1e1e",
    "sideBar.background": "#252526",
  },
  "tokenColors": [
    {
      "scope": "comment",
      "settings": { "foreground": "#6A9955" }
    },
    {
      "scope": ["keyword", "storage.type"],
      "settings": { "foreground": "#569CD6", "fontStyle": "italic" }
    },
  ],
}
`;
    const m = VsCodeThemeManifest.fromJsonString(src);
    expect(m.name).toBe("Test Dark");
    expect(m.isDark).toBe(true);
    expect(m.colors["editor.background"]).toBe("#1e1e1e");
    expect(m.tokenColors).toHaveLength(2);
    expect(m.tokenColors[0].scopes).toEqual(["comment"]);
    expect(m.tokenColors[0].foreground).toBe("#6A9955");
    expect(m.tokenColors[1].scopes).toEqual(["keyword", "storage.type"]);
  });

  it("drops semanticHighlighting — no LSP renderer exists (#2384)", () => {
    const src = `{
  "name": "Semantic",
  "type": "dark",
  "semanticHighlighting": true,
  "colors": { "editor.background": "#1e1e1e" },
  "tokenColors": [
    { "scope": "keyword", "settings": { "foreground": "#569CD6" } }
  ]
}`;
    const m = VsCodeThemeManifest.fromJsonString(src);
    // The flag has no manifest field (matching the Dart parser) and the rest
    // of the theme survives the drop.
    expect(Object.keys(m)).not.toContain("semanticHighlighting");
    expect(m.tokenColors).toHaveLength(1);
    expect(m.isDark).toBe(true);
  });

  it("throws on invalid JSON", () => {
    expect(() => VsCodeThemeManifest.fromJsonString("{ not json }")).toThrow(
      VsCodeThemeParseException,
    );
  });

  it("throws when the root is not a JSON object", () => {
    expect(() => VsCodeThemeManifest.fromJsonString("[1, 2]")).toThrow(
      /Theme root must be a JSON object/,
    );
  });

  it("skips malformed tokenColors entries per entry", () => {
    const m = VsCodeThemeManifest.fromJsonString(`{
  "colors": {},
  "tokenColors": [
    { "scope": "comment", "settings": { "foreground": "#111111" } },
    { "settings": { "foreground": "#222222" } },
    { "scope": [], "settings": { "foreground": "#333333" } },
    "not-a-rule",
    { "scope": "keyword" }
  ]
}`);
    // Scope-less entries and non-objects are dropped; a bare scope survives
    // without settings.
    expect(m.tokenColors.map((r) => r.scopes)).toEqual([
      ["comment"],
      ["keyword"],
    ]);
    expect(m.tokenColors[0].foreground).toBe("#111111");
    expect(m.tokenColors[1].foreground).toBeNull();
  });

  it("drops empty and non-string color values, keeps coerced scalars", () => {
    const m = VsCodeThemeManifest.fromJsonString(`{
  "colors": {
    "editor.background": "#1e1e1e",
    "editor.foreground": "",
    "sideBar.background": null,
    "panel.background": 12,
    "": "#abcdef"
  }
}`);
    expect(m.colors).toEqual({
      "editor.background": "#1e1e1e",
      "panel.background": "12",
    });
  });

  it("tryParseTokenColorRule accepts string and list scopes", () => {
    expect(tryParseTokenColorRule({ scope: "a" })?.scopes).toEqual(["a"]);
    expect(tryParseTokenColorRule({ scope: ["a", "b"] })?.scopes).toEqual([
      "a",
      "b",
    ]);
    expect(tryParseTokenColorRule({ scope: ["a", "", "b"] })?.scopes).toEqual([
      "a",
      "b",
    ]);
    expect(tryParseTokenColorRule({ scope: 42 })).toBeNull();
    expect(tryParseTokenColorRule({})).toBeNull();
    expect(tryParseTokenColorRule(null)).toBeNull();
    // Settings-less rule: scopes only.
    const rule = tryParseTokenColorRule({ scope: "comment" });
    expect(rule?.foreground).toBeNull();
    expect(rule?.background).toBeNull();
    expect(rule?.fontStyle).toBeNull();
  });

  it("isDark follows the canonical rule — a missing type is dark (#2388)", () => {
    expect(VsCodeThemeManifest.fromJsonString(`{"colors": {}}`).isDark).toBe(
      true,
    );
    expect(
      VsCodeThemeManifest.fromJsonString(
        `{"type": "hcLight", "colors": {}}`,
      ).isDark,
    ).toBe(true);
    expect(
      VsCodeThemeManifest.fromJsonString(
        `{"type": " LIGHT ", "colors": {}}`,
      ).isLight,
    ).toBe(true);
  });
});