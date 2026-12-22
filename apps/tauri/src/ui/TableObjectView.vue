<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useShellNavStore, type SelectedObject } from "../stores/shellNav";
import { useConnectionsStore } from "../stores/connections";
import { useQueryResultStore } from "../stores/queryResult";
import { useGridStagingStore } from "../stores/gridStaging";
import { useShellStatusStore } from "../stores/shellStatus";
import { findDemoObject } from "../mock/demoCatalog";
import { formatCount } from "../lib/format";
import { str } from "../lib/strings";
import { dbExecuteQuery } from "../api/query";
import {
  dbDescribeObject,
  dbListColumns,
  dbObjectDdl,
} from "../api/connection";
import {
  extDriverCapabilities,
  extDriverObjectMetadata,
  extDriverServerStats,
  extRegistryScan,
} from "../api/extensions";
import ResultViewPane from "./ResultViewPane.vue";
import DdlDialog from "./DdlDialog.vue";
import QueryaButton from "./QueryaButton.vue";
import { sqlIdent } from "./sqlIdent";
import {
  dialectFamily,
  driverCatalog,
  type DriverCatalogEntry,
} from "../extensions/driverCatalog";
import { QueryaIcon } from "./icons";
// vue-flow + dagre load only for the relations view (#2048).
const ErdView = defineAsyncComponent(() => import("./erd/ErdView.vue"));

const nav = useShellNavStore();
const connections = useConnectionsStore();
const query = useQueryResultStore();
const staging = useGridStagingStore();
const status = useShellStatusStore();
const { selectedObject, objectTab } = storeToRefs(nav);
const { columns, running, error, rowCount } = storeToRefs(query);

const conn = computed(() => {
  const id = selectedObject.value?.connectionId;
  return id ? (connections.byId.get(id) ?? null) : null;
});

/* #2104: the DDL dialog (Flutter sqlite_table_view `_showDdlDialog`
   parity) — the header button fetches the object's CREATE text and opens
   the viewer. #2807: extension drivers ride `db.getObjectDDL` — a driver
   without it answers an Rpc error and the panel surfaces it; the demo
   catalog has no DDL source. */
const ddlOpen = ref(false);
const ddlLoading = ref(false);
const ddlText = ref<string | null>(null);

const canShowDdl = computed(() => {
  const c = conn.value;
  const obj = selectedObject.value;
  return Boolean(
    c &&
      obj?.objectId &&
      !c.mock &&
      (c.driver === "sqlite" ||
        c.driver === "postgres" ||
        c.driver === "mysql" ||
        // `"extensionId" in c` ⇔ the extension variant (#2448) — the
        // driver's own id names its wire surface, not a DDL dialect.
        "extensionId" in c),
  );
});

const ddlTitle = computed(() => {
  const kind = selectedObject.value?.kind;
  const label =
    kind === "view"
      ? "View DDL"
      : kind === "materialized_view"
        ? "Materialized view DDL"
        : "Table DDL";
  return `${label} · ${selectedObject.value?.name ?? ""}`;
});

async function openDdl() {
  const c = conn.value;
  const objectId = selectedObject.value?.objectId;
  const connectionId = c?.id;
  if (!c || !objectId || ddlLoading.value) return;
  ddlLoading.value = true;
  try {
    const ddl = await dbObjectDdl(c.id, objectId);
    // A selection that moved on mid-fetch owns its own DDL (#2033 pattern)
    // — the stale text must not open under the new object's title. Both
    // segments matter: two connections can carry the SAME object id
    // (`sqlite:table:main:users` on two files).
    const moved =
      selectedObject.value?.objectId !== objectId ||
      selectedObject.value?.connectionId !== connectionId;
    if (moved) return;
    ddlText.value = ddl;
    ddlOpen.value = true;
  } catch (err) {
    // #2587: the row's tunnel death replaces the opaque driver error.
    const death = await connections.surfaceDriverError(err, c.id);
    // #2587 review: a selection that moved on mid-liveness-await owns
    // its own surfacing — the stale error must not paint the new object.
    const moved =
      selectedObject.value?.objectId !== objectId ||
      selectedObject.value?.connectionId !== connectionId;
    if (moved) return;
    status.setError(death);
  } finally {
    ddlLoading.value = false;
  }
}

/** #2403: the recommended-methods fallback payload — one entry per
 * RECOMMENDED method that answered (null = the driver rejected it or
 * does not serve it). The shape is driver-defined JSON. */
type FallbackData = {
  capabilities: Record<string, unknown> | null;
  stats: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
};

/** Non-blocking schema notice (#2403 — Flutter `schemaError` parity). */
const schemaError = ref<string | null>(null);
const fallback = ref<FallbackData | null>(null);

/** #2040: the data preview's row cap. The fetch asks for `+1` row so a
 * capped result is known, the extra row is trimmed back, and the meta
 * line shows the explicit LIMIT badge. */
const PREVIEW_LIMIT = 200;
const limitTruncated = ref(false);

/** #2711 F4 (security review): the round-trip keeps a SUCCESSFUL load's
 * rows, but a FAILED load must retry on return — the error meta line and
 * the shell status are a dead end without it. Covers both failure lanes
 * (the stream's `error` event AND the promise reject), which `query.error`
 * alone does not. */
const loadFailed = ref(false);

/** #2403: the driver's payload bounds the render — the wire shape is
 * driver-defined, so peak DOM/string allocation rides these constants
 * instead of the response size (security review). */
const MAX_FALLBACK_ENTRIES = 50;
const MAX_FALLBACK_VALUE_CHARS = 256;

const fallbackSections = computed(() => {
  const f = fallback.value;
  if (!f) return [];
  const sections: { title: string; entries: [string, unknown][] }[] = [];
  const push = (title: string, data: Record<string, unknown> | null) => {
    if (!data) return;
    const all = Object.entries(data);
    const shown = all
      .slice(0, MAX_FALLBACK_ENTRIES)
      .map(([key, value]) => [truncateText(key), value] as [string, unknown]);
    sections.push({
      title:
        all.length > shown.length ? `${title} · first ${shown.length}` : title,
      entries: shown,
    });
  };
  push("Capabilities", f.capabilities);
  push("Server stats", f.stats);
  push("Object metadata", f.metadata);
  return sections;
});

function truncateText(text: string): string {
  return text.length > MAX_FALLBACK_VALUE_CHARS
    ? `${text.slice(0, MAX_FALLBACK_VALUE_CHARS)}…`
    : text;
}

function formatFallbackValue(value: unknown): string {
  if (value === null) return "—";
  const text =
    typeof value === "object" ? JSON.stringify(value) : String(value);
  return truncateText(text);
}

async function resolvePrimaryKeys(
  connectionId: string,
  tableName: string,
  objectId?: string,
): Promise<{ pks: string[]; error: string | null }> {
  // #2403 (supersedes #2130's propagation): the schema error is
  // non-blocking — Flutter ExtensionTableView.loadSchema parity. The
  // schema ride (dbDescribeObject / dbListColumns) runs in
  // "error-is-answer" mode: a driver without the method answers an
  // error, and the table still loads with PK=[] + the recommended-
  // methods fallback below. The
  // degraded [] vs a genuinely PK-less table is the notice's job (the
  // schemaError state), exactly like Flutter's `_primaryKeys = const []`
  // + `TableDataSchemaInfo(schemaError:)` degradation.
  try {
    const schema = objectId
      ? await dbDescribeObject(connectionId, objectId)
      : await dbListColumns(connectionId, tableName);
    return { pks: schema.primary_keys ?? [], error: null };
  } catch (err) {
    return {
      pks: [],
      // #2587: un-mark a row whose tunnel died mid schema-ride.
      error: await connections.surfaceDriverError(err, connectionId),
    };
  }
}

/// #2403: the UI-side recommended-methods fallbacks — each call is
/// independent («по возможностям драйвера»): a driver that answers an
/// error for a method simply renders no section for it. The wire shape
/// is driver-defined `Value`, so a non-object answer (array/primitive)
/// normalizes to no section rather than leaking Vue's v-for coercion.
const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/// Serialized fallback queue — the resource bound for rapid re-triggers
/// (tab round-trips, watch re-fires; security review r4): at most ONE
/// batch runs at a time, and a queued batch whose generation was already
/// superseded short-circuits at the entry check instead of paying the
/// three round trips. Non-reactive: a dispatch gate, never rendered.
let fallbackQueue: Promise<void> = Promise.resolve();

function loadDriverFallback(obj: SelectedObject, gen: number) {
  // The trailing catch keeps the chain alive: one rejected batch must
  // not skip every queued step after it.
  fallbackQueue = fallbackQueue
    .then(() =>
      query.generation === gen ? runDriverFallback(obj, gen) : undefined,
    )
    .catch(() => undefined);
}

async function runDriverFallback(obj: SelectedObject, gen: number) {
  const [capabilities, stats, metadata] = await Promise.all([
    extDriverCapabilities(obj.connectionId)
      .then(asRecord)
      .catch(() => null),
    extDriverServerStats(obj.connectionId)
      .then(asRecord)
      .catch(() => null),
    // nodeType: SelectedObject.kind IS the tree's mapped vocabulary —
    // the driver's raw wire type is not carried past DriverObjectTree's
    // map_node, and table/view pass through 1:1. A driver that rejects
    // the mapping answers an error → no section (the contract's shape).
    obj.objectId
      ? extDriverObjectMetadata(
          obj.connectionId,
          obj.objectId,
          obj.kind,
        )
          .then(asRecord)
          .catch(() => null)
      : Promise.resolve(null),
  ]);
  if (query.generation !== gen) return; // a newer selection took over (#2033)
  fallback.value = { capabilities, stats, metadata };
}

async function loadTableData() {
  const obj = selectedObject.value;
  if (!obj) return;
  // #2403: the load keys off the selection's connectionId — an
  // extension-driver connection is not materialized into the connections
  // store yet (fromProfile → null), so `conn` may be null here; it only
  // enriches the mock branch and the sqlIdent dialect.
  const c = conn.value;

  query.reset();
  // This load's run token (#2033): reset() bumped `generation`, so a newer
  // selection invalidates every await continuation below.
  const gen = query.generation;
  staging.setTarget(null);
  schemaError.value = null;
  fallback.value = null;
  limitTruncated.value = false; // #2040 — this load decides the badge
  loadFailed.value = false; // #2711 F4 — this load decides the retry gate

  if (c?.mock) {
    const demo = findDemoObject(obj.name);
    if (!demo) {
      query.setSnapshot({ columns: [], rows: [] });
      status.setDone(`No mock data for ${obj.name}`);
      return;
    }
    const pks = demo.columns
      .filter((col) => col.name === "id")
      .map((col) => col.name);
    staging.setTarget({
      connectionId: c.id,
      tableName: obj.name,
      schema: obj.schema ?? null,
      // #2109: the demo catalog has no tree id — the mock apply path
      // keeps the connection's main pool.
      objectId: null,
      primaryKeys: pks,
    });
    query.setSnapshot({
      columns: demo.columns.map((col) => col.name),
      rows: demo.rows,
      message: `${demo.rows.length} rows · demo`,
    });
    return;
  }

  query.running = true;
  status.setBusy(`Loading ${obj.name}…`);
  try {
    const { pks, error: schemaErr } = await resolvePrimaryKeys(
      obj.connectionId,
      obj.name,
      obj.objectId,
    );
    if (query.generation !== gen) return; // a newer table took over (#2033)
    schemaError.value = schemaErr;
    // #2403: the describe error was the driver's answer — the fallback
    // triggers as soon as the schema degradation is known, so a failing
    // data query still renders the recommended-methods cards beside the
    // error (loadDriverFallback re-checks the generation token).
    if (schemaErr) void loadDriverFallback(obj, gen);
    staging.setTarget({
      connectionId: obj.connectionId,
      tableName: obj.name,
      schema: obj.schema ?? null,
      // #2109: apply routes through the object's database (a sibling PG
      // database's table must not stage against the main pool).
      objectId: obj.objectId ?? null,
      primaryKeys: pks,
    });
    // #2485: the dialect family now rides from the catalog — the
    // manifest's `family` field for extension drivers, else the driver
    // id itself (built-ins are their own family, so "mysql" stays the
    // literal axis for them). The scan re-runs per load (no cache: an
    // install/uninstall mid-session must not strand a stale family); a
    // failed scan degrades to the driver-id axis — the table still
    // loads, as before.
    const driverId = c?.driver ?? "";
    // `"extensionId" in c` ⇔ the extension variant (#2448) — the union's
    // narrowing marker; built-ins need no catalog lookup.
    const catalog =
      c && "extensionId" in c
        ? await extRegistryScan()
            .then(driverCatalog)
            .catch(() => [] as DriverCatalogEntry[])
        : [];
    if (query.generation !== gen) return; // the scan await let a newer selection in
    const family = dialectFamily(driverId, catalog);
    const ident = (s: string) => sqlIdent(driverId, s, family);
    // #2040: limit + 1 — the extra row is the "capped" signal, trimmed
    // back below before the meta line and the grid render.
    const sql =
      (family === "postgres" || family === "mysql") && obj.schema
        ? `SELECT * FROM ${ident(obj.schema)}.${ident(obj.name)} LIMIT ${
            PREVIEW_LIMIT + 1
          }`
        : `SELECT * FROM ${ident(obj.name)} LIMIT ${PREVIEW_LIMIT + 1}`;
    // #2109: the object id routes the preview to the selected database's
    // pool — without it a sibling-database table would query the
    // connection's own database and fail.
    await dbExecuteQuery(obj.connectionId, sql, query.guardFeed(gen), {
      objectId: obj.objectId ?? null,
    });
    if (query.generation !== gen) return; // stale stream finished late (#2033)
    // #2040: the +1 row means the table holds more — badge the meta line
    // and trim the buffer back to the documented cap.
    if (query.rows.length > PREVIEW_LIMIT) {
      limitTruncated.value = true;
      query.trimRows(PREVIEW_LIMIT);
    }
    status.setDone(
      `${formatCount(query.rowCount, str.row)} · ${formatCount(query.columns.length, str.column)}`,
      { rows: query.rowCount, cols: query.columns.length, durationMs: query.elapsedMs },
    );
  } catch (err) {
    if (query.generation !== gen) return; // stale failure (#2033)
    loadFailed.value = true; // #2711 F4 — the round-trip retries this load
    // #2587: un-mark a row whose tunnel died mid preview-run.
    const death = await connections.surfaceDriverError(
      err,
      obj.connectionId,
    );
    // #2587 review: the liveness await can let a newer selection in —
    // the #2577 precedent re-checks the token BEFORE the stale write.
    if (query.generation !== gen) return;
    status.setError(death);
  } finally {
    if (query.generation === gen) query.running = false;
  }
}

/* #2539: every successful apply bumps the staging store's appliedCount —
   ONE reload surface for both apply paths (toolbar and the palette's
   Ctrl+S, which previously dropped the apply result and kept baseline
   rows). */
watch(
  () => staging.appliedCount,
  () => {
    void loadTableData();
  },
);

/* #2711 F4 — objectTab is NOT a dep: the data↔relations round-trip used
   to re-run the whole load pipeline (query.reset → describe IPC → ext
   scan → preview) on every return to "data". The query store is a
   singleton, so the rows/columns outlive the v-if pane's remount — the
   reload was pure cost. The tab guard stays for a selection that lands
   while the relations tab is showing (selectObject resets the tab, so
   every selection change arrives on "data" anyway). */
watch(
  () =>
    [
      selectedObject.value?.name,
      selectedObject.value?.connectionId,
    ] as const,
  () => {
    if (objectTab.value === "data") void loadTableData();
  },
  { immediate: true },
);

/* #2711 F4 (security review): the round-trip keeps a SUCCESSFUL load's
   rows, but a FAILED one retries on return — otherwise the error is a
   dead end without re-selecting the object. Both failure lanes: the
   local `loadFailed` (promise reject) and `query.error` (the stream's
   `error` event; cleared by every reset()). */
watch(objectTab, (tab) => {
  if (tab === "data" && (loadFailed.value || error.value != null)) {
    void loadTableData();
  }
});
</script>

<template>
  <div
    v-if="selectedObject"
    class="table-view"
    data-testid="table-object-view"
  >
    <header class="chrome q-glass-bar">
      <button type="button" class="back" aria-label="Back" @click="nav.clearObject()">
        <QueryaIcon name="arrowLeft" :size="16" />
      </button>
      <div class="titles">
        <h1>{{ selectedObject.name }}</h1>
        <p class="sub">
          {{ conn?.name }} · {{ selectedObject.kind }}
          <span v-if="conn?.mock" class="badge">demo</span>
        </p>
      </div>
      <QueryaButton
        v-if="canShowDdl"
        variant="secondary"
        size="sm"
        :loading="ddlLoading"
        :disabled="ddlLoading"
        data-testid="object-ddl-button"
        @click="openDdl"
      >
        DDL
      </QueryaButton>
      <div class="strip" role="tablist" aria-label="Table object sections">
        <button
          type="button"
          class="tab"
          role="tab"
          :aria-selected="objectTab === 'data'"
          :class="{ active: objectTab === 'data' }"
          data-testid="object-tab-data"
          @click="nav.objectTab = 'data'"
        >
          Data
        </button>
        <button
          type="button"
          class="tab"
          role="tab"
          :aria-selected="objectTab === 'relations'"
          :class="{ active: objectTab === 'relations' }"
          data-testid="object-tab-relations"
          @click="nav.objectTab = 'relations'"
        >
          Relations
        </button>
      </div>
    </header>

    <div v-if="objectTab === 'data'" class="data-pane">
      <div class="meta">
        <template v-if="running">Loading…</template>
        <template v-else-if="error">{{ error }}</template>
        <template v-else>
          {{ rowCount }} rows
          <template v-if="columns.length"> · {{ columns.length }} cols</template>
          <!-- #2040: the fetch is capped — say so instead of letting the
               count read as the table's total. -->
          <template v-if="limitTruncated">
            ·
            <span
              data-testid="limit-badge"
              :title="`Preview capped at ${PREVIEW_LIMIT} rows — the table may hold more`"
              >LIMIT {{ PREVIEW_LIMIT }}</span
            >
          </template>
        </template>
      </div>
      <div
        v-if="schemaError"
        class="schema-note"
        data-testid="schema-error"
        role="status"
      >
        Schema unavailable · {{ schemaError }}
      </div>
      <section
        v-if="fallbackSections.length"
        class="driver-fallback"
        data-testid="driver-fallback"
        aria-label="Driver detail fallback"
      >
        <div
          v-for="section in fallbackSections"
          :key="section.title"
          class="fallback-card"
        >
          <h2>{{ section.title }}</h2>
          <dl>
            <div
              v-for="([key, value], index) in section.entries"
              :key="`${key}-${index}`"
              class="fallback-row"
            >
              <dt>{{ key }}</dt>
              <dd>{{ formatFallbackValue(value) }}</dd>
            </div>
          </dl>
        </div>
      </section>
      <div v-if="!error && columns.length" class="grid-host">
        <ResultViewPane />
      </div>
      <p v-else-if="!running && !error" class="empty">No rows</p>
    </div>

    <div v-else class="relations" data-testid="object-relations">
      <ErdView
        v-if="conn"
        :connection-id="conn.id"
        :focus="selectedObject.name"
        :focus-schema="selectedObject.schema ?? null"
        :depth="1"
        :mock="!!conn.mock"
        :schema="selectedObject.schema"
        :object-id="selectedObject.objectId ?? null"
        :file-stem="`${selectedObject.name}-erd`"
      />
    </div>

    <DdlDialog
      :open="ddlOpen"
      :title="ddlTitle"
      :ddl="ddlText"
      @close="ddlOpen = false"
    />
  </div>
</template>

<style scoped>
.table-view {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.chrome {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: var(--q-space-2) var(--q-space-3);
  border-bottom: 1px solid var(--q-border-hairline);
  /* Glass chrome (#2626): the material rides `.q-glass-bar` — the scoped
     fill would outrank the class, so it stays off. */
}

.back {
  appearance: none;
  border: 0;
  background: transparent;
  width: var(--q-control-h-sm);
  height: var(--q-control-h-sm);
  border-radius: var(--q-radius-sm);
  color: var(--q-muted-foreground);
  cursor: pointer;
  font-size: 14px;
}

.back:hover {
  background: var(--q-accent);
  color: var(--q-foreground);
}

.titles {
  flex: 1;
  min-width: 0;
}

.titles h1 {
  margin: 0;
  font-size: 14px;
  font-weight: var(--q-weight-title);
}

.sub {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-family: var(--q-font-mono);
}

.badge {
  margin-inline-start: 6px;
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--q-primary) 22%, transparent);
  color: var(--q-primary);
  font-weight: var(--q-weight-bold);
}

.strip {
  display: flex;
  gap: 2px;
}

.tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  font: inherit;
  font-size: 12px;
  font-weight: var(--q-weight-semibold);
  padding: 6px 10px;
  border-radius: var(--q-radius-control);
  cursor: pointer;
}

.tab.active {
  color: var(--q-foreground);
  background: color-mix(in srgb, var(--q-primary) 16%, transparent);
}

.data-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: var(--q-space-2) 10px 10px;
}

.meta {
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-family: var(--q-font-mono);
  margin-bottom: 6px;
}

/* #2403: the non-blocking schema notice + the recommended-methods
 * fallback cards (capabilities/stats/metadata per driver capability). */
.schema-note {
  font-size: 11px;
  font-family: var(--q-font-mono);
  color: var(--q-muted-foreground);
  border-inline-start: 2px solid var(--q-border);
  padding: var(--q-space-1) var(--q-space-2);
  margin-bottom: var(--q-space-2);
}

.driver-fallback {
  display: flex;
  gap: var(--q-space-2);
  overflow-x: auto;
  margin-bottom: var(--q-space-2);
}

.fallback-card {
  flex: 0 0 auto;
  min-width: 180px;
  max-width: 320px;
  max-height: 180px;
  overflow: auto;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-sm);
  padding: 6px 10px;
  background: var(--q-sidebar-bg);
}

.fallback-card h2 {
  margin: 0 0 var(--q-space-1);
  font-size: 10px;
  font-weight: var(--q-weight-bold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--q-muted-foreground);
}

.fallback-row {
  display: flex;
  gap: var(--q-space-2);
  font-size: 11px;
  font-family: var(--q-font-mono);
}

.fallback-row dt {
  color: var(--q-muted-foreground);
  flex: 0 0 auto;
  max-width: 50%;
  overflow-wrap: anywhere;
}

.fallback-row dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.grid-host {
  flex: 1;
  min-height: 0;
}

.relations {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
