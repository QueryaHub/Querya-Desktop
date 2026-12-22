/**
 * The include chain (#2386): base-merged-first resolution with the depth
 * cap and the cycle guard, plus the Dark+ day-one case — a zero-color
 * theme imports with its base's FULL palette (Flutter imports it nearly
 * empty; this is the documented Tauri deviation).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  INCLUDE_MAX_DEPTH,
  resolveThemeIncludes,
  type ThemeFileReader,
} from "./includeChain";
import { loadThemeFromPath, loadThemeFromRaw } from "./themeScan";
import { scanThemeFile } from "./themeDefinition";

/** A reader over an in-memory file map — rejects like `themes_read` does. */
function readerOver(files: Readonly<Record<string, string>>): ThemeFileReader {
  return async (path: string): Promise<string> => {
    const content = files[path];
    if (content === undefined) throw new Error(`theme file not found: ${path}`);
    return content;
  };
}

const doc = (json: Record<string, unknown>): string => JSON.stringify(json);

async function resolve(
  files: Readonly<Record<string, string>>,
  path: string,
  rootDir: string = "/t",
) {
  return resolveThemeIncludes(path, files[path], readerOver(files), rootDir);
}

describe("resolveThemeIncludes", () => {
  it("merges base first — the including theme's colors win per key", async () => {
    const result = await resolve(
      {
        "/t/a.json": doc({
          name: "A",
          include: "./b.json",
          colors: { "editor.background": "#111111" },
        }),
        "/t/b.json": doc({
          colors: {
            "editor.background": "#222222",
            "editor.foreground": "#ffffff",
          },
        }),
      },
      "/t/a.json",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, Record<string, string>>;
    // Child overrides the shared key; the base-only key survives.
    expect(merged["colors"]["editor.background"]).toBe("#111111");
    expect(merged["colors"]["editor.foreground"]).toBe("#ffffff");
    // The including theme's identity fields stay.
    expect(JSON.parse(result.raw)["name"]).toBe("A");
  });

  it("resolves relative includes across directories (../ and nested)", async () => {
    const result = await resolve(
      {
        "/t/nested/a.json": doc({ include: "../b.json" }),
        "/t/b.json": doc({ include: "./c.json", colors: { k1: "v1" } }),
        "/t/c.json": doc({ colors: { k2: "v2" } }),
      },
      "/t/nested/a.json",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, Record<string, string>>;
    expect(merged["colors"]["k1"]).toBe("v1");
    expect(merged["colors"]["k2"]).toBe("v2");
  });

  it("array includes merge in order — later entries override earlier", async () => {
    const result = await resolve(
      {
        "/t/a.json": doc({ include: ["./b.json", "./c.json"] }),
        "/t/b.json": doc({ colors: { shared: "b", onlyB: "b" } }),
        "/t/c.json": doc({ colors: { shared: "c" } }),
      },
      "/t/a.json",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, Record<string, string>>;
    expect(merged["colors"]["shared"]).toBe("c");
    expect(merged["colors"]["onlyB"]).toBe("b");
  });

  it("stops at the depth cap instead of walking forever", async () => {
    // A chain one hop DEEPER than the cap: the deepest layer must not load.
    const files: Record<string, string> = {};
    const count = INCLUDE_MAX_DEPTH + 3;
    for (let i = 0; i < count; i++) {
      const json: Record<string, unknown> = { [`k${i}`]: `v${i}` };
      if (i < count - 1) json["include"] = `./f${i + 1}.json`;
      files[`/t/f${i}.json`] = doc(json);
    }
    const result = await resolve(files, "/t/f0.json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, string>;
    // Root + INCLUDE_MAX_DEPTH hops load; anything deeper truncates.
    for (let i = 0; i <= INCLUDE_MAX_DEPTH; i++) {
      expect(merged[`k${i}`], `k${i}`).toBe(`v${i}`);
    }
    expect(merged[`k${INCLUDE_MAX_DEPTH + 1}`]).toBeUndefined();
  });

  it("cycle guard — a mutual include ends the walk, no hang", async () => {
    const result = await resolve(
      {
        "/t/a.json": doc({ include: "./b.json", ka: "a" }),
        "/t/b.json": doc({ include: "./a.json", kb: "b" }),
      },
      "/t/a.json",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, string>;
    expect(merged["ka"]).toBe("a");
    expect(merged["kb"]).toBe("b");
  });

  it("cycle guard — a self include ends the walk", async () => {
    const result = await resolve(
      { "/t/a.json": doc({ include: "./a.json", ka: "a" }) },
      "/t/a.json",
    );
    expect(result.ok).toBe(true);
  });

  it("a missing include is a per-entry skip reason, not a crash", async () => {
    const result = await resolve(
      { "/t/a.json": doc({ include: "./gone.json" }) },
      "/t/a.json",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("gone.json");
    expect(result.reason).toContain("Include not found");
  });

  // #2704 m1: one broken include no longer kills the whole chain — VS
  // Code loads what it can. The broken entry rides as a skip; the
  // readable ones still merge.
  it("a broken include among good ones still loads the chain (#2704 m1)", async () => {
    const result = await resolve(
      {
        "/t/a.json": doc({
          include: ["./gone.json", "./b.json"],
          colors: { a: "from-a" },
        }),
        "/t/b.json": doc({ colors: { b: "from-b" } }),
      },
      "/t/a.json",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, Record<string, string>>;
    expect(merged["colors"]["a"]).toBe("from-a");
    expect(merged["colors"]["b"]).toBe("from-b");
  });

  it("a chain whose ONLY include is broken fails with the skip reason (#2704 m1)", async () => {
    const result = await resolve(
      { "/t/a.json": doc({ include: ["./gone.json"] }) },
      "/t/a.json",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("gone.json");
  });

  // #2704 m3: "C:/a/../../b" kept its drive (the ".." walk used to pop
  // the drive letter off as a segment), and the cycle key folds the case
  // of a drive path — "c:/t/a.json" includes the same file as "C:/t/a.json".
  it("normalizePath keeps the Windows drive letter through a .. walk (#2704 m3)", async () => {
    // "C:/t/deep/a.json" includes "../base.json" → "C:/t/base.json":
    // the drive SURVIVES the .. walk (the old normalizePath popped "C:"
    // off as a segment, so the walk lost the drive with it).
    const result = await resolve(
      {
        "C:/t/deep/a.json": doc({ include: "../base.json" }),
        "C:/t/base.json": doc({ colors: { k: "v" } }),
      },
      "C:/t/deep/a.json",
      "C:/t",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, Record<string, string>>;
    expect(merged["colors"]["k"]).toBe("v");
  });

  it("the cycle key folds the case of a drive path (#2704 m3)", async () => {
    // The base re-includes the root in a DIFFERENT case — the fold key
    // sees the already-visited root and ends the walk (no re-read, no
    // infinite loop). Without the fold, "C:/t/A.JSON" ≠ "C:/t/a.json".
    const read: string[] = [];
    const reader: ThemeFileReader = async (path: string) => {
      read.push(path);
      if (path === "C:/t/b.json") return doc({ include: "./a.json" });
      return doc({ name: "layer" });
    };
    const result = await resolveThemeIncludes(
      "C:/t/a.json",
      doc({ include: "./b.json" }),
      reader,
      "C:/t",
    );
    expect(result.ok).toBe(true);
    // The self re-include hit the guard — the walk never reads "a.json"
    // a second time.
    expect(read).toEqual(["C:/t/b.json"]);
  });

  it("an include escaping the themes root is a skip reason, never a read", async () => {
    // #2441 containment: `../../escape` walks past the root — the file
    // EXISTS in the map, but containment must reject it before the read.
    const files = {
      "/t/a.json": doc({ include: "../../escape.json" }),
      "/escape.json": doc({ colors: { k: "escaped" } }),
    };
    const read: string[] = [];
    const reader: ThemeFileReader = async (path: string) => {
      read.push(path);
      return readerOver(files)(path);
    };
    const result = await resolveThemeIncludes(
      "/t/a.json",
      files["/t/a.json"],
      reader,
      "/t",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("Include outside themes root");
    expect(result.reason).toContain("../../escape.json");
    // "Не чтение", literal: the escaped path never reached the reader.
    expect(read).not.toContain("/escape.json");
  });

  /// #2471: a root-level theme file (no directory above it) roots the
  /// chain at the cwd ("") — its own "./base.json" include must resolve,
  /// not die on a boundary made of the file's own name.
  it("a root-relative theme includes its same-directory base", async () => {
    const result = await resolve(
      {
        "dark.json": doc({ name: "Dark", include: "./base.json" }),
        "base.json": doc({ colors: { "editor.background": "#222222" } }),
      },
      "dark.json",
      "",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, Record<string, string>>;
    expect(merged["colors"]["editor.background"]).toBe("#222222");
  });

  it("an absolute include outside the themes root is refused too", async () => {
    const result = await resolve(
      {
        "/t/a.json": doc({ include: "/etc/escape.json" }),
        "/etc/escape.json": doc({ colors: { k: "escaped" } }),
      },
      "/t/a.json",
      "/t",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("Include outside themes root");
  });

  it("a JSONC base layer strips before merge", async () => {
    const result = await resolve(
      {
        "/t/a.json": doc({ include: "./b.jsonc" }),
        // Comments + trailing commas: JSONC, like real-world theme files.
        // (A comment eats the line — stripJsonc is single-pass, so the
        // comma BEFORE a comment would survive; this fixture keeps the
        // trailing comma away from it.)
        "/t/b.jsonc": '{ // dark\n  "colors": { "editor.background": "#282c34" }\n}',
      },
      "/t/a.json",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = JSON.parse(result.raw) as Record<string, Record<string, string>>;
    expect(merged["colors"]["editor.background"]).toBe("#282c34");
  });
});

describe("loadThemeFromPath (Dark+ day-one case)", () => {
  const dir = `${process.cwd()}/fixtures/themes`;
  const readFile: ThemeFileReader = async (path: string) =>
    readFileSync(path, "utf8");

  it("imports a zero-color theme with its base's FULL palette", async () => {
    const result = await loadThemeFromPath(
      `${dir}/dark_plus.json`,
      readFile,
      dir,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.theme.brightness).toBe("dark");
    // The base palette lands on the workbench tokens (the 17-key map).
    expect(result.theme.workbench.editorBackground).toBe(0xff1e1e1e);
    expect(result.theme.workbench.sidebarBackground).toBe(0xff252526);
    // activityBar.background AND statusBar.background both map to
    // workbench.canvas — the later key in the file wins (0xff007acc).
    expect(result.theme.workbench.canvas).toBe(0xff007acc);
    expect(result.theme.workbench.accent).toBe(0xff007fd4);
    // And the base's tokenColors ride along for syntax highlighting.
    expect(result.theme.tokenColors).toHaveLength(3);
  });

  it("the same file WITHOUT chain resolution fails as empty (the day-one bug)", async () => {
    // Regression proof: the sync loader sees zero colors; the include
    // chain is what makes Dark+ importable (docs/theme-import.md).
    const raw = readFileSync(`${dir}/dark_plus.json`, "utf8");
    const definition = scanThemeFile(raw, { fileName: "dark_plus.json" });
    expect(definition).not.toBeNull();
    expect(loadThemeFromRaw(raw, definition!)).toEqual({
      ok: false,
      message: 'Theme file has no "colors" section to import.',
    });
  });

  it("a missing theme file is a failure value, not a throw", async () => {
    const result = await loadThemeFromPath(`${dir}/nope.json`, readFile, dir);
    expect(result.ok).toBe(false);
  });

  it("a broken include is a per-entry skip reason", async () => {
    const files = readerOver({
      "/t/a.json": doc({ name: "A", include: "./b.json" }),
    });
    const result = await loadThemeFromPath("/t/a.json", files, "/t");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("Include not found");
  });
});