/**
 * #2384: the HighlightStyle bridge — the seven editor groups reach the CM6
 * tags lang-sql emits, and the #2383 fixtures fold to the same styles
 * (tokenColors → applyTokenColorsToEditor → HighlightStyle colors).
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { HighlightStyle } from "@codemirror/language";
import { tags, type Tag } from "@lezer/highlight";

import {
  buildEditorHighlightStyle,
  currentEditorTheme,
  effectiveDark,
  setEditorThemeSource,
} from "./editorHighlightStyle";
import { formatVsCodeColor } from "./parser/color";
import {
  editorCopyWith,
  queryaEditorDarkDefault,
  queryaEditorLightDefault,
} from "./parser/editorTheme";
import { scanThemeFile } from "./parser/themeDefinition";
import { loadThemeFromRaw } from "./parser/themeScan";
import type { QueryaTheme } from "./parser/queryaTheme";

// The system-theme fallback reads matchMedia; jsdom ships it and the guard
// below never fires — the stub is belt-and-braces (the ConnectionsPanel
// .test.ts precedent, #2792).
if (typeof window.matchMedia !== "function") {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function loadFixture(name: string): QueryaTheme {
  const raw = readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");
  const definition = scanThemeFile(raw, { fileName: name });
  const result = loadThemeFromRaw(raw, definition!);
  expect(result.ok, name).toBe(true);
  return (result as { ok: true; theme: QueryaTheme }).theme;
}

/** The color spec `style` assigns to `tag`, or undefined when unmapped. */
function colorFor(style: HighlightStyle, tag: Tag): string | undefined {
  for (const spec of style.specs) {
    const t = spec.tag as Tag | readonly Tag[];
    if (Array.isArray(t) ? t.includes(tag) : t === tag) {
      return spec.color as string | undefined;
    }
  }
  return undefined;
}

describe("buildEditorHighlightStyle", () => {
  it("paints the seven groups from the dark preset", () => {
    const style = buildEditorHighlightStyle(queryaEditorDarkDefault);
    const e = queryaEditorDarkDefault;
    expect(colorFor(style, tags.comment)).toBe(formatVsCodeColor(e.comment));
    expect(colorFor(style, tags.keyword)).toBe(formatVsCodeColor(e.keyword));
    expect(colorFor(style, tags.bool)).toBe(formatVsCodeColor(e.keyword));
    expect(colorFor(style, tags.null)).toBe(formatVsCodeColor(e.keyword));
    expect(colorFor(style, tags.string)).toBe(formatVsCodeColor(e.string));
    expect(colorFor(style, tags.number)).toBe(formatVsCodeColor(e.number));
    expect(colorFor(style, tags.operator)).toBe(formatVsCodeColor(e.operator));
    expect(colorFor(style, tags.typeName)).toBe(formatVsCodeColor(e.type));
  });

  it("leaves identifiers and punctuation unmapped (foreground fallback)", () => {
    const style = buildEditorHighlightStyle(queryaEditorDarkDefault);
    expect(colorFor(style, tags.name)).toBeUndefined();
    expect(colorFor(style, tags.punctuation)).toBeUndefined();
  });

  it("the light preset drives its own group colors", () => {
    const style = buildEditorHighlightStyle(queryaEditorLightDefault);
    expect(colorFor(style, tags.keyword)).toBe(
      formatVsCodeColor(queryaEditorLightDefault.keyword),
    );
    expect(colorFor(style, tags.comment)).toBe(
      formatVsCodeColor(queryaEditorLightDefault.comment),
    );
  });
});

describe("fixture parity — tokenColors → folded groups → HighlightStyle", () => {
  it("one_dark.json folds to #c678dd keyword / #98c379 string / #5c6370 comment", () => {
    const theme = loadFixture("one_dark.json");
    const style = buildEditorHighlightStyle(theme.editor);
    // The fold (applyTokenColorsToEditor) consumed the fixture's tokenColors…
    expect(theme.editor.keyword).toBe(0xffc678dd);
    expect(theme.editor.string).toBe(0xff98c379);
    expect(theme.editor.comment).toBe(0xff5c6370);
    // …and the bridge paints exactly those group colors.
    expect(colorFor(style, tags.keyword)).toBe("#c678dd");
    expect(colorFor(style, tags.string)).toBe("#98c379");
    expect(colorFor(style, tags.comment)).toBe("#5c6370");
    // A group the fixture never styles keeps the fold's foreground fallback.
    expect(colorFor(style, tags.number)).toBe(formatVsCodeColor(theme.editor.number));
    expect(theme.editor.number).toBe(theme.editor.foreground);
  });

  it("dracula_tokens.json folds through the multi-scope rules", () => {
    const theme = loadFixture("dracula_tokens.json");
    const style = buildEditorHighlightStyle(theme.editor);
    expect(theme.editor.keyword).toBe(0xffff79c6);
    expect(theme.editor.number).toBe(0xffbd93f9);
    expect(colorFor(style, tags.keyword)).toBe("#ff79c6");
    expect(colorFor(style, tags.number)).toBe("#bd93f9");
    expect(colorFor(style, tags.comment)).toBe("#6272a4");
    expect(colorFor(style, tags.string)).toBe("#f1fa8c");
  });
});

describe("effectiveDark / currentEditorTheme", () => {
  const root = document.documentElement;
  const original = root.getAttribute("data-theme");

  afterEach(() => {
    if (original == null) root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", original);
  });

  it("data-theme wins over the OS preference", () => {
    root.setAttribute("data-theme", "light");
    expect(effectiveDark()).toBe(false);
    root.setAttribute("data-theme", "dark");
    expect(effectiveDark()).toBe(true);
  });

  it("the unset (system) case falls back to matchMedia", () => {
    root.removeAttribute("data-theme");
    expect(effectiveDark()).toBe(
      window.matchMedia("(prefers-color-scheme: dark)").matches,
    );
    expect(currentEditorTheme()).toBe(
      effectiveDark() ? queryaEditorDarkDefault : queryaEditorLightDefault,
    );
  });
});

describe("setEditorThemeSource (#2439 — the store's editor half)", () => {
  const root = document.documentElement;
  const original = root.getAttribute("data-theme");

  afterEach(() => {
    setEditorThemeSource(null);
    if (original == null) root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", original);
  });

  it("the applied theme's folded tokens win over the preset pair", () => {
    const custom = editorCopyWith(queryaEditorDarkDefault, {
      keyword: 0xff00ff00,
    });
    setEditorThemeSource(custom);
    expect(currentEditorTheme()).toBe(custom);
    // The bridge paints the override, not the preset.
    const style = buildEditorHighlightStyle(currentEditorTheme());
    expect(colorFor(style, tags.keyword)).toBe("#00ff00");
  });

  it("null hands the runtime source back to the preset pair", () => {
    setEditorThemeSource(queryaEditorDarkDefault);
    setEditorThemeSource(null);
    // data-theme is unset here → the effectiveDark rule (matchMedia stub:
    // light) picks the preset, exactly as before the store slice.
    root.removeAttribute("data-theme");
    expect(currentEditorTheme()).toBe(queryaEditorLightDefault);
  });
});