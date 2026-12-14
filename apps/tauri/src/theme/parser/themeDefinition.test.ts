/**
 * Port of the `themeTypeIsDark` group of `theme_definition_test.dart`
 * (#2388/#2404) and the scan half of `theme_registry_service_test.dart`
 * (#2383): fixtures scan → preset mapping, broken files skipped per entry.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  contentHashOf,
  metadataPickerSubtitle,
  scanThemeFile,
} from "./themeDefinition";
import { themeTypeIsDark } from "./themeType";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("themeTypeIsDark — canonical hc brightness rule (#2388)", () => {
  it("only the literal light type maps to light", () => {
    expect(themeTypeIsDark("light")).toBe(false);
    expect(themeTypeIsDark("LIGHT")).toBe(false);
    expect(themeTypeIsDark(" light ")).toBe(false);
  });

  it("dark, hc and hcLight all map to dark", () => {
    expect(themeTypeIsDark("dark")).toBe(true);
    expect(themeTypeIsDark("hc")).toBe(true);
    expect(themeTypeIsDark("hcLight")).toBe(true);
    expect(themeTypeIsDark("HCLIGHT")).toBe(true);
  });

  it("a missing or empty type maps to dark", () => {
    expect(themeTypeIsDark(null)).toBe(true);
    expect(themeTypeIsDark(undefined)).toBe(true);
    expect(themeTypeIsDark("")).toBe(true);
  });
});

describe("scanThemeFile — fixtures scan to preset mapping", () => {
  it("scans a VS Code theme", () => {
    const definition = scanThemeFile(fixture("dark_subset.json"), {
      fileName: "dark_subset.json",
    });
    expect(definition).not.toBeNull();
    expect(definition?.format).toBe("vscode");
    expect(definition?.isDark).toBe(true);
    expect(definition?.name).toBe("Fixture Dark Subset");
    expect(definition?.id).toBe("dark_subset");
  });

  it("a light-typed VS Code theme scans light", () => {
    const definition = scanThemeFile(fixture("light_subset.json"), {
      fileName: "light_subset.json",
    });
    expect(definition?.isDark).toBe(false);
  });

  it("a VS Code theme without type scans dark (#2388)", () => {
    const definition = scanThemeFile(
      '{"name": "No Type", "colors": {"editor.background": "#101014"}}',
      { fileName: "no-type.json" },
    );
    expect(definition?.format).toBe("vscode");
    expect(definition?.isDark).toBe(true);
  });

  it("hc and hcLight types scan dark (#2388)", () => {
    for (const type of ["hc", "hcLight"]) {
      const definition = scanThemeFile(
        `{"name": "Rule ${type}", "type": "${type}", "colors": {"editor.background": "#101014"}}`,
        { fileName: `rule-${type}.json` },
      );
      expect(definition?.isDark, type).toBe(true);
    }
  });

  it("the name falls back to the file base name (#2383 scan rule)", () => {
    const definition = scanThemeFile(
      '{"colors": {"editor.background": "#101014"}}',
      { fileName: "mystery-theme.jsonc" },
    );
    expect(definition?.name).toBe("mystery-theme");
    expect(definition?.id).toBe("mystery-theme");
  });

  it("scans a Querya custom theme with metadata", () => {
    const definition = scanThemeFile(fixture("querya_custom_dark.json"), {
      fileName: "querya_custom_dark.json",
    });
    expect(definition?.format).toBe("queryaCustom");
    expect(definition?.id).toBe("fixture-custom-dark");
    expect(definition?.name).toBe("Fixture Custom Dark");
    expect(definition?.isDark).toBe(true);
    expect(definition?.metadata?.author).toBe("QueryaHub");
    expect(metadataPickerSubtitle(definition!.metadata!)).toBe("QueryaHub");
  });

  it("the picker subtitle falls back to tags", () => {
    const definition = scanThemeFile(fixture("querya_custom_metadata.json"), {
      fileName: "querya_custom_metadata.json",
    });
    expect(definition?.metadata?.tags).toEqual(["cyberpunk", "neon", "dark"]);
    expect(metadataPickerSubtitle(definition!.metadata!)).toBe("Querya Themes");
  });

  it("custom scan skips a missing id, an unknown type and a broken file", () => {
    expect(
      scanThemeFile(fixture("querya_custom_invalid_missing_id.json"), {
        fileName: "querya_custom_invalid_missing_id.json",
      }),
    ).toBeNull();
    expect(
      scanThemeFile(
        '{"schema": "querya.theme.v1", "id": "neon", "name": "Neon", "type": "neon", "shadcn_colors": {}, "editor_colors": {}}',
      ),
    ).toBeNull();
    expect(scanThemeFile("{ not json }", { fileName: "broken.json" })).toBeNull();
  });

  it("a non-object root is skipped, never thrown", () => {
    expect(scanThemeFile("[1, 2, 3]")).toBeNull();
    expect(scanThemeFile("null")).toBeNull();
    expect(scanThemeFile('{"schema": "querya.theme.v1"')).toBeNull();
  });

  it("broken entries are skipped per entry at scan time", () => {
    const files: { name: string; raw: string }[] = [
      { name: "broken.json", raw: "{ not json }" },
      { name: "dark_subset.json", raw: fixture("dark_subset.json") },
      { name: "light_subset.json", raw: fixture("light_subset.json") },
      { name: "one_dark.json", raw: fixture("one_dark.json") },
    ];
    const definitions = files
      .map((f) => scanThemeFile(f.raw, { fileName: f.name }))
      .filter((d) => d !== null);
    expect(definitions.map((d) => d!.id)).toEqual([
      "dark_subset",
      "light_subset",
      "one_dark",
    ]);
  });

  it("JSONC is stripped before decode even for .json files", () => {
    const definition = scanThemeFile(fixture("invalid-trailing-comma.jsonc"), {
      fileName: "invalid-trailing-comma.jsonc",
    });
    expect(definition?.format).toBe("vscode");
    expect(definition?.isDark).toBe(true);
  });
});

describe("contentHashOf", () => {
  it("is stable lowercase 8-hex FNV-1a", () => {
    const hash = contentHashOf("{}");
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
    expect(contentHashOf("{}")).toBe(hash);
    expect(contentHashOf('{"a": 1}')).not.toBe(hash);
  });

  it("changes when file content changes", () => {
    expect(contentHashOf(fixture("dark_subset.json"))).not.toBe(
      contentHashOf(fixture("light_subset.json")),
    );
  });
});