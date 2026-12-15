/**
 * #2439: the theme store — the consumer slice of the theme wave. Owns the
 * scanned catalog (`themesList`, every drop WITH its reason), the applied
 * selection (`loadThemeFromPath` + `themesRead`), its persistence across
 * sessions, and the apply-without-persist preview contract Studio (#2390)
 * mounts against. Flutter parity: `ThemeController`'s
 * `setThemeById` / `previewEditorManifest` / `endEditorPreview` /
 * `_syncSelectedThemeAfterRefresh`.
 *
 * The apply rides three halves: the workbench CSS vars (`themeApply`), the
 * mode attr + stored mode (`applyTheme`, mode = the theme's brightness —
 * the #2388 hc rule already folded into `theme.brightness` at parse time),
 * and the editor tokens (`setEditorThemeSource`, the #2384 bridge). The
 * `data-palette` repaint signal (#2385) fires on every apply so a same-mode
 * swap still repaints Glide/ECharts.
 */
import { defineStore } from "pinia";
import { ref } from "vue";
import {
  themesList,
  themesRead,
  type ThemeEntry,
  type ThemeScan,
} from "../api/themes";
import { setEditorThemeSource } from "../theme/editorHighlightStyle";
import { applyPalette, applyTheme, withThemeFade } from "../theme/queryaTheme";
import { loadThemeFromPath, type ThemeLoadResult } from "../theme/parser/themeScan";
import type { QueryaTheme } from "../theme/parser/queryaTheme";
import { applyThemeVars, clearThemeVars } from "../theme/themeApply";

const SELECTED_KEY = "querya.theme.selected";

/** Flutter `selectedThemeStartupFallbackMessage` — the picker's fallback
 * voice when the persisted selection cannot be restored. */
export const selectionFallbackMessage =
  "Selected theme failed to load. Using Querya Dark.";

interface PersistedSelection {
  readonly id: string;
  readonly path: string;
}

function readPersistedSelection(): PersistedSelection | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(SELECTED_KEY);
  } catch {
    return null; // a storage-less env reads as "no selection"
  }
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedSelection>;
    if (
      typeof parsed.id === "string" &&
      parsed.id.length > 0 &&
      typeof parsed.path === "string"
    ) {
      return { id: parsed.id, path: parsed.path };
    }
  } catch {
    // Corrupted storage reads as no selection (the prefs reset culture,
    // minus the status-bar voice — a selection miss is not an outage).
  }
  return null;
}

/** The themes-root boundary the include chain is contained in (#2441):
 * the Rust scan is FLAT (themes/registry.rs reads one directory, no
 * nesting), so a scanned entry's own directory IS the themes root — the
 * derivation the parser tests ride too. */
function themesRootOf(path: string): string {
  const norm = path.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  // #2471: a path with no directory above the file (relative "dark.json")
  // roots at the cwd ("") — never at the file itself, which would make
  // every include "outside the root". "/dark.json" roots at "" too; the
  // boundary check treats "" as the open cwd root.
  return i < 0 ? "" : norm.slice(0, i);
}

export const useThemeStore = defineStore("theme", () => {
  /** The whole scan — themes + skipped (the #2387 drop-reason contract). */
  const scan = ref<ThemeScan | null>(null);
  const scanError = ref<string | null>(null);
  const scanning = ref(false);

  const selectedId = ref<string | null>(null);
  const selectedPath = ref<string | null>(null);
  const appliedTheme = ref<QueryaTheme | null>(null);
  /** The load/restore failure voice (Flutter `_selectedThemeLoadError`). */
  const selectionError = ref<string | null>(null);
  const previewActive = ref(false);
  let previewRestore: { id: string | null; theme: QueryaTheme | null } | null =
    null;

  // The persisted selection hydrates the store at setup (the preferences
  // store's load()-in-setup culture); restoreSelection() re-loads the file.
  const persisted = readPersistedSelection();
  selectedId.value = persisted?.id ?? null;
  selectedPath.value = persisted?.path ?? null;

  function persist(): void {
    try {
      if (selectedId.value == null || selectedPath.value == null) {
        localStorage.removeItem(SELECTED_KEY);
        return;
      }
      localStorage.setItem(
        SELECTED_KEY,
        JSON.stringify({ id: selectedId.value, path: selectedPath.value }),
      );
    } catch {
      // Storage can be read-only (private mode / quota): the selection
      // stays in-memory for this session — the read side degrades the
      // same way (a corrupt key reads as "no selection").
    }
  }

  /** The scan refresh — "Refresh themes" and the dialog-open rescan ride
   * this; a failure is the scanError voice, the prior list stays. */
  async function refreshScan(): Promise<void> {
    if (scanning.value) return;
    scanning.value = true;
    try {
      scan.value = await themesList();
      scanError.value = null;
      syncSelectionAfterScan();
    } catch (err) {
      scanError.value = err instanceof Error ? err.message : String(err);
    } finally {
      scanning.value = false;
    }
  }

  /** Flutter `_syncSelectedThemeAfterRefresh`: a selection whose file the
   * scan lost keeps its in-memory theme but names the fallback voice; an
   * available selection clears the error. */
  function syncSelectionAfterScan(): void {
    if (selectedId.value == null || scan.value == null) return;
    const stillAvailable = scan.value.themes.some(
      (t) => t.id === selectedId.value,
    );
    selectionError.value = stillAvailable ? null : selectionFallbackMessage;
  }

  /**
   * The DOM half of an apply, inside the cross-fade gate: the editor source
   * is set FIRST (SqlEditor's compartment swap reads it at the END of the
   * fade window), then the CSS vars, the mode attr (the #2388 rule —
   * `theme.brightness` is `themeTypeIsDark`'s product, so `hc` lands dark),
   * and the data-palette repaint signal (#2385).
   */
  function applyWithFade(
    theme: QueryaTheme,
    paletteId: string,
    fadeMs: number,
  ): void {
    setEditorThemeSource(theme.editor);
    withThemeFade(fadeMs, () => {
      applyThemeVars(theme);
      applyTheme(theme.brightness === "light" ? "light" : "dark");
      applyPalette(paletteId);
    });
  }

  /**
   * The picker's apply: load the entry (`loadThemeFromPath` rides
   * `themesRead` + the include chain), then apply + persist. A load failure
   * is the selectionError voice — the previous selection stays applied.
   */
  async function selectTheme(
    entry: ThemeEntry,
    fadeMs = 0,
  ): Promise<ThemeLoadResult> {
    const result = await loadThemeFromPath(
      entry.path,
      themesRead,
      themesRootOf(entry.path),
    );
    if (!result.ok) {
      selectionError.value = result.message;
      return result;
    }
    selectedId.value = entry.id;
    selectedPath.value = entry.path;
    appliedTheme.value = result.theme;
    selectionError.value = null;
    // A fresh selection wins over any Studio preview in flight.
    previewActive.value = false;
    previewRestore = null;
    persist();
    applyWithFade(result.theme, entry.id, fadeMs);
    return result;
  }

  /**
   * Studio's preview contract (#2390): apply WITHOUT persisting. The
   * selection `endPreview` restores is whatever was applied before the
   * preview started (Flutter `previewEditorManifest` / `endEditorPreview`).
   */
  function previewTheme(
    theme: QueryaTheme,
    paletteId: string,
    fadeMs = 0,
  ): void {
    if (!previewActive.value) {
      previewRestore = { id: selectedId.value, theme: appliedTheme.value };
      previewActive.value = true;
    }
    appliedTheme.value = theme;
    applyWithFade(theme, paletteId, fadeMs);
  }

  /** Ends the preview: the pre-preview selection returns, else the preset
   * pair takes over (nothing was applied before the preview). */
  function endPreview(fadeMs = 0): void {
    if (!previewActive.value) return;
    previewActive.value = false;
    const restore = previewRestore;
    previewRestore = null;
    if (restore?.theme != null && restore.id != null) {
      appliedTheme.value = restore.theme;
      applyWithFade(restore.theme, restore.id, fadeMs);
    } else {
      clearSelection(fadeMs);
    }
  }

  /**
   * Back to the preset pair: the CSS-var overrides, the palette signal and
   * the editor source all come off. The stored mode attr stays — the Theme
   * mode select owns it.
   */
  function clearSelection(fadeMs = 0): void {
    selectedId.value = null;
    selectedPath.value = null;
    appliedTheme.value = null;
    selectionError.value = null;
    persist();
    setEditorThemeSource(null);
    withThemeFade(fadeMs, () => {
      clearThemeVars();
      applyPalette(null);
    });
  }

  /**
   * Boot restore: the persisted selection re-loads against the CURRENT
   * scan. A miss or a load failure leaves the preset pair applied and names
   * the fallback voice (Flutter `selectedThemeStartupFallbackMessage`).
   */
  async function restoreSelection(): Promise<void> {
    if (selectedId.value == null) return;
    if (scan.value == null) await refreshScan();
    const entry = scan.value?.themes.find(
      (t) => t.id === selectedId.value,
    );
    if (entry == null) {
      selectionError.value = selectionFallbackMessage;
      return;
    }
    const result = await loadThemeFromPath(
      entry.path,
      themesRead,
      themesRootOf(entry.path),
    );
    if (!result.ok) {
      selectionError.value = selectionFallbackMessage;
      return;
    }
    selectedPath.value = entry.path;
    appliedTheme.value = result.theme;
    selectionError.value = null;
    applyWithFade(result.theme, entry.id, 0);
  }

  return {
    scan,
    scanError,
    scanning,
    selectedId,
    selectedPath,
    appliedTheme,
    selectionError,
    previewActive,
    refreshScan,
    selectTheme,
    previewTheme,
    endPreview,
    clearSelection,
    restoreSelection,
  };
});