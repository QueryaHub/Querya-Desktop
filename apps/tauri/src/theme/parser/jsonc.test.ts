/**
 * Port of `test/core/theme/parser/jsonc_preprocessor_test.dart` (#2383).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { stripJsonc } from "./jsonc";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("stripJsonc", () => {
  it("removes line comments outside strings", () => {
    const input = `{
  // sidebar
  "a": 1
}
`;
    const out = stripJsonc(input);
    expect(out.includes("//")).toBe(false);
    expect(out.includes('"a"')).toBe(true);
  });

  it("preserves // inside string", () => {
    const input = '{"x": "http://example.com"}';
    expect(stripJsonc(input)).toContain("http://");
  });

  it("removes block comments", () => {
    const input = '{ /* block */ "k": 2 }';
    const out = stripJsonc(input);
    expect(out.includes("/*")).toBe(false);
    expect(out.includes('"k"')).toBe(true);
  });

  it("removes trailing comma", () => {
    const input = '{"a": 1,}';
    expect(stripJsonc(input)).toBe('{"a": 1}');
  });

  it("parses invalid-trailing-comma.jsonc fixture via the strip", () => {
    const raw = fixture("invalid-trailing-comma.jsonc");
    const cleaned = stripJsonc(raw);
    expect(cleaned.includes("//")).toBe(false);
    expect(cleaned.includes(",}")).toBe(false);
    expect(cleaned).toContain('"editor.background"');
  });

  it("keeps string literals byte for byte, escapes included", () => {
    const input = '{"a": "q\\"uote // not a comment", "b": "back\\\\"}';
    expect(stripJsonc(input)).toBe(input);
  });

  it("comment markers and trailing commas inside strings survive", () => {
    const input = '{"a": "/* x */", "b": "[1,]", "c": "x,}"}';
    expect(stripJsonc(input)).toBe(input);
  });

  it("an unterminated string is copied to the end", () => {
    expect(stripJsonc('{"a": "oops')).toBe('{"a": "oops');
  });

  it("a trailing backslash at the end of input does not throw", () => {
    expect(stripJsonc('{"a": "x\\')).toBe('{"a": "x\\');
  });

  it("comments and trailing commas around many strings", () => {
    let input = "{\n";
    for (let i = 0; i < 200; i++) {
      input += `  // token ${i}\n  "k${i}": "#${i
        .toString(16)
        .padStart(6, "0")}",\n`;
    }
    input += "}";
    const cleaned = stripJsonc(input);
    expect(cleaned.includes("//")).toBe(false);
    expect(cleaned.includes(",\n}")).toBe(false);
    expect(cleaned).toContain('"k199": "#0000c7"');
  });

  it("strips before decode even for .json files (the scan path)", () => {
    // The shipped samples are .jsonc; dark_subset.json decodes clean.
    const manifest = JSON.parse(stripJsonc(fixture("dark_subset.json")));
    expect(manifest.colors["editor.background"]).toBe("#1e1e1e");
  });
});