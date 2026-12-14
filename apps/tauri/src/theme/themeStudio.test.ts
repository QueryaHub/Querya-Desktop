//! #2390: the Theme Studio draft — the full-token export (the flutter
//! 10-field wart), the export → import → identical palette round-trip, and
//! the loader's manifest-vs-theme source selection. Fixtures are the real
//! `fixtures/themes` files; the parser is the real thing.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ThemeEntry } from "../api/themes";
import {
  STUDIO_FIELDS,
  loadThemeStudioDraft,
  studioDraftFromManifest,
  studioDraftFromTheme,
  studioDraftToTheme,
  studioExportDraft,
  studioExportId,
  studioExportJson,
  studioFieldHex,
  studioSetFieldHex,
} from "./themeStudio";
import {
  queryaThemeDarkDefault,
  queryaThemeLightDefault,
  type QueryaTheme,
} from "./parser/queryaTheme";
import { QueryaThemeManifest } from "./parser/queryaThemeManifest";
import { queryaThemeFromManifest } from "./parser/queryaThemeFromManifest";

function fixtureRaw(name: string): string {
  return readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");
}

function fixtureTheme(name: string): {
  manifest: QueryaThemeManifest;
  theme: QueryaTheme;
} {
  const manifest = QueryaThemeManifest.fromJsonString(fixtureRaw(name));
  return { manifest, theme: queryaThemeFromManifest(manifest) };
}

function entry(id: string, overrides: Partial<ThemeEntry> = {}): ThemeEntry {
  return {
    id,
    name: id,
    format: "queryaCustom",
    isDark: true,
    contentHash: "811c9dc5",
    fileName: `${id}.json`,
    path: `/themes/${id}.json`,
    ...overrides,
  };
}

describe("themeStudio draft (#2390)", () => {
  it("writes the FULL token set — the flutter 10-field wart is not carried over", () => {
    const draft = studioDraftFromTheme({
      id: "x",
      name: "X",
      theme: queryaThemeDarkDefault,
    });
    // Every v1 field has a value, except the nullable widgetBorder the dark
    // preset leaves null (no manifest representation for null).
    for (const f of STUDIO_FIELDS) {
      if (f.key === "widgetBorder") continue; // the nullable key, asserted below
      const map =
        f.section === "shadcn_colors"
          ? draft.shadcnColors
          : draft.editorColors;
      expect(map[f.key], f.key).toBeDefined();
    }
    expect(Object.keys(draft.shadcnColors)).toHaveLength(24);
    // 13 editor tokens (widgetBorder null → skipped) + 13 workbench tokens.
    expect(Object.keys(draft.editorColors)).toHaveLength(26);
    expect(draft.editorColors["widgetBorder"]).toBeUndefined();
    expect(draft.readOnlySource).toBe(true);
  });

  it("writes widgetBorder when the theme carries one", () => {
    const { theme } = fixtureTheme("querya_custom_dark.json");
    const draft = studioDraftFromTheme({
      id: "x",
      name: "X",
      theme,
    });
    expect(draft.editorColors["widgetBorder"]).toMatchInlineSnapshot(
      `"#38bdf866"`,
    );
  });

  it("round-trips a manifest fixture: export → import → identical palette", () => {
    for (const fixture of ["querya_custom_dark.json", "querya_custom_light.json"]) {
      const { theme } = fixtureTheme(fixture);
      const draft = studioDraftFromManifest(
        QueryaThemeManifest.fromJsonString(fixtureRaw(fixture)),
      );
      const retheme = queryaThemeFromManifest(
        QueryaThemeManifest.fromJsonString(studioExportJson(draft)),
      );
      // The palette is byte-identical through the wire format.
      expect(retheme.colors).toEqual(theme.colors);
      expect(retheme.editor).toEqual(theme.editor);
      expect(retheme.workbench).toEqual(theme.workbench);
      expect(retheme.tokenColors).toEqual(theme.tokenColors);
      expect(retheme.brightness).toBe(theme.brightness);
    }
  });

  it("round-trips both presets", () => {
    for (const theme of [queryaThemeDarkDefault, queryaThemeLightDefault]) {
      const draft = studioDraftFromTheme({ id: "p", name: "P", theme });
      const retheme = queryaThemeFromManifest(
        QueryaThemeManifest.fromJsonString(studioExportJson(draft)),
      );
      expect(retheme.colors).toEqual(theme.colors);
      expect(retheme.editor).toEqual(theme.editor);
      expect(retheme.workbench).toEqual(theme.workbench);
    }
  });

  it("a partial theme converges on the parser's editorBackground rule", () => {
    // querya_custom_minimal sets editor.background but not editorBackground:
    // the full-set export writes the workbench value, and the documented
    // re-import rule (`editorBackground` overrides `editor.background`)
    // converges the re-imported editor background on it. Everything else —
    // the palette — is identical.
    const { theme } = fixtureTheme("querya_custom_minimal.json");
    const draft = studioDraftFromTheme({ id: "m", name: "M", theme });
    const retheme = queryaThemeFromManifest(
      QueryaThemeManifest.fromJsonString(studioExportJson(draft)),
    );
    expect(retheme.colors).toEqual(theme.colors);
    expect(retheme.editor.background).toBe(theme.workbench.editorBackground);
    expect(retheme.editor.foreground).toBe(theme.editor.foreground);
    expect(retheme.workbench).toEqual(theme.workbench);
  });
});

describe("themeStudio export copy", () => {
  it("a file source keeps its identity", () => {
    const draft = studioDraftFromManifest(
      fixtureTheme("querya_custom_dark.json").manifest,
    );
    expect(studioExportDraft(draft)).toBe(draft);
    expect(studioExportId(draft)).toBe("fixture-custom-dark");
    const json = JSON.parse(studioExportJson(draft)) as Record<
      string,
      unknown
    >;
    expect(json["id"]).toBe("fixture-custom-dark");
    expect(json["name"]).toBe("Fixture Custom Dark");
    expect(json["description"]).toBe(
      "Full dark custom theme fixture for parser tests.",
    );
    expect(json["schema"]).toBe("querya.theme.v1");
  });

  it("a theme source exports as an edited copy", () => {
    const draft = studioDraftFromTheme({
      id: "querya-dark",
      name: "Querya Dark",
      theme: queryaThemeDarkDefault,
    });
    const copy = studioExportDraft(draft);
    expect(copy.id).toBe("querya-dark-edited");
    expect(copy.name).toBe("Querya Dark (edited)");
    expect(copy.version).toBe("1.0.0");
    expect(copy.readOnlySource).toBe(false);
  });

  it("the export JSON re-parses (validated on write)", () => {
    const draft = studioDraftFromTheme({
      id: "x",
      name: "X",
      theme: queryaThemeDarkDefault,
    });
    expect(() => studioExportJson(draft)).not.toThrow();
    expect(studioDraftToTheme(draft).colors).toEqual(
      queryaThemeDarkDefault.colors,
    );
  });
});

describe("themeStudio field editing", () => {
  const draft = () =>
    studioDraftFromTheme({ id: "x", name: "X", theme: queryaThemeDarkDefault });

  it("normalizes the hex on write and reports invalid input", () => {
    const d = draft();
    const field = STUDIO_FIELDS.find(
      (f) => f.key === "primary" && f.section === "shadcn_colors",
    )!;
    expect(studioFieldHex(d, field)).toBe("#22d3ee");
    expect(studioSetFieldHex(d, field, "#FF00AA")).toBe(true);
    expect(studioFieldHex(d, field)).toBe("#ff00aa");
    expect(studioSetFieldHex(d, field, "not-a-color")).toBe(false);
    expect(studioFieldHex(d, field)).toBe("#ff00aa"); // the bad write left no trace
  });

  it("writes into the map the field belongs to", () => {
    const d = draft();
    const editorField = STUDIO_FIELDS.find(
      (f) => f.key === "keyword" && f.group === "editor",
    )!;
    const wbField = STUDIO_FIELDS.find(
      (f) => f.key === "destructive" && f.group === "workbench",
    )!;
    expect(studioSetFieldHex(d, editorField, "#123456")).toBe(true);
    expect(studioSetFieldHex(d, wbField, "#654321")).toBe(true);
    expect(d.editorColors["keyword"]).toBe("#123456");
    expect(d.editorColors["destructive"]).toBe("#654321");
    // The shadcn `destructive` is a DIFFERENT key of a different map.
    expect(d.shadcnColors["destructive"]).not.toBe("#654321");
  });
});

describe("loadThemeStudioDraft", () => {
  it("a queryaCustom entry loads its manifest — full fidelity", async () => {
    const draft = await loadThemeStudioDraft({
      entry: entry("fixture-custom-dark"),
      theme: queryaThemeDarkDefault,
      read: async () => fixtureRaw("querya_custom_dark.json"),
    });
    expect(draft.id).toBe("fixture-custom-dark");
    expect(draft.name).toBe("Fixture Custom Dark");
    expect(draft.readOnlySource).toBe(false);
    expect(draft.tokenColors).toHaveLength(3);
    expect(draft.description).toBe(
      "Full dark custom theme fixture for parser tests.",
    );
    expect(studioExportId(draft)).toBe("fixture-custom-dark");
  });

  it("a broken manifest source falls through to the theme draft", async () => {
    const draft = await loadThemeStudioDraft({
      entry: entry("broken"),
      theme: queryaThemeDarkDefault,
      read: async () => "{ not json",
    });
    expect(draft.id).toBe("broken");
    expect(draft.readOnlySource).toBe(true);
  });

  it("a vscode entry drafts from the applied theme", async () => {
    const draft = await loadThemeStudioDraft({
      entry: entry("one-dark", { format: "vscode", isDark: true }),
      theme: queryaThemeDarkDefault,
    });
    expect(draft.id).toBe("one-dark");
    expect(draft.name).toBe("one-dark");
    expect(draft.readOnlySource).toBe(true);
    expect(studioExportId(draft)).toBe("one-dark-edited");
  });

  it("no selection drafts the brightness preset", async () => {
    const dark = await loadThemeStudioDraft({
      entry: null,
      theme: queryaThemeDarkDefault,
    });
    expect(dark.id).toBe("querya-dark");
    expect(dark.name).toBe("Querya Dark");
    const light = await loadThemeStudioDraft({
      entry: null,
      theme: queryaThemeLightDefault,
    });
    expect(light.id).toBe("querya-light");
    expect(light.type).toBe("light");
  });
});