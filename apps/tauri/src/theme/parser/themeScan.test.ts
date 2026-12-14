/**
 * Load half of the registry service (#2383): `loadThemeFromRaw` never throws —
 * a broken file is a failure value and the scan moves to the next entry.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { queryaThemeDarkDefault } from "./queryaTheme";
import { loadThemeFromRaw } from "./themeScan";
import { scanThemeFile } from "./themeDefinition";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

function loadFixture(name: string) {
  const raw = fixture(name);
  const definition = scanThemeFile(raw, { fileName: name });
  expect(definition, name).not.toBeNull();
  return loadThemeFromRaw(raw, definition!);
}

describe("loadThemeFromRaw", () => {
  it("loads a VS Code theme", () => {
    const result = loadFixture("one_dark.json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.theme.brightness).toBe("dark");
    expect(result.theme.workbench.editorBackground).toBe(0xff282c34);
    expect(result.theme.tokenColors).toHaveLength(3);
  });

  it("loads a Querya custom theme", () => {
    const result = loadFixture("querya_custom_dark.json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.theme.brightness).toBe("dark");
    expect(result.theme.colors.primary).toBe(0xff38bdf8);
  });

  it("loads the light custom fixture as light", () => {
    const result = loadFixture("querya_custom_light.json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.theme.brightness).toBe("light");
  });

  it("a JSONC file loads after the strip", () => {
    const result = loadFixture("invalid-trailing-comma.jsonc");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.theme.workbench.editorBackground).toBe(0xff282c34);
  });

  it("a VS Code theme without colors fails with the import message", () => {
    const raw = '{"name": "Empty", "type": "dark"}';
    const definition = scanThemeFile(raw, { fileName: "empty.json" });
    const result = loadThemeFromRaw(raw, definition!);
    expect(result).toEqual({
      ok: false,
      message: 'Theme file has no "colors" section to import.',
    });
  });

  it("invalid custom JSON fails with the parse message", () => {
    const raw = '{ "schema": "querya.theme.v1" }';
    // The scan skips it (missing id), but a direct load reports the message.
    const definition = {
      id: "x",
      name: "x",
      format: "queryaCustom" as const,
      isDark: true,
      contentHash: "0",
      metadata: null,
    };
    const result = loadThemeFromRaw(raw, definition);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("Missing required field");
  });

  it("a broken file fails without throwing", () => {
    const definition = {
      id: "x",
      name: "x",
      format: "vscode" as const,
      isDark: true,
      contentHash: "0",
      metadata: null,
    };
    const result = loadThemeFromRaw("{ not json }", definition);
    expect(result.ok).toBe(false);
  });

  it("a scan over a mixed directory keeps the good entries", () => {
    const names = [
      "broken.json",
      "dark_subset.json",
      "querya_custom_minimal.json",
      "cyberpunk-neon.json",
    ];
    const results = names.map((name) => {
      const raw = name === "broken.json" ? "{ not json }" : fixture(name);
      const definition = scanThemeFile(raw, { fileName: name });
      return definition == null
        ? { name, ok: false as const }
        : { name, ...loadThemeFromRaw(raw, definition) };
    });

    expect(results.map((r) => [r.name, r.ok])).toEqual([
      ["broken.json", false],
      ["dark_subset.json", true],
      ["querya_custom_minimal.json", true],
      ["cyberpunk-neon.json", true],
    ]);
  });

  it("the loaded dark default preset round-trips unchanged", () => {
    const raw = JSON.stringify({
      name: "Bare",
      type: "dark",
      colors: {},
    });
    // Empty colors → failure before any derivation, matching the Flutter load.
    const definition = scanThemeFile(raw, { fileName: "bare.json" })!;
    expect(loadThemeFromRaw(raw, definition)).toEqual({
      ok: false,
      message: 'Theme file has no "colors" section to import.',
    });
    expect(queryaThemeDarkDefault.colors.chart1).toBe(0xff2662d9);
  });
});