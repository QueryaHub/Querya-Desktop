/**
 * Port of `test/core/theme/parser/querya_theme_manifest_test.dart` (#2383),
 * including the dev-branch hc/hcLight canonical-rule cases (#2388).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  QueryaThemeManifest,
  QueryaThemeManifestParseException,
  queryaThemeSchemaV1,
} from "./queryaThemeManifest";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("QueryaThemeManifest", () => {
  it("parses marketplace metadata fields", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_metadata.json"),
    );

    expect(manifest.homepage).toBe("https://github.com/QueryaHub/Querya-Desktop");
    expect(manifest.license).toBe("MIT");
    expect(manifest.preview).toBe(
      "https://example.com/previews/fixture-custom-metadata.png",
    );
    expect(manifest.tags).toEqual(["cyberpunk", "neon", "dark"]);
  });

  it("parses the full dark fixture", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_dark.json"),
    );

    expect(manifest.schema).toBe(queryaThemeSchemaV1);
    expect(manifest.id).toBe("fixture-custom-dark");
    expect(manifest.name).toBe("Fixture Custom Dark");
    expect(manifest.type).toBe("dark");
    expect(manifest.isDark).toBe(true);
    expect(manifest.shadcnColors["primary"]).toBe("#38BDF8");
    expect(manifest.editorColors["background"]).toBe("#0F1117");
    expect(manifest.tokenColors).toHaveLength(3);
    expect(manifest.description).not.toBeNull();
    expect(manifest.author).toBe("QueryaHub");
    expect(manifest.version).toBe("1.0.0");
  });

  it("parses the full light fixture", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_light.json"),
    );

    expect(manifest.type).toBe("light");
    expect(manifest.isLight).toBe(true);
    expect(manifest.shadcnColors["background"]).toBe("#F8FAFC");
    expect(manifest.editorColors["foreground"]).toBe("#1E293B");
    expect(manifest.tokenColors).toHaveLength(3);
    expect(manifest.tokenColors[2].scopes).toEqual(["string"]);
  });

  it("parses the minimal fixture with sparse colors", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_minimal.json"),
    );

    expect(manifest.id).toBe("fixture-custom-minimal");
    expect(manifest.shadcnColors).toEqual({ primary: "#FF00AA" });
    expect(manifest.editorColors).toEqual({ background: "#010203" });
    expect(manifest.tokenColors).toEqual([]);
    expect(manifest.description).toBeNull();
  });

  it("parses the JSONC fixture with comments and trailing commas", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_jsonc.jsonc"),
    );

    expect(manifest.id).toBe("fixture-custom-jsonc");
    expect(manifest.type).toBe("light");
    expect(manifest.shadcnColors["primary"]).toBe("#0EA5E9");
    expect(manifest.editorColors["foreground"]).toBe("#111827");
    expect(manifest.tokenColors[0].foreground).toBe("#6B7280");
  });

  it("accepts empty shadcn_colors and editor_colors objects", () => {
    const manifest = QueryaThemeManifest.fromJsonString(`{
      "schema": "querya.theme.v1",
      "id": "empty-maps",
      "name": "Empty Maps",
      "type": "dark",
      "shadcn_colors": {},
      "editor_colors": {}
    }`);

    expect(manifest.shadcnColors).toEqual({});
    expect(manifest.editorColors).toEqual({});
  });

  it("returns frozen color maps (the TS shape of unmodifiable)", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_minimal.json"),
    );

    expect(() => {
      (manifest.shadcnColors as Record<string, string>)["new"] = "#000000";
    }).toThrow(TypeError);
    expect(() => {
      (manifest.editorColors as Record<string, string>)["new"] = "#000000";
    }).toThrow(TypeError);
  });

  it("ignores unknown root fields", () => {
    const manifest = QueryaThemeManifest.fromJsonString(`{
      "schema": "querya.theme.v1",
      "id": "with-unknown",
      "name": "Unknown Fields",
      "type": "dark",
      "shadcn_colors": {},
      "editor_colors": {},
      "futureField": true
    }`);
    expect(manifest.id).toBe("with-unknown");
  });

  it("throws when id is missing", () => {
    expect(() =>
      QueryaThemeManifest.fromJsonString(
        fixture("querya_custom_invalid_missing_id.json"),
      ),
    ).toThrow(/id/);
  });

  it("throws on invalid type", () => {
    expect(() =>
      QueryaThemeManifest.fromJsonString(`{
        "schema": "querya.theme.v1",
        "id": "bad-type",
        "name": "Bad Type",
        "type": "neon",
        "shadcn_colors": {},
        "editor_colors": {}
      }`),
    ).toThrow(QueryaThemeManifestParseException);
    expect(() =>
      QueryaThemeManifest.fromJsonString(`{
        "schema": "querya.theme.v1",
        "id": "bad-type",
        "name": "Bad Type",
        "type": "neon",
        "shadcn_colors": {},
        "editor_colors": {}
      }`),
    ).toThrow(/Invalid type/);
  });

  it("parses hc and hcLight under the canonical rule (#2388)", () => {
    const parse = (type: string): QueryaThemeManifest =>
      QueryaThemeManifest.fromJsonString(`{
        "schema": "querya.theme.v1",
        "id": "hc-fixture",
        "name": "HC Fixture",
        "type": "${type}",
        "shadcn_colors": {},
        "editor_colors": {}
      }`);

    const hc = parse("hc");
    expect(hc.type).toBe("hc");
    expect(hc.isDark).toBe(true);
    expect(hc.isLight).toBe(false);

    const hcLight = parse("hcLight");
    expect(hcLight.type).toBe("hcLight");
    // hcLight is not the literal `light` type — the canonical rule
    // (type != 'light' => dark) keeps it dark.
    expect(hcLight.isDark).toBe(true);
    expect(hcLight.isLight).toBe(false);

    expect(parse("HCLIGHT").type).toBe("hcLight");
  });

  it("throws on unsupported schema", () => {
    expect(() =>
      QueryaThemeManifest.fromJsonString(`{
        "schema": "querya.theme.v2",
        "id": "future",
        "name": "Future",
        "type": "dark",
        "shadcn_colors": {},
        "editor_colors": {}
      }`),
    ).toThrow(/Unsupported schema/);
  });

  it("throws on invalid JSON and non-object roots", () => {
    expect(() => QueryaThemeManifest.fromJsonString("{ not json }")).toThrow(
      QueryaThemeManifestParseException,
    );
    expect(() => QueryaThemeManifest.fromJsonString("[1, 2]")).toThrow(
      /Theme root must be a JSON object/,
    );
  });

  it("toJson / toJsonString round-trip the dark fixture", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_dark.json"),
    );
    const json = JSON.parse(manifest.toJsonString());
    expect(json.schema).toBe(queryaThemeSchemaV1);
    expect(json.id).toBe("fixture-custom-dark");
    expect(json.type).toBe("dark");
    expect(json.shadcn_colors.primary).toBe("#38BDF8");
    expect(json.tokenColors[0].scope).toEqual(["comment", "comment.line"]);

    const restored = QueryaThemeManifest.fromJsonString(manifest.toJsonString());
    expect(restored.id).toBe(manifest.id);
    expect(restored.tokenColors).toEqual(manifest.tokenColors);
  });
});