<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import { formatCount } from "../lib/format";
import { str } from "../lib/strings";
import {
  applyTheme,
  themeFadeDuration,
  withThemeFade,
  readStoredTheme,
  type QueryaThemeMode,
} from "../theme/queryaTheme";
import { useQueryaMotion } from "../motion";
import type { QueryaMotionLevel } from "../motion/types";
import {
  mcpClearActivity,
  mcpClientSnippet,
  mcpListActivity,
  mcpRegenerate,
  mcpSetSharedIds,
  mcpShimExecutable,
  mcpStart,
  mcpStatus,
  mcpStop,
  type McpActivityEntry,
  type McpClientKind,
  type McpStatus,
} from "../api/mcp";
import { formatConnectionError } from "../api/connection";
import { currentVersion } from "../api/appInfo";
import { extExtensionsDir } from "../api/extensions";
import {
  themesCopy,
  themesDir,
  themesInstallUrl,
  type ThemeEntry,
  type ThemesInstallProgress,
} from "../api/themes";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { open as pickThemeFile } from "@tauri-apps/plugin-dialog";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import { useConnectionsStore } from "../stores/connections";
import { usePreferencesStore } from "../stores/preferences";
import { useThemeStore } from "../stores/theme";
import { effectiveDark } from "../theme/editorHighlightStyle";
import {
  allShortcuts,
  shortcutCategories,
  type ShortcutItem,
} from "../preferences/shortcutsCatalog";
import ExtensionsSection from "./ExtensionsSection.vue";
import InterfaceScaleSlider from "./InterfaceScaleSlider.vue";
import QueryaButton from "./QueryaButton.vue";
import QueryaSwitch from "./QueryaSwitch.vue";
import { QueryaIcon, type QueryaIconName } from "./icons";

const props = defineProps<{
  open: boolean;
  /** #2374: opens the generic extension-panel dialog for an id —
   * PreferencesDialog owns no panel of its own, it delegates. */
  openExtensionPanel?: (id: string) => void;
  /** #2099: the rail section a palette command opens the dialog on
   * (e.g. "extensions"); an unknown id falls back to General. */
  initialCategory?: string;
  /** #2390: a dialog mounts OVER this one (the Theme Studio) — the window
   * Escape belongs to the topmost dialog, so the obscured Preferences
   * stops consuming keys entirely. */
  obscured?: boolean;
}>();

const overlayRef = ref<HTMLElement | null>(null);
// The Studio overlays this dialog (#2390 review): `obscured` SUSPENDS Tab
// ownership — not the trap itself — so `previous` and the focus-restore
// bookkeeping survive until the dialog really closes.
useFocusTrap(
  () => props.open,
  overlayRef,
  () => props.obscured === true,
  () => emit("close"),
);
const emit = defineEmits<{
  close: [];
  /** #2390: the Theme Studio dialog is mounted by App (dialog-over-dialog
   * z-index), like the extension panel delegation (#2374). */
  "open-theme-studio": [];
}>();

/// #2377: the extensions-folder button — the install directory is the
/// SAME resolution the registry scan uses; a fresh install creates it on
/// first reveal. The failure reason (no HOME and no USERPROFILE) shows
/// next to the button instead of dying silently.
const extFolderError = ref<string | null>(null);
async function openExtensionsFolder() {
  extFolderError.value = null;
  try {
    const dir = await extExtensionsDir();
    await revealItemInDir(dir);
  } catch (err) {
    extFolderError.value =
      err instanceof Error ? err.message : String(err);
  }
}

/// #2893/#2895: the About card's version — the SAME shared appInfo
/// cache as AboutDialog (one fetch per boot), zero literals; a failed
/// app_info reads the module's UNKNOWN_VERSION fallback (#2136).
const appVersion = ref("…");
async function loadAppVersion() {
  appVersion.value = await currentVersion();
}

/// #2893: "Open app data folder" — portable_info's dataDir (#2106) opened
/// like the logs folder (openPath parity). The failure reason shows next
/// to the button (the extensions-folder voice).
const dataFolderError = ref<string | null>(null);
async function openAppDataFolder() {
  dataFolderError.value = null;
  try {
    const info = await invoke<{ portable: boolean; dataDir: string }>(
      "portable_info",
    );
    await openPath(info.dataDir);
  } catch (err) {
    dataFolderError.value = err instanceof Error ? err.message : String(err);
  }
}

// ── Theme actions (#2387) + picker/store (#2439) ──────────────────────
/// The Rust themes surface behind these buttons: the scan gate runs in
/// Rust (every drop WITH its reason — the skips render next to the
/// count, the extensions-section culture), the URL install carries the
/// checksum field because the service contract REQUIRES one (argument
/// or ?sha256= on the URL), and the progress rides the
/// "themes-install-progress" event (the ext-install-progress shape).
/// The scan + the applied selection live in the theme store (#2439) —
/// the dialog renders them and the apply rides the cross-fade gate.
const themeStore = useThemeStore();
const themeScan = computed(() => themeStore.scan);
const themeError = ref<string | null>(null);
const themeMsg = ref<{ ok: boolean; text: string } | null>(null);
const themeBusy = ref(false);
const urlInstallOpen = ref(false);
const themeUrl = ref("");
const themeChecksum = ref("");
const themeProgress = ref<ThemesInstallProgress | null>(null);
let themesUnlisten: UnlistenFn | null = null;

async function loadThemes() {
  await themeStore.refreshScan();
}

/// "Refresh themes" — the documented watcher fallback (#2387 decided
/// the button over the notify-crate watcher; themes/mod.rs carries the
/// decision). Re-runs the scan; the status line and the skips update.
async function refreshThemes() {
  if (themeBusy.value) return;
  themeBusy.value = true;
  themeMsg.value = null;
  await loadThemes();
  themeBusy.value = false;
}

/// #2439: applying a scanned theme — the store loads it
/// (loadThemeFromPath + themesRead), applies the workbench CSS vars +
/// mode + repaint signal and the editor bridge tokens, and persists the
/// selection; the fade gate is the dialog's (motion level + the animate
/// preference), passed in as the duration. A load failure renders in the
/// picker's selectionError voice.
async function applyThemeEntry(entry: ThemeEntry) {
  if (themeBusy.value) return;
  themeBusy.value = true;
  themeMsg.value = null;
  try {
    await themeStore.selectTheme(
      entry,
      themeFadeDuration(motion.level.value, prefs.state.animateThemeChanges),
    );
  } catch (err) {
    // The load failures already render as selectionError; this is the
    // DOM/storage voice for anything else that still throws (#2439 review).
    themeMsg.value = {
      ok: false,
      text: err instanceof Error ? err.message : String(err),
    };
  } finally {
    themeBusy.value = false;
  }
}

/// "Import theme…" — the file picker into the themes dir (the copy
/// rules — slug naming, hash dedupe, id suffixes — are the Rust
/// import's contract).
async function importTheme() {
  if (themeBusy.value) return;
  const selected = await pickThemeFile({
    title: "Import theme",
    filters: [{ name: "Theme", extensions: ["json", "jsonc"] }],
    multiple: false,
    directory: false,
  });
  if (!selected) return;
  themeBusy.value = true;
  themeMsg.value = null;
  try {
    const entry = await themesCopy(selected);
    themeMsg.value = { ok: true, text: `Imported ${entry.name}.` };
    await loadThemes();
  } catch (err) {
    themeMsg.value = {
      ok: false,
      text: err instanceof Error ? err.message : String(err),
    };
  } finally {
    themeBusy.value = false;
  }
}

function toggleUrlInstallForm() {
  urlInstallOpen.value = !urlInstallOpen.value;
  if (urlInstallOpen.value) {
    themeMsg.value = null;
    themeError.value = null;
  }
}

/// "Install from URL…" — HTTPS + required SHA-256, fail-closed verify,
/// then the same import as the picker; progress + error states ride the
/// dialog (the done-when's UI half).
async function runUrlInstall() {
  if (themeBusy.value) return;
  themeBusy.value = true;
  themeMsg.value = null;
  themeError.value = null;
  themeProgress.value = null;
  try {
    const checksum = themeChecksum.value.trim();
    const entry = await themesInstallUrl(
      themeUrl.value,
      checksum.length > 0 ? checksum : undefined,
    );
    themeMsg.value = { ok: true, text: `Installed ${entry.name} from URL.` };
    urlInstallOpen.value = false;
    themeUrl.value = "";
    themeChecksum.value = "";
    await loadThemes();
  } catch (err) {
    themeMsg.value = {
      ok: false,
      text: err instanceof Error ? err.message : String(err),
    };
  } finally {
    themeBusy.value = false;
    themeProgress.value = null;
  }
}

/// #2387 done-when: the open-themes-folder button — the themes
/// directory is the SAME resolution the scan uses; a fresh install
/// creates it on first reveal (the #2377 extensions-folder shape).
async function openThemesFolder() {
  themeError.value = null;
  try {
    const dir = await themesDir();
    await revealItemInDir(dir);
  } catch (err) {
    themeError.value = err instanceof Error ? err.message : String(err);
  }
}

type CategoryId =
  | "general"
  | "appearance"
  | "sql"
  | "dataGrid"
  | "extensions"
  | "mcp"
  | "shortcuts"
  | "about";

type Category = {
  id: CategoryId;
  label: string;
  description: string;
  /** Flutter prefs rail — Material Symbols via QueryaIcon. */
  icon: QueryaIconName;
  keywords: string;
};

type TimeoutKey = "pgTimeoutSec" | "mysqlTimeoutSec" | "sqliteTimeoutSec";

const categories: Category[] = [
  {
    id: "general",
    label: "General",
    description: "Startup, updates, release channel",
    icon: "settings",
    keywords: "updates startup automatic release channel stable beta",
  },
  {
    id: "appearance",
    label: "Appearance",
    description: "Themes, dark mode, scaling, animations",
    icon: "sparkles",
    keywords: "theme dark light system scaling motion animation interface color",
  },
  {
    id: "sql",
    label: "SQL & Editor",
    description: "Editor font, statement timeouts, query history",
    icon: "code",
    keywords:
      "font size postgresql mysql sqlite statement timeout history destructive drop truncate delete",
  },
  {
    id: "dataGrid",
    label: "Data Grid",
    description: "Result rows limit, column sizing, safety",
    icon: "grid",
    keywords: "max rows results grid column size formatting safety limits",
  },
  {
    id: "extensions",
    label: "Extensions",
    description: "Sideloading .qext/.zip packages, extension folder",
    icon: "puzzle",
    keywords: "extensions qext zip package install sideload folder directory",
  },
  {
    id: "mcp",
    label: "MCP Server",
    description: "Let AI clients read shared connections",
    icon: "network",
    keywords: "mcp ai model claude cursor vscode copilot llm server share token",
  },
  {
    id: "shortcuts",
    label: "Shortcuts",
    description: "Keyboard shortcuts reference and keymap",
    icon: "keyboard",
    keywords: "shortcut keyboard keymap hotkey",
  },
  {
    id: "about",
    label: "About & Storage",
    description: "App version, local SQLite storage, paths",
    icon: "info",
    keywords: "about version storage directory cache logs sqlite",
  },
];

const TIMEOUT_OPTS = [
  { value: "", label: "No limit" },
  { value: "10", label: "10 s" },
  { value: "30", label: "30 s" },
  { value: "60", label: "60 s" },
  { value: "120", label: "2 min" },
  { value: "300", label: "5 min" },
  { value: "600", label: "10 min" },
];

const HISTORY_OPTS = [25, 50, 100, 200, 500];
const ROWS_OPTS = [1000, 2500, 5000, 10000, 25000, 50000, 100000];

const category = ref<CategoryId>("general");
const search = ref("");
const searchEl = ref<HTMLInputElement | null>(null);
const shortcutChip = ref<(typeof shortcutCategories)[number]>("All");
const themeMode = ref<QueryaThemeMode>(readStoredTheme());
const prefs = usePreferencesStore();
const connections = useConnectionsStore();
const motion = useQueryaMotion();
const mcpLive = ref<McpStatus | null>(null);
const mcpBusy = ref(false);
const mcpMsg = ref<string | null>(null);
const mcpShimPath = ref("querya-mcp");
const mcpActivity = ref<McpActivityEntry[]>([]);

const mcpShareable = computed(() =>
  connections.items.filter((c) => !c.mock),
);

function mcpShared(id: string): boolean {
  return prefs.state.mcpSharedIds.includes(id);
}

function setMcpShared(id: string, on: boolean) {
  const set = new Set(prefs.state.mcpSharedIds);
  if (on) set.add(id);
  else set.delete(id);
  prefs.state.mcpSharedIds = [...set];
  // #2039: persist under the headless MCP's app_settings key — the
  // headless process reads the list on its own startup.
  mcpSetSharedIds(prefs.state.mcpSharedIds).catch((err: unknown) => {
    mcpMsg.value = formatConnectionError(err);
  });
}

const mcpStoppedLabel =
  "Stopped — enable to expose Querya tools to MCP clients";

const mcpLiveLabel = computed(() => {
  const st = mcpLive.value;
  if (!st) return mcpStoppedLabel;
  if (st.kind === "running") {
    const sessions = st.sessionCount === 1 ? "" : "s";
    const base = `Running · port ${st.port} · ${st.sessionCount} session${sessions}`;
    // #2776: a dead accept loop must not read as healthy (sshTunnel parity).
    return st.dead
      ? `${base} · listener dead${st.error ? ` (${st.error})` : ""}`
      : base;
  }
  return mcpStoppedLabel;
});

async function refreshMcp() {
  try {
    mcpLive.value = await mcpStatus();
    const shim = await mcpShimExecutable();
    mcpShimPath.value = shim.path;
    // #2132: the bare name only resolves through the client's PATH — say
    // so, so the copied config stays honest.
    if (shim.fellBackToBareName) {
      mcpMsg.value =
        "Shim path unavailable, using bare name — the client must find it via PATH.";
    }
  } catch (err) {
    mcpMsg.value = formatConnectionError(err);
  }
}

async function applyMcpEnabled(want: boolean) {
  // C7: syncingMcpToggle guarded nothing — the checkbox is :checked (no
  // v-model feedback) and mcpBusy already covers the whole call.
  if (mcpBusy.value) return;
  mcpBusy.value = true;
  mcpMsg.value = null;
  try {
    mcpLive.value = want ? await mcpStart() : await mcpStop();
    prefs.state.mcpEnabled = mcpLive.value.kind === "running";
  } catch (err) {
    mcpMsg.value = formatConnectionError(err);
    prefs.state.mcpEnabled = false;
    await refreshMcp();
  } finally {
    mcpBusy.value = false;
  }
}

async function onMcpToggle(checked: boolean) {
  await applyMcpEnabled(checked);
}

async function copyMcpConfig(kind: McpClientKind) {
  const text = mcpClientSnippet(kind, mcpShimPath.value);
  try {
    await navigator.clipboard.writeText(text);
    // Flutter: the generic kind is labelled "stdio config", not "generic".
    mcpMsg.value =
      kind === "generic"
        ? "Copied generic stdio config. Paste it into your client's MCP settings."
        : `Copied ${kind} MCP config`;
  } catch (err) {
    mcpMsg.value = formatConnectionError(err);
  }
}

// #2098 — the recent-calls log and the access token.

/** Loads the log; a failure keeps the previous list — the log is
 * best-effort, like the Flutter `loadActivity` (which logIgnored). */
async function loadMcpActivity() {
  try {
    mcpActivity.value = await mcpListActivity();
  } catch {
    /* keep the previous list */
  }
}

async function clearMcpActivity() {
  await mcpClearActivity();
  await loadMcpActivity();
}

async function copyMcpToken() {
  const token = mcpLive.value?.kind === "running" ? mcpLive.value.token : "";
  if (!token) return;
  try {
    await navigator.clipboard.writeText(token);
    mcpMsg.value = "Copied MCP access token";
  } catch (err) {
    mcpMsg.value = formatConnectionError(err);
  }
}

async function regenerateMcpToken() {
  if (mcpBusy.value) return;
  mcpBusy.value = true;
  mcpMsg.value = null;
  try {
    mcpLive.value = await mcpRegenerate();
    mcpMsg.value = "New MCP access token — clients reconnect on next start.";
  } catch (err) {
    mcpMsg.value = formatConnectionError(err);
  } finally {
    mcpBusy.value = false;
  }
}

/** Flutter `_ActivityRow` parity: block when refused, error when failed. */
function activityGlyph(entry: McpActivityEntry): string {
  if (entry.refusalRule) return "⊘";
  if (entry.error) return "✕";
  return "✓";
}

function activityState(entry: McpActivityEntry): string {
  if (entry.refusalRule) return "warn";
  if (entry.error) return "bad";
  return "ok";
}

function activityResult(entry: McpActivityEntry): string {
  if (entry.error) return entry.error;
  const rows =
    entry.rowCount !== null ? `${formatCount(entry.rowCount, str.row)} · ` : "";
  return `${rows}${entry.durationMs} ms`;
}

/** Local HH:MM:SS — the Flutter row's time format. */
function activityTime(recordedAt: string): string {
  const at = new Date(recordedAt);
  if (Number.isNaN(at.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

watch(
  () => [props.open, category.value] as const,
  async ([open, cat]) => {
    if (!open || cat !== "mcp") return;
    await refreshMcp();
    await loadMcpActivity();
    if (prefs.state.mcpEnabled && mcpLive.value?.kind !== "running") {
      await applyMcpEnabled(true);
    }
  },
);

const searchQuery = computed(() => search.value.trim().toLowerCase());
const hasSearch = computed(() => searchQuery.value.length > 0);

function shortcutMatches(s: ShortcutItem, q: string): boolean {
  return [s.action, s.description ?? "", s.category, s.keys.join(" ")]
    .join(" ")
    .toLowerCase()
    .includes(q);
}

function matchCountFor(cat: Category, q: string): number {
  if (!q) return 0;
  let n = 0;
  if (cat.label.toLowerCase().includes(q)) n++;
  if (cat.description.toLowerCase().includes(q)) n++;
  // Flutter: keyword bag via String.contains on the whole bag.
  if (cat.keywords.includes(q)) n++;
  if (cat.id === "shortcuts") {
    n += allShortcuts.filter((s) => shortcutMatches(s, q)).length;
  }
  return n;
}

const matchCounts = computed(() => {
  const q = searchQuery.value;
  const counts = {} as Record<CategoryId, number>;
  for (const cat of categories) {
    counts[cat.id] = matchCountFor(cat, q);
  }
  return counts;
});

const shortcutChipCounts = computed(() => {
  const counts: Record<string, number> = { All: allShortcuts.length };
  for (const s of allShortcuts) {
    counts[s.category] = (counts[s.category] ?? 0) + 1;
  }
  return counts;
});

const filteredShortcuts = computed(() => {
  const q = searchQuery.value;
  const chip = shortcutChip.value;
  return allShortcuts.filter((s) => {
    if (chip !== "All" && s.category !== chip) return false;
    return !q || shortcutMatches(s, q);
  });
});

const shortcutGroups = computed(() => {
  const map = new Map<string, ShortcutItem[]>();
  for (const s of filteredShortcuts.value) {
    const list = map.get(s.category) ?? [];
    list.push(s);
    map.set(s.category, list);
  }
  return [...map.entries()];
});

function timeoutModel(key: TimeoutKey) {
  return computed({
    get: () => {
      const v = prefs.state[key];
      return v == null ? "" : String(v);
    },
    set: (v: string) => {
      prefs.state[key] = v === "" ? null : Number(v);
    },
  });
}

const pgTimeout = timeoutModel("pgTimeoutSec");
const mysqlTimeout = timeoutModel("mysqlTimeoutSec");
const sqliteTimeout = timeoutModel("sqliteTimeoutSec");

function onThemeChange(e: Event) {
  const mode = (e.target as HTMLSelectElement).value as QueryaThemeMode;
  themeMode.value = mode;
  const durMs = themeFadeDuration(
    motion.level.value,
    prefs.state.animateThemeChanges,
  );
  withThemeFade(durMs, () => {
    applyTheme(mode);
    // Flutter setThemeMode parity (#2439): an imported theme whose
    // brightness no longer matches the mode falls back to the preset
    // pair — `effectiveDark` reads the attr applyTheme just wrote (the
    // #2388 rule; "system" resolves through matchMedia).
    const applied = themeStore.appliedTheme;
    if (applied != null && (applied.brightness === "dark") !== effectiveDark()) {
      themeStore.clearSelection(durMs);
    }
  });
}

/// "Reset appearance" — Flutter `resetToDefaults` parity (#2439): the
/// appearance preferences AND the theme selection reset (back to the
/// preset pair, dark mode), while the scan survives.
function onResetAppearance() {
  prefs.resetAppearance();
  const durMs = themeFadeDuration(
    motion.level.value,
    prefs.state.animateThemeChanges,
  );
  themeMode.value = "dark";
  // The colors fade too, not just the theme attribute (#2468): clearSelection
  // takes the same duration as the applyTheme fade below.
  themeStore.clearSelection(durMs);
  withThemeFade(durMs, () => applyTheme("dark"));
}

function onMotionChange(e: Event) {
  motion.setLevel((e.target as HTMLSelectElement).value as QueryaMotionLevel);
}

function onSearchInput() {
  if (!hasSearch.value) return;
  if (matchCounts.value[category.value] > 0) return;
  const first = categories.find((c) => matchCounts.value[c.id] > 0);
  if (first) category.value = first.id;
}

function clearSearch() {
  search.value = "";
  searchEl.value?.focus();
}

function onKey(e: KeyboardEvent) {
  if (!props.open || props.obscured) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    searchEl.value?.focus();
  }
}

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    const wanted = props.initialCategory;
    category.value =
      wanted !== undefined && categories.some((c) => c.id === wanted)
        ? (wanted as CategoryId)
        : "general";
    search.value = "";
    shortcutChip.value = "All";
    themeMode.value = readStoredTheme();
    // C3: stale MCP copy / live label must not survive a close-reopen —
    // and neither does the extensions-folder failure (#2377 review: the
    // dialog instance persists across close/reopen, only the overlay is
    // v-if, so every session-scoped ref resets here).
    mcpMsg.value = null;
    mcpLive.value = null;
    mcpBusy.value = false;
    mcpActivity.value = [];
    extFolderError.value = null;
    // #2893: the version + data-folder failure reset with the dialog too
    // (same C3 convention); the version re-reads the shared appInfo cache
    // on every open (#2895 — one IPC per boot, not per dialog).
    appVersion.value = "…";
    dataFolderError.value = null;
    loadAppVersion();
    // C3: the theme-action session state resets with the dialog too —
    // a stale msg, error or in-flight form must not survive a
    // close/reopen (#2387). The scan lives in the theme store (#2439)
    // and re-runs on every open (loadThemes below).
    themeError.value = null;
    themeMsg.value = null;
    themeBusy.value = false;
    urlInstallOpen.value = false;
    themeUrl.value = "";
    themeChecksum.value = "";
    themeProgress.value = null;
    loadThemes();
  },
  // immediate: the dialog can mount already-open (tests, palette deep
  // links) — the version must not stay "…" until the next toggle.
  { immediate: true },
);

// The listen() promise resolves ASYNC — an unmount before it resolves
// would leak the listener (onUnmounted already ran, themesUnlisten is
// still null), so a late resolution tears itself down.
let themesUnmounted = false;
let mcpUnmounted = false;
let mcpUnlisten: UnlistenFn | null = null;
let mcpActivityTimer: ReturnType<typeof setTimeout> | null = null;
onMounted(async () => {
  window.addEventListener("keydown", onKey, true);
  const unlisten = await listen<ThemesInstallProgress>(
    "themes-install-progress",
    (event) => {
      // Progress only paints while an operation is in flight — a stray
      // event after the fact must not resurrect a dead bar (the
      // extensions-section rule).
      if (themeBusy.value) themeProgress.value = event.payload;
    },
  );
  if (themesUnmounted) unlisten();
  else themesUnlisten = unlisten;
  // #2098: the server emits after every recorded call — reload the log
  // like the Flutter `calls` listener does, debounced 200ms.
  const unlistenMcp = await listen("mcp-activity", () => {
    if (category.value !== "mcp") return;
    if (mcpActivityTimer !== null) clearTimeout(mcpActivityTimer);
    mcpActivityTimer = setTimeout(() => void loadMcpActivity(), 200);
  });
  if (mcpUnmounted) unlistenMcp();
  else mcpUnlisten = unlistenMcp;
});
onUnmounted(() => {
  window.removeEventListener("keydown", onKey, true);
  themesUnmounted = true;
  themesUnlisten?.();
  themesUnlisten = null;
  mcpUnmounted = true;
  mcpUnlisten?.();
  mcpUnlisten = null;
  if (mcpActivityTimer !== null) clearTimeout(mcpActivityTimer);
});
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="preferences-dialog"
    @click.self="emit('close')"
  >
    <div class="dialog q-dialog-card" role="dialog" aria-modal="true" aria-label="Preferences">
      <!-- Header: title + search + close (Flutter) -->
      <header class="header">
        <QueryaIcon class="hdr-icon" name="settings" :size="18" />
        <h1 class="hdr-title">Preferences</h1>
        <div class="search-wrap" :class="{ active: hasSearch }">
          <QueryaIcon class="search-ico" name="search" :size="14" />
          <input
            ref="searchEl"
            v-model="search"
            class="search"
            type="search"
            placeholder="Filter preferences… (Ctrl+F)"
            aria-label="Filter preferences"
            @input="onSearchInput"
          />
          <button
            v-if="hasSearch"
            type="button"
            class="search-clear"
            aria-label="Clear filter"
            @click="clearSearch"
          >
            ✕
          </button>
        </div>
        <button
          type="button"
          class="hdr-close"
          aria-label="Close"
          @click="emit('close')"
        >
          ✕
        </button>
      </header>

      <div class="body">
        <!-- Rail: icon + label only. The rail rides the CARD material
             (#2660 — the old `.q-glass-bar` tint stacked on the vibrancy
             card and read as a flat detached column on light); the hairline
             divider carries the separation, the pills carry the state. -->
        <aside class="rail">
          <button
            v-for="c in categories"
            :key="c.id"
            type="button"
            class="rail-tile"
            :class="{ on: category === c.id }"
            :aria-current="category === c.id ? 'true' : undefined"
            @click="category = c.id"
          >
            <QueryaIcon class="rail-ico" :name="c.icon" :size="16" />
            <span class="rail-label">{{ c.label }}</span>
            <span
              v-if="hasSearch && matchCounts[c.id] > 0"
              class="badge"
              :class="{ on: category === c.id }"
            >
              {{ matchCounts[c.id] }}
            </span>
          </button>
        </aside>

        <!-- Detail: content owns section title (no pane header) -->
        <section class="pane">
          <!-- General -->
          <div v-if="category === 'general'" class="section">
            <h2 class="sec-title">General Settings</h2>
            <p class="hint">
              Application startup behavior and update release channels.
            </p>
            <label class="switch-row">
              <div class="switch-copy">
                <span class="t">Check for updates automatically on startup</span>
                <span class="s"
                  >Silently checks GitHub Releases when Querya starts to notify
                  you of new features.</span
                >
              </div>
              <QueryaSwitch v-model="prefs.state.checkUpdatesOnStartup" />
            </label>
            <div class="field-row">
              <label class="field-label" for="pref-update-channel">Release channel</label>
              <div class="field-control">
                <select id="pref-update-channel" v-model="prefs.state.updateChannel" class="q-select">
                  <option value="stable">Stable (Recommended)</option>
                  <option value="dev">Beta / Early Access</option>
                </select>
                <p class="field-hint">
                  Stable receives thoroughly tested monthly updates. Beta
                  receives early releases with experimental features.
                </p>
              </div>
            </div>
          </div>

          <!-- Appearance -->
          <div v-else-if="category === 'appearance'" class="section">
            <h2 class="sec-title">Appearance</h2>
            <div class="field-row">
              <label class="field-label" for="pref-theme-mode">Theme mode</label>
              <div class="field-control">
                <select id="pref-theme-mode" class="q-select" :value="themeMode" @change="onThemeChange">
                  <option value="system">System (match OS)</option>
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                </select>
              </div>
            </div>
            <!-- #2439: the theme picker — every scanned entry is a row
                 (a theme never disappears mysteriously; the scan skips
                 render with their reasons in Theme Actions below). Selecting
                 applies via the theme store (loadThemeFromPath) and persists
                 across sessions; the apply rides the cross-fade gate. -->
            <div class="field-row">
              <span class="field-label">Themes</span>
              <div class="field-control">
                <ul
                  v-if="themeScan && themeScan.themes.length > 0"
                  class="theme-list"
                  data-testid="prefs-theme-list"
                >
                  <li v-for="t in themeScan.themes" :key="t.path">
                    <button
                      type="button"
                      class="theme-row"
                      :class="{ on: themeStore.selectedId === t.id }"
                      :aria-pressed="themeStore.selectedId === t.id"
                      :disabled="themeBusy"
                      :data-testid="'prefs-theme-row-' + t.id"
                      @click="applyThemeEntry(t)"
                    >
                      <span class="theme-row-name">{{ t.name }}</span>
                      <span class="theme-row-badge">{{
                        t.format === "queryaCustom" ? "Querya" : "VS Code"
                      }}</span>
                      <span class="theme-row-badge">{{
                        t.isDark ? "Dark" : "Light"
                      }}</span>
                    </button>
                  </li>
                </ul>
                <p
                  v-else-if="themeScan"
                  class="field-hint"
                  data-testid="prefs-theme-empty"
                >
                  No themes in the themes folder yet — Import theme… or
                  Install from URL… below.
                </p>
                <p
                  v-if="themeStore.scanError"
                  class="err"
                  role="alert"
                  data-testid="prefs-theme-scan-error"
                >
                  {{ themeStore.scanError }}
                </p>
                <p
                  v-if="themeStore.selectionError"
                  class="err"
                  role="alert"
                  data-testid="prefs-theme-selection-error"
                >
                  {{ themeStore.selectionError }}
                </p>
              </div>
            </div>
            <div class="field-row field-row-scale">
              <span class="field-label">Interface scale</span>
              <div class="field-control">
                <InterfaceScaleSlider v-model="prefs.state.uiScale" />
              </div>
            </div>
            <label class="switch-row">
              <div class="switch-copy">
                <span class="t">Animate theme changes</span>
                <span class="s"
                  >Smooth transitions when switching dark/light. Requires Motion
                  Full or Reduced.</span
                >
              </div>
              <QueryaSwitch v-model="prefs.state.animateThemeChanges" />
            </label>
            <div class="field-row">
              <label class="field-label" for="pref-motion">Motion</label>
              <div class="field-control">
                <select id="pref-motion" class="q-select" :value="motion.level.value" @change="onMotionChange">
                  <option value="full">Full</option>
                  <option value="reduced">Reduced</option>
                  <option value="off">Off</option>
                </select>
                <p class="field-hint">
                  Full enables all animations. Reduced cuts durations in half. Off
                  disables all transitions.
                </p>
              </div>
            </div>
            <div class="card">
              <p class="card-title">Theme Studio</p>
              <p class="card-body">
                Fine-tune workbench and syntax highlight colors with live preview.
              </p>
              <QueryaButton
                variant="secondary"
                size="sm"
                data-testid="prefs-open-theme-studio"
                @click="emit('open-theme-studio')"
              >
                Edit theme colors…
              </QueryaButton>
            </div>
            <div class="card">
              <p class="card-title">Theme Actions</p>
              <div class="btn-row">
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  data-testid="prefs-import-theme"
                  :disabled="themeBusy"
                  @click="importTheme"
                >
                  Import theme…
                </QueryaButton>
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  data-testid="prefs-install-theme-url"
                  :disabled="themeBusy"
                  @click="toggleUrlInstallForm"
                >
                  Install from URL…
                </QueryaButton>
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  data-testid="prefs-refresh-themes"
                  :disabled="themeBusy"
                  @click="refreshThemes"
                >
                  Refresh themes
                </QueryaButton>
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  data-testid="prefs-open-themes-folder"
                  @click="openThemesFolder"
                >
                  Open themes folder
                </QueryaButton>
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  data-testid="prefs-reset-appearance"
                  @click="onResetAppearance"
                >
                  Reset appearance
                </QueryaButton>
              </div>

              <!-- #2387: the URL-install form — the checksum field lives
                   here because the service contract REQUIRES one (the
                   ?sha256= URL query is the alternative). -->
              <div
                v-if="urlInstallOpen"
                class="url-install"
                data-testid="prefs-url-install-form"
              >
                <label class="url-install-label" for="pref-theme-url">
                  Theme URL (HTTPS)
                </label>
                <input
                  id="pref-theme-url"
                  v-model="themeUrl"
                  type="url"
                  placeholder="https://example.com/theme.json"
                />
                <label class="url-install-label" for="pref-theme-sha256">
                  SHA-256 checksum
                </label>
                <input
                  id="pref-theme-sha256"
                  v-model="themeChecksum"
                  type="text"
                  placeholder="hex digest — or ?sha256= on the URL"
                />
                <div class="btn-row">
                  <QueryaButton
                    variant="primary"
                    size="sm"
                    data-testid="prefs-url-install-run"
                    :disabled="themeBusy || !themeUrl.trim()"
                    @click="runUrlInstall"
                  >
                    Install
                  </QueryaButton>
                  <QueryaButton
                    variant="secondary"
                    size="sm"
                    @click="urlInstallOpen = false"
                  >
                    Cancel
                  </QueryaButton>
                </div>
                <p
                  v-if="themeProgress"
                  class="field-hint"
                  data-testid="prefs-theme-progress"
                  role="status"
                >
                  {{ themeProgress.phase }}
                  {{ Math.round(themeProgress.percent * 100) }}%
                </p>
              </div>

              <!-- #2387 M5: the scan result — the count, and every skip
                   WITH its reason where the drops are visible (the
                   extensions-section culture). -->
              <p
                v-if="themeScan"
                class="field-hint"
                data-testid="prefs-theme-scan"
              >
                {{ themeScan.themes.length }}
                theme{{ themeScan.themes.length === 1 ? "" : "s" }} in the
                themes folder<template v-if="themeScan.skipped.length">
                  · {{ themeScan.skipped.length }} skipped</template
                >.
              </p>
              <ul
                v-if="themeScan && themeScan.skipped.length"
                class="theme-skips"
                data-testid="prefs-theme-skips"
              >
                <li v-for="s in themeScan.skipped" :key="s.file">
                  {{ s.file }} — {{ s.reason }}
                </li>
              </ul>
              <p
                v-if="themeMsg"
                class="msg"
                :class="{ 'msg--bad': !themeMsg.ok }"
                role="status"
                data-testid="prefs-theme-msg"
              >
                {{ themeMsg.text }}
              </p>
              <p
                v-else-if="themeError"
                class="err"
                role="alert"
                data-testid="prefs-theme-error"
              >
                {{ themeError }}
              </p>
              <p class="field-hint">
                Theme packs use VS Code JSON. Remote install requires HTTPS
                and a SHA-256 checksum (the field or ?sha256= on the URL).
              </p>
            </div>
          </div>

          <!-- SQL -->
          <div v-else-if="category === 'sql'" class="section">
            <h2 class="sec-title">SQL &amp; Query Execution</h2>
            <p class="hint">
              Global statement timeouts, editor formatting, and query history.
            </p>
            <div class="field-row">
              <label class="field-label" for="pref-editor-font-size">Editor font size</label>
              <div class="field-control">
                <select id="pref-editor-font-size" v-model.number="prefs.state.editorFontSize" class="q-select">
                  <option :value="11">11 pt</option>
                  <option :value="12">12 pt</option>
                  <option :value="13">13 pt (Default)</option>
                  <option :value="14">14 pt</option>
                  <option :value="16">16 pt</option>
                  <option :value="18">18 pt</option>
                </select>
              </div>
            </div>
            <div class="field-row">
              <label class="field-label" for="pref-pg-timeout">PostgreSQL timeout</label>
              <div class="field-control">
                <select id="pref-pg-timeout" v-model="pgTimeout" class="q-select">
                  <option
                    v-for="o in TIMEOUT_OPTS"
                    :key="o.label"
                    :value="o.value"
                  >
                    {{ o.label }}
                  </option>
                </select>
                <p class="field-hint">
                  Statement timeout applied to queries on PostgreSQL connections.
                </p>
              </div>
            </div>
            <div class="field-row">
              <label class="field-label" for="pref-mysql-timeout">MySQL timeout</label>
              <div class="field-control">
                <select id="pref-mysql-timeout" v-model="mysqlTimeout" class="q-select">
                  <option
                    v-for="o in TIMEOUT_OPTS"
                    :key="o.label"
                    :value="o.value"
                  >
                    {{ o.label }}
                  </option>
                </select>
                <p class="field-hint">
                  Max execution time applied to queries on MySQL and MariaDB
                  servers.
                </p>
              </div>
            </div>
            <div class="field-row">
              <label class="field-label" for="pref-sqlite-timeout">SQLite timeout</label>
              <div class="field-control">
                <select id="pref-sqlite-timeout" v-model="sqliteTimeout" class="q-select">
                  <option
                    v-for="o in TIMEOUT_OPTS"
                    :key="o.label"
                    :value="o.value"
                  >
                    {{ o.label }}
                  </option>
                </select>
                <p class="field-hint">
                  Application-level statement timeout for queries on SQLite
                  connections.
                </p>
              </div>
            </div>
            <div class="field-row">
              <label class="field-label" for="pref-history-limit">Query history limit</label>
              <div class="field-control">
                <select id="pref-history-limit" v-model.number="prefs.state.historyMax" class="q-select">
                  <option v-for="n in HISTORY_OPTS" :key="n" :value="n">
                    {{ n }} entries
                  </option>
                </select>
                <p class="field-hint">
                  Per connection and database. Older entries are pruned first.
                </p>
              </div>
            </div>
            <label class="switch-row">
              <div class="switch-copy">
                <span class="t">Confirm destructive SQL queries</span>
                <span class="s"
                  >Displays confirmation modal before running DROP, TRUNCATE, or
                  unconditional DELETE queries.</span
                >
              </div>
              <QueryaSwitch v-model="prefs.state.confirmDestructive" />
            </label>
          </div>

          <!-- Data Grid -->
          <div v-else-if="category === 'dataGrid'" class="section">
            <h2 class="sec-title">Data Grid &amp; Results</h2>
            <p class="hint">How many rows a query result loads into the grid.</p>
            <div class="field-row">
              <label class="field-label" for="pref-max-rows">Max rows in results</label>
              <div class="field-control">
                <select id="pref-max-rows" v-model.number="prefs.state.maxResultRows" class="q-select">
                  <option v-for="n in ROWS_OPTS" :key="n" :value="n">
                    {{ n }} rows
                  </option>
                </select>
                <p class="field-hint">
                  Limits row count rendered in the virtualized grid to prevent
                  out-of-memory errors on large queries.
                </p>
              </div>
            </div>
          </div>

          <!-- Extensions (#2319): the marketplace/updates UI moved into
               its own component — stubs gone. -->
          <ExtensionsSection
            v-else-if="category === 'extensions'"
            :open-panel="props.openExtensionPanel"
          />

          <!-- MCP -->
          <div v-else-if="category === 'mcp'" class="section" data-testid="prefs-mcp">
            <h2 class="sec-title">MCP Server</h2>
            <p class="hint">
              Let AI clients (Claude, Cursor, VS Code, Gemini…) read shared
              connections. Credentials are never sent to the model.
            </p>
            <label class="switch-row">
              <div class="switch-copy">
                <span class="t">Enable MCP server</span>
                <span class="s">{{ mcpLiveLabel }}</span>
              </div>
              <QueryaSwitch
                :model-value="prefs.state.mcpEnabled"
                :disabled="mcpBusy"
                @update:model-value="onMcpToggle"
              />
            </label>
            <p v-if="mcpLive?.endpointPath" class="hint mono">
              Endpoint: {{ mcpLive.endpointPath }}
            </p>
            <div class="card">
              <p class="card-title">Shared connections</p>
              <p v-if="!mcpShareable.length" class="card-body">
                No connections yet. Connect a database, then choose which sessions
                MCP clients may read.
              </p>
              <ul v-else class="share-list">
                <li v-for="c in mcpShareable" :key="c.id">
                  <label class="share-row">
                    <QueryaSwitch
                      :model-value="mcpShared(c.id)"
                      @update:model-value="setMcpShared(c.id, $event)"
                    />
                    <span class="share-name">{{ c.name }}</span>
                    <span class="share-meta">{{ c.driver }}</span>
                  </label>
                </li>
              </ul>
            </div>
            <div class="card">
              <p class="card-title">Connect a client</p>
              <p class="card-body">
                Copy a stdio config that starts
                <code>{{ mcpShimPath }}</code>, which talks to this running app.
              </p>
              <div class="btn-row">
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  @click="copyMcpConfig('claude')"
                >
                  Copy Claude Desktop config
                </QueryaButton>
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  @click="copyMcpConfig('cursor')"
                >
                  Copy Cursor config
                </QueryaButton>
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  @click="copyMcpConfig('vscode')"
                >
                  Copy VS Code config
                </QueryaButton>
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  title="For any other client that starts MCP servers over stdio"
                  data-testid="mcp-copy-generic"
                  @click="copyMcpConfig('generic')"
                >
                  Copy stdio config
                </QueryaButton>
              </div>
            </div>
            <div v-if="mcpLive?.kind === 'running'" class="card">
              <p class="card-title">Access token</p>
              <p class="card-body">
                Regenerating disconnects the connected clients; they reconnect
                on their next start.
              </p>
              <code class="token-value" data-testid="mcp-token">
                {{ mcpLive.token }}
              </code>
              <div class="btn-row token-actions">
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  data-testid="mcp-copy-token"
                  @click="copyMcpToken"
                >
                  Copy token
                </QueryaButton>
                <QueryaButton
                  variant="secondary"
                  size="sm"
                  :disabled="mcpBusy"
                  data-testid="mcp-regenerate"
                  @click="regenerateMcpToken"
                >
                  Regenerate
                </QueryaButton>
              </div>
            </div>
            <div class="card">
              <div class="card-head">
                <p class="card-title">Recent calls</p>
                <QueryaButton
                  variant="ghost"
                  size="sm"
                  :disabled="mcpActivity.length === 0"
                  data-testid="mcp-clear-log"
                  @click="clearMcpActivity"
                >
                  Clear
                </QueryaButton>
              </div>
              <p v-if="mcpActivity.length === 0" class="card-body">
                No calls yet. Tool calls from MCP clients appear here.
              </p>
              <ul v-else class="activity-list">
                <li
                  v-for="(entry, index) in mcpActivity"
                  :key="`${entry.recordedAt}-${index}`"
                  class="activity-row"
                  :class="{ 'activity-row--first': index === 0 }"
                >
                  <span
                    class="activity-state"
                    :class="`activity-state--${activityState(entry)}`"
                    aria-hidden="true"
                  >
                    {{ activityGlyph(entry) }}
                  </span>
                  <div class="activity-copy">
                    <p class="activity-line">
                      <span class="t">{{ entry.tool }}</span>
                      <span v-if="entry.connectionName" class="c">
                        &nbsp;·&nbsp;{{ entry.connectionName }}
                      </span>
                      <span class="meta">
                        {{ entry.client }}
                        <template v-if="activityTime(entry.recordedAt)">
                          &ensp;{{ activityTime(entry.recordedAt) }}
                        </template>
                      </span>
                    </p>
                    <code v-if="entry.sqlText" class="activity-sql">
                      {{ entry.sqlText }}
                    </code>
                    <p class="activity-line">
                      <span
                        class="r"
                        :class="{ 'r--bad': entry.error !== null }"
                      >
                        {{ activityResult(entry) }}
                      </span>
                      <span v-if="entry.refusalRule" class="badge">
                        refused: {{ entry.refusalRule }}
                      </span>
                    </p>
                  </div>
                </li>
              </ul>
            </div>
            <p v-if="mcpMsg" class="msg">{{ mcpMsg }}</p>
          </div>

          <!-- Shortcuts -->
          <div v-else-if="category === 'shortcuts'" class="section shortcuts">
            <div class="chips">
              <button
                v-for="chip in shortcutCategories"
                :key="chip"
                type="button"
                class="chip"
                :class="{ on: shortcutChip === chip }"
                :aria-pressed="shortcutChip === chip"
                @click="shortcutChip = chip"
              >
                {{ chip }} ({{ shortcutChipCounts[chip] }})
              </button>
            </div>
            <p v-if="!shortcutGroups.length" class="hint">
              No shortcuts match "{{ search }}"
            </p>
            <div
              v-for="[group, items] in shortcutGroups"
              :key="group"
              class="sc-group"
            >
              <h3 class="sc-head">{{ group }}</h3>
              <ul class="sc-list">
                <li v-for="s in items" :key="s.action" class="sc-row">
                  <div class="sc-copy">
                    <span class="t">{{ s.action }}</span>
                    <span v-if="s.description" class="s">{{ s.description }}</span>
                  </div>
                  <div class="sc-keys">
                    <span
                      v-for="(combo, ci) in [s.keys, ...(s.altKeys ?? [])]"
                      :key="ci"
                      class="combo"
                    >
                      <template v-if="ci > 0"><span class="or">or</span></template>
                      <kbd v-for="k in combo" :key="k">{{ k }}</kbd>
                    </span>
                  </div>
                </li>
              </ul>
            </div>
          </div>

          <!-- About -->
          <div v-else class="section">
            <div class="about-card">
              <span class="about-mark" aria-hidden="true" />
              <div>
                <h2 class="about-name">Querya Desktop</h2>
                <p class="s">Version {{ appVersion }} (Desktop Build)</p>
                <p class="s">Fast, native multi-database management studio.</p>
              </div>
            </div>
            <h2 class="sec-title" style="margin-top: 20px">
              Storage &amp; Directories
            </h2>
            <p class="hint">
              Connection profiles and credentials stay on this machine (local
              SQLite / OS keyring).
            </p>
            <div class="btn-row">
              <!-- #2893: the dead stub got a path — portable_info's
                   dataDir (#2106), opened like the logs folder. -->
              <QueryaButton
                variant="secondary"
                size="sm"
                data-testid="prefs-open-data-folder"
                @click="openAppDataFolder"
              >
                Open app data folder
              </QueryaButton>
              <p v-if="dataFolderError" class="err" role="alert">
                {{ dataFolderError }}
              </p>
              <!-- #2387: the duplicate "Open themes folder" stub was
                   removed — the wired button lives in Appearance →
                   Theme Actions (the theme-actions group, #689's
                   cleanup grouping); one stub, one owner. -->
              <QueryaButton
                variant="secondary"
                size="sm"
                data-testid="prefs-open-extensions-folder"
                @click="openExtensionsFolder"
              >
                Open extensions folder
              </QueryaButton>
              <p v-if="extFolderError" class="err" role="alert">
                {{ extFolderError }}
              </p>
            </div>
            <h2 class="sec-title" style="margin-top: 20px">
              Community &amp; Support
            </h2>
            <div class="btn-row">
              <a
                class="q-btn q-btn--ghost q-btn--sm"
                href="https://github.com/QueryaHub/Querya-Desktop"
                target="_blank"
                rel="noreferrer"
                >GitHub repository</a
              >
              <a
                class="q-btn q-btn--ghost q-btn--sm"
                href="https://github.com/QueryaHub/Querya-Desktop/issues"
                target="_blank"
                rel="noreferrer"
                >Report an issue</a
              >
            </div>
          </div>
        </section>
      </div>

      <footer class="footer">
        <p class="hint foot-hint">
          Changes apply immediately and persist locally.
        </p>
        <!-- The dialog's only dismiss action is a ghost Cancel role —
             the ToSDialog pattern (#2629): one ghost, no competing fill. -->
        <QueryaButton variant="ghost" size="md" @click="emit('close')">
          Close
        </QueryaButton>
      </footer>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: center;
  padding: 4vh 5vw;
}

.dialog {
  width: min(760px, 100%);
  min-width: min(480px, 100%);
  height: min(760px, 100%);
  max-height: min(760px, 92vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-block: var(--q-space-4) var(--q-space-3);
  padding-inline: var(--q-space-5) var(--q-space-4);
  border-bottom: 1px solid var(--q-border-hairline);
  flex: 0 0 auto;
}

.hdr-icon {
  color: var(--q-primary);
  font-size: 16px;
  line-height: 1;
}

.hdr-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  flex: 0 0 auto;
}

/* Glass field (#2660): the filter input rides the material tokens —
   frost fill + the glass border step + the highlight edge, same language
   as the select cards; the focus ring is the kit token (#2632). */
.search-wrap {
  flex: 1;
  min-width: 0;
  height: var(--q-control-h-md);
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
  padding: 0 10px;
  margin-inline-start: var(--q-space-5);
  border-radius: var(--q-radius-control);
  background: var(--q-glass-bg);
  border: 1px solid var(--q-glass-border);
  box-shadow: var(--q-vibrancy-edge);
}

.search-wrap:focus-within {
  outline: var(--q-focus-ring);
  outline-offset: -2px;
}

.search-wrap.active {
  border-color: color-mix(in srgb, var(--q-primary) 50%, transparent);
}

.search-ico {
  color: var(--q-muted-foreground);
  font-size: 13px;
}

.search-wrap.active .search-ico {
  color: var(--q-primary);
}

.search {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-size: 12px;
  outline: none;
}

/* Placeholder contrast (#2652, the #2629 finding): the muted-foreground
   step — the same token GridFilterBar's filter input rides — clears 4.5:1
   on the search-wrap fill in both themes, unlike the UA's faded text. */
.search::placeholder,
.search::-webkit-input-placeholder {
  color: var(--q-muted-foreground);
  opacity: 1;
}

.search-clear,
.hdr-close {
  appearance: none;
  border: 0;
  background: transparent;
  width: var(--q-control-h-sm);
  height: var(--q-control-h-sm);
  border-radius: var(--q-radius-control);
  color: var(--q-muted-foreground);
  cursor: pointer;
  flex: 0 0 auto;
}

.search-clear:hover,
.hdr-close:hover {
  background: var(--q-accent);
  color: var(--q-foreground);
}

.body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 184px 1fr;
}

.rail {
  overflow: auto;
  padding: 10px var(--q-space-2);
  border-inline-end: 1px solid var(--q-border-hairline);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.rail-tile {
  appearance: none;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: var(--q-space-2) 10px;
  border-radius: var(--q-radius-control);
  font: inherit;
  cursor: pointer;
  color: var(--q-foreground);
  text-align: start;
}

/* Glass pills (#2652/#2660): hover = the same foreground step the kit
   buttons ride; the SELECTED pill is the glass material itself
   (--q-glass-bg + the highlight edge), with the accent carried by the
   label — a frosted pill on the card, not a flat tint slab. */
.rail-tile:hover {
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
  border-radius: var(--q-radius-control);
}

.rail-tile.on {
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  color: var(--q-primary);
}

.rail-ico {
  width: 16px;
  text-align: center;
  font-size: 12px;
  opacity: 0.9;
  flex: 0 0 auto;
}

.rail-label {
  flex: 1;
  font-size: 12px;
  font-weight: 400;
}

.rail-tile.on .rail-label {
  font-weight: 600;
}

.badge {
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  padding: 3px 5px;
  border-radius: var(--q-radius-base);
  background: color-mix(in srgb, var(--q-muted-foreground) 50%, transparent);
  color: var(--q-foreground);
}

.badge.on {
  background: var(--q-primary);
  color: var(--q-primary-foreground);
}

.pane {
  overflow: auto;
  padding: var(--q-space-4) var(--q-space-6);
}

.section {
  max-width: 100%;
}

.sec-title {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 650;
}

.hint {
  margin: 0 0 14px;
  font-size: 12px;
  line-height: 1.35;
  color: color-mix(in srgb, var(--q-foreground) 72%, transparent);
}

.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--q-space-4);
  padding: 6px 0;
  border-radius: var(--q-radius-control);
  cursor: pointer;
  margin-bottom: var(--q-space-1);
}

.switch-copy {
  min-width: 0;
}

.t {
  display: block;
  font-size: 12px;
  font-weight: 500;
}

.s {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  color: var(--q-muted-foreground);
  line-height: 1.35;
}


.field-row {
  display: flex;
  gap: var(--q-space-3);
  align-items: flex-start;
  margin: var(--q-space-3) 0 var(--q-space-4);
}

.field-row-scale {
  align-items: center;
}

.field-row-scale .field-label {
  padding-top: 0;
}

.field-label {
  width: 152px;
  flex: 0 0 152px;
  font-size: 12px;
  padding-top: 7px;
}

.field-control {
  flex: 1;
  min-width: 0;
}

/* Dropdown geometry = Flutter QueryaDropdownTokens: lg height, fontLg,
   h-pad 12. Material (glass card + chevron + focus ring) rides the shared
   `.q-select` kit class (#2660) — one component, no per-surface copies. */
.field-control select {
  width: 100%;
  height: var(--q-control-h-lg);
  padding-block: 0;
  padding-inline: var(--q-space-3) var(--q-space-8);
  font-size: 14px;
}

.field-hint {
  margin: var(--q-space-1) 0 0;
  font-size: 11px;
  line-height: 1.35;
  color: var(--q-muted-foreground);
}

.card {
  margin: var(--q-space-3) 0;
  padding: 14px;
  border-radius: var(--q-radius-md);
  border: 1px solid var(--q-border-strong);
  background: color-mix(in srgb, var(--q-muted-foreground) 6%, transparent);
}

.card-title {
  margin: 0 0 var(--q-space-1);
  font-size: 12px;
  font-weight: 650;
}

.card-body {
  margin: 0 0 10px;
  font-size: 11px;
  color: var(--q-muted-foreground);
  line-height: 1.4;
}

.btn-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--q-space-2);
}


.msg {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

/* #2377 review: the .err convention is per-component (NewConnectionDialog
   and friends each define it) — without a rule here the failure text
   rendered as a bare UA <p> with flex margins inflating the button row. */
.err {
  margin: 0;
  font-size: 12px;
  color: var(--q-destructive);
}

/* #2387: the failed-result voice of .msg (the extensions-section
   convention), and the URL-install form — labels stack ABOVE the inputs
   inside the Theme Actions card (the 152px .field-label geometry
   belongs to the field-row layout, not to this card). */
.msg--bad {
  color: var(--q-destructive);
}

.url-install {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: var(--q-space-3);
}

.url-install-label {
  font-size: 12px;
  font-weight: 650;
  color: var(--q-muted-foreground);
}

.url-install input {
  height: var(--q-control-h-lg);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-control);
  background: var(--q-sidebar-bg);
  color: var(--q-foreground);
  padding: 0 var(--q-space-3);
  font: inherit;
  font-size: 13px;
}

/* #2387 M5: the skip rows under the scan count — file — reason, in the
   extensions-section's voice. */
.theme-skips {
  margin: 6px 0 0;
  padding-inline-start: 18px;
  font-size: 12px;
  line-height: 1.4;
  color: var(--q-muted-foreground);
}

/* #2439: the theme picker rows — name + format/brightness badges; the
   selected row carries the rail-tile .on culture (primary-tinted fill +
   border). Rows live in a scroll box past a handful of themes. */
.theme-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--q-space-1);
  max-height: 220px;
  overflow-y: auto;
}

.theme-row {
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
  width: 100%;
  text-align: start;
  /* Kit secondary glass recipe (#2726) — flat-outline retired. */
  border: 1px solid var(--q-border-hairline);
  border-radius: var(--q-radius-control);
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  color: var(--q-foreground);
  padding: 6px 10px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.theme-row:hover:not(:disabled):not(.on) {
  background: var(--q-glass-bg-strong);
}

.theme-row.on {
  border-color: color-mix(in srgb, var(--q-primary) 45%, transparent);
  background: color-mix(in srgb, var(--q-primary) 12%, transparent);
}

/* #2725: the single disabled recipe — kit opacity .5 + cursor:default
   (the 0.6 drift joined the 0.45/not-allowed pair). */
.theme-row:disabled {
  opacity: 0.5;
  cursor: default;
}

.theme-row-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.theme-row-badge {
  font-size: 11px;
  color: var(--q-muted-foreground);
  border: 1px solid var(--q-border-strong);
  border-radius: 999px;
  padding: 1px var(--q-space-2);
  white-space: nowrap;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 14px;
}

.chip {
  appearance: none;
  border: 1px solid var(--q-border);
  background: transparent;
  color: var(--q-muted-foreground);
  border-radius: 999px;
  padding: var(--q-space-1) 10px;
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}

.chip.on {
  background: color-mix(in srgb, var(--q-primary) 16%, transparent);
  border-color: transparent;
  color: var(--q-primary);
  font-weight: 600;
}

.sc-group {
  margin-bottom: var(--q-space-4);
}

.sc-head {
  margin: 0 0 6px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.sc-list {
  list-style: none;
  margin: 0;
  padding: 0;
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-md);
  overflow: hidden;
}

.sc-row {
  display: flex;
  justify-content: space-between;
  gap: var(--q-space-4);
  align-items: center;
  padding: 10px var(--q-space-3);
  border-bottom: 1px solid var(--q-border-strong);
}

.sc-row:last-child {
  border-bottom: 0;
}

.sc-keys {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--q-space-1);
  justify-content: flex-end;
}

.combo {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.or {
  margin: 0 var(--q-space-1);
  font-size: 10px;
  color: var(--q-muted-foreground);
}

kbd {
  font-family: var(--q-font-mono);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: var(--q-radius-sm);
  border: 1px solid var(--q-border-strong);
  background: var(--q-sidebar-bg);
}

.about-card {
  display: flex;
  gap: 14px;
  align-items: center;
}

.about-mark {
  width: 48px;
  height: 48px;
  border-radius: 999px;
  background: var(--q-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--q-primary) 22%, transparent);
  flex: 0 0 auto;
}

.about-name {
  margin: 0 0 var(--q-space-1);
  font-size: 15px;
  font-weight: 650;
}

.hint.mono {
  font-family: var(--q-font-mono);
  font-size: 11px;
  word-break: break-all;
}

.share-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.share-row {
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
  font-size: 12px;
  cursor: pointer;
}

.share-name {
  flex: 1;
  min-width: 0;
  color: var(--q-foreground);
}

.share-meta {
  color: var(--q-muted-foreground);
  font-size: 11px;
}

/* #2098 — the access-token row and the recent-calls log. */
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--q-space-2);
}

.token-value {
  display: block;
  margin: 0 0 10px;
  padding: 6px 10px;
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-muted-foreground) 8%, transparent);
  font-family: var(--q-font-mono);
  font-size: 11px;
  color: var(--q-muted-foreground);
  overflow-wrap: anywhere;
}

.token-actions {
  margin-top: 2px;
}

.activity-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.activity-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: var(--q-space-2) 0;
  border-top: 1px solid var(--q-border-strong);
}

.activity-row--first {
  border-top: none;
  padding-top: 2px;
}

.activity-state {
  flex: 0 0 auto;
  font-size: 13px;
  line-height: 1.4;
}

.activity-state--ok {
  color: var(--q-success);
}

.activity-state--warn {
  color: var(--q-warning);
}

.activity-state--bad {
  color: var(--q-destructive);
}

.activity-copy {
  flex: 1;
  min-width: 0;
}

.activity-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin: 0;
  font-size: 12px;
}

.activity-line .t {
  font-weight: 650;
  color: var(--q-foreground);
}

.activity-line .c {
  flex: 1;
  min-width: 0;
  color: var(--q-muted-foreground);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.activity-line .meta {
  flex: 0 0 auto;
  color: var(--q-muted-foreground);
  font-size: 11px;
}

.activity-line .r {
  flex: 1;
  min-width: 0;
  color: var(--q-muted-foreground);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.activity-line .r--bad {
  color: var(--q-destructive);
}

.activity-sql {
  margin: 3px 0;
  font-family: var(--q-font-mono);
  font-size: 11px;
  color: var(--q-muted-foreground);
  /* 2-line clamp, like the Flutter `maxLines: 2` SQL preview. */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-all;
}

.activity-copy .badge {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  color: var(--q-warning);
  background: color-mix(in srgb, var(--q-warning) 14%, transparent);
}

.footer {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--q-space-4);
  padding-block: var(--q-space-3) 14px;
  padding-inline: var(--q-space-5) var(--q-space-4);
  border-top: 1px solid var(--q-border-hairline);
}

.foot-hint {
  margin: 0;
  flex: 1;
}

</style>
