<script setup lang="ts">
//! #2319: the Marketplace/Updates UI — cards, install/update/uninstall
//! with live progress, and the error states the empty catalog used to
//! hide (M3/M4). Discovery comes from the registry scan (#2317); the
//! catalog from the marketplace index; both through the wire the Rust
//! side already speaks.
import { computed, onMounted, onUnmounted, ref } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as pickExtensionFile } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { IndexParseStats } from "../api/extensions";
import {
  extExtensionsDir,
  extInstallArchive,
  extInstallMarketplace,
  extMarketplaceList,
  extRegistryScan,
  extUninstall,
  type InstallProgress,
  type InstalledExtension,
  type MarketplaceEntry,
  type RegistrySkip,
} from "../api/extensions";
import QueryaButton from "./QueryaButton.vue";

type Tab = "installed" | "marketplace" | "updates";

const props = defineProps<{
  /** #2374: opens the generic extension-panel dialog for an sduiPanels
   * extension — the section renders the affordance, App owns the dialog. */
  openPanel?: (id: string) => void;
}>();

const tab = ref<Tab>("installed");
const installed = ref<InstalledExtension[]>([]);
const skipped = ref<RegistrySkip[]>([]);
const warnings = ref<RegistrySkip[]>([]);
const catalog = ref<MarketplaceEntry[]>([]);
const installedError = ref<string | null>(null);
const catalogError = ref<string | null>(null);
/// #2378: the parse stats + the stale marker — the tab distinguishes
/// empty from broken from incompatible instead of collapsing them.
const catalogStats = ref<IndexParseStats | null>(null);
const catalogStale = ref(false);
const busyId = ref<string | null>(null);
const progress = ref<InstallProgress | null>(null);
const resultMsg = ref<{ ok: boolean; text: string } | null>(null);

async function loadInstalled() {
  try {
    const scan = await extRegistryScan();
    installed.value = scan.installed;
    skipped.value = scan.skipped;
    warnings.value = scan.warnings ?? [];
    installedError.value = null;
  } catch (err) {
    installedError.value = err instanceof Error ? err.message : String(err);
  }
}

async function loadCatalog() {
  try {
    const listing = await extMarketplaceList();
    catalog.value = listing.entries;
    catalogStats.value = listing.stats;
    catalogStale.value = listing.stale;
    catalogError.value = null;
  } catch (err) {
    catalogError.value = err instanceof Error ? err.message : String(err);
  }
}

// #2378: the version comparison moved to its own module — the
// pre-release ordering (1.0.0-beta < 1.0.0) needs the semver rules and
// its own test matrix.
import { compareVersions } from "./versionCompare";

/** The catalog entries whose version is NEWER than the installed one. */
const updates = computed(() =>
  catalog.value.filter((entry) => {
    const local = installed.value.find((ext) => ext.id === entry.id);
    if (!local?.version) return false;
    return compareVersions(entry.version, local.version) > 0;
  }),
);

async function install(entry: MarketplaceEntry) {
  busyId.value = entry.id;
  resultMsg.value = null;
  progress.value = null;
  try {
    await extInstallMarketplace(entry.id);
    resultMsg.value = { ok: true, text: `Installed ${entry.id}.` };
    await loadInstalled();
  } catch (err) {
    resultMsg.value = {
      ok: false,
      text: err instanceof Error ? err.message : String(err),
    };
  } finally {
    busyId.value = null;
    progress.value = null;
  }
}

async function uninstall(ext: InstalledExtension) {
  busyId.value = ext.id;
  resultMsg.value = null;
  try {
    await extUninstall(ext.id);
    resultMsg.value = { ok: true, text: `Removed ${ext.id}.` };
    await loadInstalled();
  } catch (err) {
    resultMsg.value = {
      ok: false,
      text: err instanceof Error ? err.message : String(err),
    };
  } finally {
    busyId.value = null;
  }
}

/// #2377: the sideload path — a local .zip/.qext through the SAME
/// progress/error components as the marketplace install (the event
/// payload is identical; install_archive emits it).
const sideloadBusy = ref(false);
async function sideload() {
  if (sideloadBusy.value) return;
  const selected = await pickExtensionFile({
    title: "Sideload extension",
    filters: [{ name: "Querya extension", extensions: ["zip", "qext"] }],
    multiple: false,
    directory: false,
  });
  if (!selected) return;
  sideloadBusy.value = true;
  busyId.value = "sideload";
  resultMsg.value = null;
  progress.value = null;
  try {
    await extInstallArchive(selected);
    resultMsg.value = { ok: true, text: `Installed ${selected}.` };
    await loadInstalled();
  } catch (err) {
    resultMsg.value = {
      ok: false,
      text: err instanceof Error ? err.message : String(err),
    };
  } finally {
    busyId.value = null;
    progress.value = null;
    sideloadBusy.value = false;
  }
}

/// #2377: reveal the install directory — the same resolution the scan
/// uses; a fresh install creates it on first reveal.
async function openExtensionsFolder() {
  try {
    const dir = await extExtensionsDir();
    await revealItemInDir(dir);
  } catch (err) {
    resultMsg.value = {
      ok: false,
      text: err instanceof Error ? err.message : String(err),
    };
  }
}

// The listen() promise resolves ASYNC — a dialog close before it resolves
// would leak the listener (onUnmounted already ran, unlisten is still
// null), so a late resolution tears itself down (#2464; the
// PreferencesDialog themesUnmounted pattern).
let extUnmounted = false;
let unlisten: UnlistenFn | null = null;
onMounted(async () => {
  const lateUnlisten = await listen<InstallProgress>(
    "ext-install-progress",
    (event) => {
      // Progress only paints while an operation is in flight — a stray
      // event after the fact must not resurrect a dead bar.
      if (busyId.value) progress.value = event.payload;
    },
  );
  if (extUnmounted) lateUnlisten();
  else unlisten = lateUnlisten;
  await Promise.all([loadInstalled(), loadCatalog()]);
});
onUnmounted(() => {
  extUnmounted = true;
  unlisten?.();
  unlisten = null;
});

defineExpose({ loadInstalled, loadCatalog });
</script>

<template>
  <div class="ext-section" data-testid="ext-section">
    <h2 class="sec-title">Extensions</h2>
    <p class="hint">
      Installed extensions and the marketplace catalog — install, update and
      remove without leaving the app.
    </p>

    <div class="tabs" role="tablist" aria-label="Extension views">
      <button
        v-for="t in (['installed', 'marketplace', 'updates'] as const)"
        :key="t"
        role="tab"
        :aria-selected="tab === t"
        class="tab"
        :class="{ 'tab--on': tab === t }"
        :data-testid="`ext-tab-${t}`"
        @click="tab = t"
      >
        {{ t === "installed" ? "Installed" : t === "marketplace" ? "Marketplace" : `Updates${updates.length ? ` (${updates.length})` : ""}` }}
      </button>
    </div>

    <p v-if="resultMsg" class="msg" :class="{ 'msg--bad': !resultMsg.ok }" role="status">
      {{ resultMsg.text }}
    </p>

    <!-- INSTALLED -->
    <div v-if="tab === 'installed'" data-testid="ext-installed">
      <div class="sideload-row">
        <QueryaButton
          variant="secondary"
          size="sm"
          :disabled="busyId !== null"
          data-testid="ext-sideload"
          @click="sideload()"
        >
          Sideload .zip/.qext…
        </QueryaButton>
        <QueryaButton
          variant="ghost"
          size="sm"
          :disabled="busyId !== null"
          data-testid="ext-open-folder"
          @click="openExtensionsFolder()"
        >
          Open extensions folder
        </QueryaButton>
        <span
          v-if="busyId === 'sideload' && progress"
          class="prog"
          data-testid="ext-progress"
          role="status"
          >{{ progress.phase }} {{ Math.round(progress.percent * 100) }}%</span
        >
      </div>
      <p v-if="installedError" class="msg msg--bad" role="alert">
        {{ installedError }}
      </p>
      <p v-else-if="!installed.length && !skipped.length" class="hint">
        Nothing installed yet — the Marketplace tab lists what the registry
        publishes.
      </p>
      <ul v-else class="cards">
        <li v-for="ext in installed" :key="ext.id" class="card" :data-testid="`ext-card-${ext.id}`">
          <div class="card-copy">
            <p class="card-title">
              {{ ext.name || ext.id }}
              <span v-if="ext.version" class="ver">v{{ ext.version }}</span>
            </p>
            <p v-if="ext.publisher" class="card-body">{{ ext.publisher }}</p>
            <p class="card-body mono">{{ ext.source === "catalog" ? "dev catalog" : ext.path }}</p>
          </div>
          <div class="card-actions">
            <span
              v-if="busyId === ext.id && progress"
              class="prog"
              data-testid="ext-progress"
              role="status"
              >{{ progress.phase }} {{ Math.round(progress.percent * 100) }}%</span
            >
            <QueryaButton
              v-if="ext.sduiPanels && props.openPanel"
              variant="secondary"
              size="sm"
              :data-testid="`ext-open-panel-${ext.id}`"
              @click="props.openPanel?.(ext.id)"
            >
              Open panel
            </QueryaButton>
            <QueryaButton
              variant="secondary"
              size="sm"
              :disabled="busyId !== null"
              data-testid="ext-uninstall"
              @click="uninstall(ext)"
            >
              Uninstall
            </QueryaButton>
          </div>
        </li>
      </ul>
      <!-- M5: the dropped manifests, WITH their reasons. -->
      <div v-if="skipped.length" class="skipped" data-testid="ext-skipped">
        <p class="hint">
          {{ skipped.length }} folder{{ skipped.length === 1 ? "" : "s" }} skipped:
        </p>
        <ul>
          <li v-for="s in skipped" :key="`${s.source}:${s.dir}`" class="mono">
            {{ s.dir }} — {{ s.reason }}
          </li>
        </ul>
      </div>
      <!-- #2376: the non-dropping complaints — the docs contract is the
           allowlist, so unknown fields/types/capabilities stay visible
           next to the drops instead of dying on the wire. -->
      <div v-if="warnings.length" class="skipped" data-testid="ext-warnings">
        <p class="hint">
          {{ warnings.length }} manifest{{ warnings.length === 1 ? "" : "s" }} with
          warnings:
        </p>
        <ul>
          <li v-for="(w, i) in warnings" :key="`${w.source}:${w.dir}:${i}`" class="mono">
            {{ w.dir }} — {{ w.reason }}
          </li>
        </ul>
      </div>
    </div>

    <!-- MARKETPLACE -->
    <div v-else-if="tab === 'marketplace'" data-testid="ext-marketplace">
      <p v-if="catalogError" class="msg msg--bad" role="alert">
        The catalog could not load: {{ catalogError }}
      </p>
      <template v-else>
      <!-- #2378: a failed refresh keeps the last-good index — the stale
           marker says so instead of the tab pretending it is fresh. The
           marker rides ALONGSIDE the shape diagnostics: a stale cached
           document can itself be broken/incompatible, and hiding that
           behind the marker would re-create the original "one empty"
           (#2378 review). -->
      <p
        v-if="catalogStale"
        class="hint"
        data-testid="ext-stale"
        role="status"
      >
        Showing the last-good index — the refresh failed.
      </p>
      <p v-if="catalogStats?.broken" class="msg msg--bad" data-testid="ext-broken" role="alert">
        The registry index is broken — no extensions array in the
        document.
      </p>
      <!-- #2378 review: a MISSING schema must not collapse into
           "empty" — the unknown reads explicitly. -->
      <p
        v-else-if="catalogStats && catalogStats.schema !== 1"
        class="msg msg--bad"
        data-testid="ext-incompatible"
        role="alert"
      >
        The registry uses index format {{ catalogStats.schema ?? "unknown" }};
        this Querya reads format 1.
      </p>
      <p v-else-if="!catalog.length" class="hint" data-testid="ext-empty">
        Nothing published for this platform yet.
        <span v-if="catalogStats?.dropped.length" data-testid="ext-drops">
          ({{ catalogStats.dropped.length }}
          {{ catalogStats.dropped.length === 1 ? "entry" : "entries" }}
          dropped: {{ catalogStats.dropped.join(" · ") }})</span
        >
      </p>
      </template>
      <ul v-if="catalog.length" class="cards">
        <li
          v-for="entry in catalog"
          :key="entry.id"
          class="card"
          :data-testid="`ext-cat-${entry.id}`"
        >
          <div class="card-copy">
            <p class="card-title">
              {{ entry.name || entry.id }}
              <span v-if="entry.version" class="ver">v{{ entry.version }}</span>
            </p>
            <p v-if="entry.description" class="card-body">{{ entry.description }}</p>
            <p v-if="entry.publisher" class="card-body">{{ entry.publisher }}</p>
          </div>
          <div class="card-actions">
            <span
              v-if="busyId === entry.id && progress"
              class="prog"
              data-testid="ext-progress"
              role="status"
              >{{ progress.phase }} {{ Math.round(progress.percent * 100) }}%</span
            >
            <QueryaButton
              variant="primary"
              size="sm"
              :disabled="busyId !== null"
              :data-testid="`ext-install-${entry.id}`"
              @click="install(entry)"
            >
              Install
            </QueryaButton>
          </div>
        </li>
      </ul>
    </div>

    <!-- UPDATES -->
    <div v-else data-testid="ext-updates">
      <p v-if="catalogError" class="msg msg--bad" role="alert">
        The catalog could not load: {{ catalogError }}
      </p>
      <p v-else-if="!updates.length" class="hint">
        Everything installed is at its latest published version.
      </p>
      <ul v-else class="cards">
        <li
          v-for="entry in updates"
          :key="entry.id"
          class="card"
          :data-testid="`ext-update-${entry.id}`"
        >
          <div class="card-copy">
            <p class="card-title">
              {{ entry.name || entry.id }}
              <span v-if="installed.find((e) => e.id === entry.id)?.version" class="ver">
                v{{ installed.find((e) => e.id === entry.id)?.version }} →
                v{{ entry.version }}
              </span>
            </p>
            <p v-if="entry.description" class="card-body">{{ entry.description }}</p>
          </div>
          <div class="card-actions">
            <span
              v-if="busyId === entry.id && progress"
              class="prog"
              data-testid="ext-progress"
              role="status"
              >{{ progress.phase }} {{ Math.round(progress.percent * 100) }}%</span
            >
            <QueryaButton
              variant="primary"
              size="sm"
              :disabled="busyId !== null"
              :data-testid="`ext-update-btn-${entry.id}`"
              @click="install(entry)"
            >
              Update
            </QueryaButton>
          </div>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.ext-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tabs {
  display: flex;
  gap: 6px;
}

.tab {
  border: 1px solid var(--q-border);
  background: transparent;
  color: var(--q-muted-foreground);
  border-radius: var(--q-radius-md);
  padding: 4px 12px;
  font-size: 12px;
  cursor: pointer;
}

.tab--on {
  background: var(--q-surface);
  color: var(--q-foreground);
  border-color: var(--q-accent, var(--q-border));
}

.cards {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-base);
  background: var(--q-surface);
  padding: 10px 12px;
}

.card-copy {
  min-width: 0;
}

.card-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--q-foreground);
}

.ver {
  font-weight: 400;
  color: var(--q-muted-foreground);
  font-size: 11px;
}

.card-body {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.card-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.prog {
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-variant-numeric: tabular-nums;
}

.mono {
  font-family: var(--q-font-mono, ui-monospace, monospace);
  font-size: 11px;
}

.sideload-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.skipped ul {
  margin: 4px 0 0;
  padding-inline-start: 18px;
  font-size: 11px;
  color: var(--q-muted-foreground);
}
</style>