import { defineStore } from "pinia";
import { onScopeDispose, reactive, watch } from "vue";
import { useShellStatusStore } from "./shellStatus";

const STORAGE_KEY = "querya.preferences.v1";

export type PrefsState = {
  checkUpdatesOnStartup: boolean;
  updateChannel: "stable" | "dev";
  confirmDestructive: boolean;
  editorFontSize: number;
  /** null = no limit */
  pgTimeoutSec: number | null;
  mysqlTimeoutSec: number | null;
  sqliteTimeoutSec: number | null;
  historyMax: number;
  maxResultRows: number;
  mcpEnabled: boolean;
  /** Connection ids exposed to MCP clients (session filter). */
  mcpSharedIds: string[];
  /** Percent — default 100. Presets or 1% fine values (75–200). */
  uiScale: number;
  animateThemeChanges: boolean;
  /** #2100: the welcome tour's seen flag — the first-run auto-open
   * (App.vue) fires until the tour closes once. Flutter
   * `has_completed_welcome_tour` parity (LocalDb app setting → the
   * localStorage preference store, like every other Tauri preference). */
  hasCompletedWelcomeTour: boolean;
};

const defaults: PrefsState = {
  checkUpdatesOnStartup: true,
  updateChannel: "stable",
  confirmDestructive: true,
  editorFontSize: 13,
  pgTimeoutSec: 30,
  mysqlTimeoutSec: 30,
  sqliteTimeoutSec: 30,
  historyMax: 200,
  maxResultRows: 5000,
  mcpEnabled: false,
  mcpSharedIds: [],
  uiScale: 100,
  animateThemeChanges: true,
  hasCompletedWelcomeTour: false,
};

const SCALE_PRESETS = [75, 85, 90, 100, 110, 125, 150, 175, 200] as const;

function snapToPreset(n: number): number {
  return SCALE_PRESETS.reduce((best, p) =>
    Math.abs(p - n) < Math.abs(best - n) ? p : best,
  );
}

/** Accept preset or integer 75–200 (Shift fine); otherwise snap to nearest preset. */
function normalizeUiScale(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return defaults.uiScale;
  if (Number.isInteger(n) && n >= 75 && n <= 200) return n;
  return snapToPreset(n);
}

function load(): PrefsState {
  // Read outside the try so a parse failure can log the raw value (#2131).
  const raw = localStorage.getItem(STORAGE_KEY);
  try {
    if (!raw) return { ...defaults };
    const parsed = JSON.parse(raw) as Partial<PrefsState>;
    const merged = { ...defaults, ...parsed };
    merged.uiScale = normalizeUiScale(merged.uiScale);
    if (!Array.isArray(merged.mcpSharedIds)) merged.mcpSharedIds = [];
    return merged;
  } catch (err) {
    // Corrupted or stale storage used to erase every setting silently; the
    // status bar names the reset and the console keeps the raw value.
    console.warn("querya.preferences: reset to defaults", err, raw);
    useShellStatusStore().setError(
      "Preferences could not be read — reset to defaults",
    );
    return { ...defaults };
  }
}

function applyUiScale(percent: number) {
  document.documentElement.style.setProperty(
    "--q-ui-scale",
    String(percent / 100),
  );
}

/** Flutter PreferencesDialog shape — localStorage until app settings land. */
export const usePreferencesStore = defineStore("preferences", () => {
  const state = reactive<PrefsState>(load());

  // #2293 S12: collapse write bursts — several preference flips in one
  // tick used to stringify the whole state each time. The CSS var applies
  // immediately; the storage write waits for the pause.
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  watch(
    state,
    () => {
      applyUiScale(state.uiScale);
      if (persistTimer !== null) clearTimeout(persistTimer);
      persistTimer = setTimeout(() => {
        persistTimer = null;
        // CI-flake guard: the timer can outlive the test environment
        // (teardown deletes the localStorage global), and a bare reference
        // then throws a ReferenceError vitest counts as unhandled. The
        // guard only ever fires when the environment is already gone —
        // in the browser localStorage is always defined here.
        if (typeof localStorage === "undefined") return;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      }, 150);
    },
    { deep: true, immediate: true },
  );

  /* #2293 review: the debounced write dies with the tab — flush on
     pagehide so a flip inside the 150 ms window is not lost. */
  const flushOnPageHide = () => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    }
  };
  window.addEventListener("pagehide", flushOnPageHide);

  // Cancel the pending write with the store's scope (pinia.dispose / HMR
  // stop it). This does NOT cover tests that never dispose their pinia —
  // there the leaked timer hits the guard above instead. #2686 m7: the
  // pagehide listener leaves with the scope too — setActivePinia per test
  // used to stack one window listener each.
  onScopeDispose(() => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    window.removeEventListener("pagehide", flushOnPageHide);
  });

  function resetAppearance() {
    state.uiScale = defaults.uiScale;
    state.animateThemeChanges = defaults.animateThemeChanges;
  }

  function reset() {
    Object.assign(state, defaults);
  }

  return { state, reset, resetAppearance };
});
