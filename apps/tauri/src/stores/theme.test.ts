//! #2439: the theme store — the scan (with drop reasons), the apply
//! (loadThemeFromPath + themesRead → CSS vars / data-theme / repaint signal
//! / editor bridge), the persistence, the boot restore and the Studio
//! apply-without-persist preview contract. The themes wire is mocked; the
//! parser, the bridge and the DOM half are the real thing.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

import { themesList, themesRead, type ThemeEntry } from "../api/themes";
import { useThemeStore, selectionFallbackMessage } from "./theme";
import {
  currentEditorTheme,
  setEditorThemeSource,
} from "../theme/editorHighlightStyle";
import { formatVsCodeColor } from "../theme/parser/color";
import {
  queryaEditorDarkDefault,
  queryaEditorLightDefault,
} from "../theme/parser/editorTheme";
import { queryaThemeLightDefault } from "../theme/parser/queryaTheme";
import type { QueryaTheme } from "../theme/parser/queryaTheme";

vi.mock("../api/themes", () => ({
  themesList: vi.fn(),
  themesRead: vi.fn(),
}));

const SELECTED_KEY = "querya.theme.selected";
const MODE_KEY = "querya.theme";

// The preferences.test.ts / PreferencesDialog.test.ts precedent: this env
// falls localStorage through to node — the store reads it at setup.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};

function fixtureRaw(name: string): string {
  return readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");
}

/** The production reader shape: path → the fixture with that basename. */
function fixtureReader(): (path: string) => Promise<string> {
  return async (path: string) => {
    const base = path.split("/").pop();
    return fixtureRaw(base ?? path);
  };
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

const root = document.documentElement;

function newStore() {
  setActivePinia(createPinia());
  return useThemeStore();
}

beforeEach(() => {
  vi.mocked(themesList).mockReset();
  vi.mocked(themesRead).mockReset();
  localStorage.clear();
  setEditorThemeSource(null);
  for (const attr of ["data-theme", "data-palette"]) root.removeAttribute(attr);
  for (const name of [
    "--q-canvas",
    "--q-primary",
    "--q-sidebar-bg",
    "--q-editor-bg",
  ]) {
    root.style.removeProperty(name);
  }
});

describe("theme store — scan (#2387 drop-reason contract)", () => {
  it("refreshScan stores the scan; skips ride along", async () => {
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("a")],
      skipped: [{ file: "broken.json", reason: "Invalid JSON: x" }],
    });
    const store = newStore();
    await store.refreshScan();
    expect(store.scan?.themes).toHaveLength(1);
    expect(store.scan?.skipped[0]?.reason).toContain("Invalid JSON");
    expect(store.scanError).toBeNull();
  });

  it("a scan failure is the scanError voice, the prior list stays", async () => {
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("a")],
      skipped: [],
    });
    const store = newStore();
    await store.refreshScan();
    vi.mocked(themesList).mockRejectedValue(new Error("dir gone"));
    await store.refreshScan();
    expect(store.scanError).toBe("dir gone");
    expect(store.scan?.themes).toHaveLength(1);
  });
});

describe("theme store — selectTheme applies + persists", () => {
  it("the workbench half: CSS vars, data-theme from brightness, palette signal", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    const result = await store.selectTheme(entry("querya_custom_dark"));
    expect(result.ok).toBe(true);
    expect(store.selectedId).toBe("querya_custom_dark");
    expect(root.style.getPropertyValue("--q-canvas")).toBe("#09090b");
    expect(root.getAttribute("data-theme")).toBe("dark");
    // #2385: the same-mode repaint signal names the applied palette.
    expect(root.getAttribute("data-palette")).toBe("querya_custom_dark");
    // The stored mode rides applyTheme (Flutter setThemeMode parity).
    expect(localStorage.getItem(MODE_KEY)).toBe("dark");
  });

  it("light custom themes land the light mode (the #2388 rule)", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    await store.selectTheme(entry("querya_custom_light"));
    expect(root.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem(MODE_KEY)).toBe("light");
  });

  it("hc maps to dark — the canonical brightness rule at the store", async () => {
    vi.mocked(themesRead).mockResolvedValue(
      JSON.stringify({
        name: "HC",
        type: "hc",
        colors: { "editor.background": "#101014" },
      }),
    );
    const store = newStore();
    const result = await store.selectTheme(entry("hc-theme"));
    expect(result.ok).toBe(true);
    expect(store.appliedTheme?.brightness).toBe("dark");
    expect(root.getAttribute("data-theme")).toBe("dark");
  });

  it("the editor half: the bridge paints the theme's folded tokens", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    await store.selectTheme(entry("one_dark"));
    // one_dark.json folds #c678dd/#98c379/#5c6370 into the keyword/string/
    // comment groups (#2383/#2384) — the bridge paints exactly those.
    const e = currentEditorTheme();
    expect(e.keyword).toBe(0xffc678dd);
    expect(e.string).toBe(0xff98c379);
    expect(e.comment).toBe(0xff5c6370);
  });

  it("persists the selection and rehydrates a new store from it", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    await store.selectTheme(entry("querya_custom_dark"));
    const stored = JSON.parse(localStorage.getItem(SELECTED_KEY) ?? "null");
    expect(stored).toEqual({
      id: "querya_custom_dark",
      path: "/themes/querya_custom_dark.json",
    });
    // A fresh store (new session) hydrates the selection at setup.
    const reopened = newStore();
    expect(reopened.selectedId).toBe("querya_custom_dark");
  });

  it("a read-only storage write degrades — the apply still paints (#2439 review)", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    const originalSet = localStorage.setItem;
    const originalRemove = localStorage.removeItem;
    localStorage.setItem = () => {
      throw new Error("quota exceeded");
    };
    localStorage.removeItem = () => {
      throw new Error("quota exceeded");
    };
    try {
      const result = await store.selectTheme(entry("querya_custom_dark"));
      expect(result.ok).toBe(true);
      expect(store.selectedId).toBe("querya_custom_dark");
      // The DOM half is not storage-dependent — it paints regardless.
      expect(root.style.getPropertyValue("--q-canvas")).toBe("#09090b");
      expect(root.getAttribute("data-theme")).toBe("dark");
      expect(root.getAttribute("data-palette")).toBe("querya_custom_dark");
    } finally {
      localStorage.setItem = originalSet;
      localStorage.removeItem = originalRemove;
    }
  });

  it("the #2441 containment rides through: an include outside the root skips the entry", async () => {
    vi.mocked(themesRead).mockImplementation(async (path: string) => {
      const base = path.split("/").pop() ?? path;
      if (base === "escaper.json") {
        return JSON.stringify({ name: "Escaper", include: "../outside.json" });
      }
      return fixtureRaw(base);
    });
    const store = newStore();
    const result = await store.selectTheme(
      entry("escaper", { format: "vscode" }),
    );
    expect(result.ok).toBe(false);
    expect(store.selectionError).toContain("Include outside themes root");
  });

  /// #2471: a theme path with no directory above it (relative "dark_plus.json")
  /// roots the include chain at the cwd — the old derivation made the FILE
  /// itself the root, so every same-directory include fell outside it.
  it("a root-level theme path still resolves its own include (#2471)", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    const result = await store.selectTheme(
      entry("dark_plus", {
        format: "vscode",
        fileName: "dark_plus.json",
        path: "dark_plus.json",
      }),
    );
    expect(result.ok).toBe(true);
  });

  it("a load failure is the selectionError voice; nothing applies", async () => {
    vi.mocked(themesRead).mockRejectedValue(
      new Error("theme file not found: /themes/gone.json"),
    );
    const store = newStore();
    const result = await store.selectTheme(entry("gone"));
    expect(result.ok).toBe(false);
    expect(store.selectionError).toContain("theme file not found");
    expect(store.selectedId).toBeNull();
    expect(root.style.getPropertyValue("--q-canvas")).toBe("");
    expect(localStorage.getItem(SELECTED_KEY)).toBeNull();
  });

  it("the include chain rides loadThemeFromPath (dark_plus + base)", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    const result = await store.selectTheme(
      entry("dark_plus", { format: "vscode", fileName: "dark_plus.json" }),
    );
    expect(result.ok).toBe(true);
    const theme = (result as { ok: true; theme: QueryaTheme }).theme;
    // The base's palette merged through the include (#2386): the canvas is
    // the base's statusBar.background (#007acc in the 17-key map), not the
    // dark preset's black.
    expect(theme.workbench.canvas).toBe(0xff007acc);
    expect(root.style.getPropertyValue("--q-canvas")).toBe(
      formatVsCodeColor(theme.workbench.canvas),
    );
  });
});

describe("theme store — restoreSelection (boot)", () => {
  it("re-loads the persisted selection against the current scan", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("querya_custom_dark")],
      skipped: [],
    });
    // Session one: select + persist.
    const first = newStore();
    await first.selectTheme(entry("querya_custom_dark"));
    // Session two: a fresh store restores from the same localStorage.
    root.removeAttribute("data-palette");
    root.style.removeProperty("--q-canvas");
    const second = newStore();
    expect(second.appliedTheme).toBeNull();
    await second.restoreSelection();
    expect(second.selectionError).toBeNull();
    expect(root.style.getPropertyValue("--q-canvas")).toBe("#09090b");
    expect(root.getAttribute("data-palette")).toBe("querya_custom_dark");
  });

  it("a selection the scan lost names the fallback voice", async () => {
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("other")],
      skipped: [],
    });
    localStorage.setItem(
      SELECTED_KEY,
      JSON.stringify({ id: "querya_custom_dark", path: "/themes/x.json" }),
    );
    const store = newStore();
    await store.restoreSelection();
    expect(store.selectionError).toBe(selectionFallbackMessage);
    expect(store.appliedTheme).toBeNull();
  });

  it("refreshScan after the file is lost keeps the in-memory theme", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    vi.mocked(themesList).mockResolvedValue({
      themes: [entry("querya_custom_dark")],
      skipped: [],
    });
    const store = newStore();
    await store.selectTheme(entry("querya_custom_dark"));
    vi.mocked(themesList).mockResolvedValue({ themes: [], skipped: [] });
    await store.refreshScan();
    expect(store.appliedTheme).not.toBeNull();
    expect(store.selectionError).toBe(selectionFallbackMessage);
  });
});

describe("theme store — preview + clear (Studio contract #2390)", () => {
  it("previewTheme applies WITHOUT persisting; endPreview restores", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    await store.selectTheme(entry("querya_custom_dark"));
    const dark = store.appliedTheme!;

    store.previewTheme(queryaThemeLightDefault, "preview-light");
    expect(store.previewActive).toBe(true);
    expect(store.selectedId).toBe("querya_custom_dark");
    expect(localStorage.getItem(SELECTED_KEY)).toContain("querya_custom_dark");
    expect(root.getAttribute("data-theme")).toBe("light");

    store.endPreview();
    expect(store.previewActive).toBe(false);
    expect(store.appliedTheme).toBe(dark);
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(root.getAttribute("data-palette")).toBe("querya_custom_dark");
  });

  it("endPreview without a prior selection falls back to the preset pair", async () => {
    vi.mocked(themesRead).mockImplementation(fixtureReader());
    const store = newStore();
    await store.selectTheme(entry("querya_custom_dark"));
    store.clearSelection();
    expect(root.style.getPropertyValue("--q-canvas")).toBe("");
    expect(root.getAttribute("data-palette")).toBeNull();
    expect(localStorage.getItem(SELECTED_KEY)).toBeNull();
    // The editor source is off — the bridge falls back to the preset pair.
    expect(currentEditorTheme()).toBe(queryaEditorDarkDefault);

    store.previewTheme(queryaThemeLightDefault, "preview-light");
    store.endPreview();
    expect(root.style.getPropertyValue("--q-canvas")).toBe("");
    // No prior selection → the preset pair takes over (the mode attr the
    // preview left stays — the Theme mode select owns it).
    expect(root.getAttribute("data-theme")).toBe("light");
    expect(currentEditorTheme()).toBe(queryaEditorLightDefault);
  });
});