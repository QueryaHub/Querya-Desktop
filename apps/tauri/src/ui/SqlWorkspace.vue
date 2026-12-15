<script lang="ts">
/* Module scope on purpose: the tab that last owned the singleton result
   surface must survive remounts (#2470 review). The store instance is
   tracked with it — a fresh pinia cannot carry the old owner's bleed, so
   it adopts its own surface instead of wiping it. */
let surfaceOwnerStore: object | null = null;
let surfaceOwnerTabId: string | null = null;
</script>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useWorkspaceStore, type SurfaceSnapshot } from "../stores/workspace";
import { useQueryResultStore } from "../stores/queryResult";
import { useGridStagingStore } from "../stores/gridStaging";
import { useShellNavStore } from "../stores/shellNav";
import { useShellStatusStore } from "../stores/shellStatus";
import { useConnectionsStore } from "../stores/connections";
import SqlEditor, { type SqlRunMode } from "./SqlEditor.vue";
import ResultViewPane from "./ResultViewPane.vue";
import SqlQueryHistoryDialog from "./SqlQueryHistoryDialog.vue";
import { splitStatements, statementAt } from "./sqlStatementSplitter";

const workspace = useWorkspaceStore();
const query = useQueryResultStore();
const connections = useConnectionsStore();
const nav = useShellNavStore();
const { activeTab } = storeToRefs(workspace);
const { columns, running, error, rowCount, elapsedMs, truncated, affectedRows } =
  storeToRefs(query);

const hasLiveConnection = computed(() => {
  const id = nav.selectedConnectionId;
  if (!id) return false;
  const c = connections.byId.get(id);
  // #2462: a disconnected row stays selected — Run must not stay enabled
  // over a dead session (the first click fell into not_found/disconnected).
  return !!c && !c.mock && c.connected;
});

const editorRef = ref<InstanceType<typeof SqlEditor> | null>(null);

const sql = computed({
  get: () => {
    const id = activeTab.value?.id;
    return id ? workspace.sqlFor(id) : "";
  },
  set: (v: string) => {
    const id = activeTab.value?.id;
    if (id) workspace.setSql(id, v);
  },
});

watch(
  () => activeTab.value?.id,
  (id) => {
    if (id && activeTab.value?.kind === "sql") {
      workspace.ensureSql(id);
    }
  },
  { immediate: true },
);

/* #2077: the Flutter execute modes (generic_sql_workspace.dart's
   `execute`/`_runSpans`). Ctrl/Cmd+Enter runs the statement under the caret
   (or the selection); the Run button / F5 / Ctrl+Shift+Enter run the whole
   scope statement by statement, stopping at the first error. The selection
   is split like any other text — the Dart "selection as one span" quirk
   would hand a multi-statement selection to a driver that cannot prepare
   it, and the split version reports the same k-of-n error. */
async function onRun(mode: SqlRunMode = "script") {
  // #2462: Ctrl/Cmd+Enter bypasses the disabled button — same gate.
  if (running.value || !hasLiveConnection.value) return;
  const id = nav.selectedConnectionId;
  const conn = id ? connections.byId.get(id) : null;
  // The splitter's quote-escape rule follows the dialect (Flutter passes
  // `dialect.backslashEscapesQuotes`).
  const backslashEscapes = conn?.driver === "mysql";
  const scope = editorRef.value?.getRunScope();
  const text = scope?.text ?? sql.value;
  const selected = scope?.selected ?? false;
  const from = selected && scope ? scope.from : 0;
  const scopeText = selected && scope ? text.slice(from, scope.to) : text;
  const caret = selected && scope ? from : (scope?.caret ?? scopeText.length);

  let spans = splitStatements(scopeText, backslashEscapes);
  if (mode === "statement") {
    const at = statementAt(spans, caret - from);
    spans = at ? [at] : [];
  }
  if (spans.length === 0) {
    // Say so: a silent Run on an empty editor reads as a broken button
    // (the Flutter "Nothing to run").
    useShellStatusStore().setDone("Nothing to run");
    return;
  }
  // Flutter's failure line counts newlines in the WHOLE text up to the
  // statement's document offset — the selection's spans are scope-relative.
  const statements = spans.map((s) => {
    const at = from + s.start;
    let line = 1;
    for (let i = 0; i < at; i++) if (text.charCodeAt(i) === 0x0a) line++;
    return { sql: scopeText.slice(s.start, s.end), line, offset: at };
  });
  if (statements.length === 1) {
    await query.run(statements[0].sql);
    return;
  }
  // #2078: the failed statement's offset comes back from the store — the
  // Flutter workspace collapses the caret onto it (generic_sql_workspace's
  // `selection = collapsed(offset: at)`).
  const failedAt = await query.runScript(statements, text);
  // #2078: the offset indexes the RUN-START document — a tab swapped or
  // edited mid-run would misplace the caret, so reveal only on a match.
  if (failedAt != null && editorRef.value?.getRunScope().text === text) {
    editorRef.value.reveal(failedAt);
  }
}

/* #2036: the cancel control — the store sets the backend cancel flag and
   the run's catch maps the driver's interruption error to "Cancelled". */
function onCancel() {
  void query.cancel();
}

/* #2080: the Flutter toolbar's format button (disabled while running) +
   the editor's Shift+Alt+F emit, both routed through the store action. */
async function onFormat() {
  if (running.value) return;
  const id = nav.selectedConnectionId;
  const conn = id ? (connections.byId.get(id) ?? null) : null;
  await workspace.formatActiveSql(conn);
}

const hasGrid = computed(() => columns.value.length > 0);

/* #2081: Ctrl/Cmd+H opens the query history dialog; choosing a row inserts
   its SQL into the active editor (the Flutter dialog's primary action). */
const historyOpen = ref(false);
function onHistory() {
  if (hasLiveConnection.value) historyOpen.value = true;
}
function onHistorySelect(text: string) {
  sql.value = text;
  historyOpen.value = false;
}

/* #2510: the Flutter `onOpenInNewTab` wiring (generic_sql_workspace.dart:877,
   `addNewTab(initialSql:)` parity) — the entry's SQL opens in a fresh tab. */
function onHistoryOpenInNewTab(text: string) {
  workspace.addTab({ initialSql: text });
  historyOpen.value = false;
}

/* C63: the result pane unmounted on every re-run (columns clear while the
   query runs), resetting the Grid/Charts choice and flashing the empty
   placeholder. Once a query has produced a grid, the pane stays mounted. */
const everHadGrid = ref(hasGrid.value);
/* One predicate for the pane, its meta bar and the placeholder — they
   must never disagree about whether a result surface exists (#2251 review). */
const showPane = computed(() => hasGrid.value || everHadGrid.value);
watch(hasGrid, (v) => {
  if (v) everHadGrid.value = true;
});
/* A different connection is a different source: the preservation latch
   belongs to the old one (#2247 review). */
watch(
  () => nav.selectedConnectionId,
  () => {
    everHadGrid.value = hasGrid.value;
  },
);

/* #2470: the result surface (queryResult + gridStaging + shellStatus) is a
   singleton — a tab switch hands it to the new tab: the previous tab's grid,
   staged edits and status leave the store and the new tab starts on a clean
   pane. An in-flight run's events die on the generation bump inside reset()
   (#2033's guard).

   #2550: the LIFETIME half — the leaving tab's surface is frozen into the
   workspace store's preservation registry, so switching back restores it
   (grid, staged edits, status) instead of resetting; a tab close drops the
   frozen surface (closeTab). A never-visited tab still starts clean. */

/* #2470 review: the handoff must ALSO cover a tab change that happened
   while this component was UNMOUNTED (the palette's tab commands run from
   any home tab) — the owner memory lives in the module-scope <script>
   block (script-setup declarations are per-instance) so it survives the
   remount gap. The first mount ADOPTS the active tab without resetting:
   the store may legitimately carry a table view's snapshot. */
function takeSurfaceSnapshot(): SurfaceSnapshot {
  return {
    connectionId: nav.selectedConnectionId,
    query: query.takeSurface(),
    staging: useGridStagingStore().takeSurface(),
    // Spread: the store's `status` ref is deep — freeze a raw copy.
    status: { ...useShellStatusStore().status },
  };
}

function restoreSurfaceSnapshot(snap: SurfaceSnapshot) {
  useGridStagingStore().restoreSurface(snap.staging);
  query.restoreSurface(snap.query);
  useShellStatusStore().status = snap.status;
}

function handoffSurface() {
  const prevId = surfaceOwnerTabId;
  const nextId = activeTab.value?.id ?? null;
  // #2550: freeze the leaving tab's surface BEFORE the incoming tab's
  // state takes over the singleton stores. A closed owner's surface dies
  // with the tab — closeTab already dropped it, the guard stops the
  // handoff from re-preserving the departing id (security review).
  if (
    prevId != null &&
    prevId !== nextId &&
    surfaceOwnerStore === query &&
    workspace.tabs.some((t) => t.id === prevId)
  ) {
    workspace.preserveSurface(prevId, takeSurfaceSnapshot());
  }
  surfaceOwnerStore = query;
  surfaceOwnerTabId = nextId;
  const snap = nextId != null ? workspace.surfaceFor(nextId) : undefined;
  // #2550 review: a preserved surface belongs to the connection it ran
  // on (#2247's latch axis) — a stale one resets like an unvisited tab.
  if (snap && snap.connectionId === nav.selectedConnectionId) {
    restoreSurfaceSnapshot(snap);
  } else {
    if (snap != null && nextId != null) workspace.dropSurface(nextId);
    query.reset();
    useShellStatusStore().clear();
  }
  everHadGrid.value = hasGrid.value;
}

watch(() => activeTab.value?.id, () => handoffSurface());

onMounted(() => {
  const id = activeTab.value?.id ?? null;
  // A store we have never owned cannot carry a previous tab's bleed —
  // adopt it instead of resetting a legitimately seeded surface (a fresh
  // pinia in tests; a genuine remount of the same workspace hits the
  // id check below).
  if (surfaceOwnerStore !== query) {
    surfaceOwnerStore = query;
    surfaceOwnerTabId = id;
    return;
  }
  if (surfaceOwnerTabId !== id) handoffSurface();
});

// Flutter `_resultStatus` (generic_sql_workspace.dart): the capped result
// announces itself as "Showing first N row(s) (result capped)." — the bar
// renders it at 14px w600 (`.small().semiBold()`), not as an 11px "truncated"
// chip (#2064).
const resultSummary = computed(() =>
  truncated.value
    ? `Showing first ${rowCount.value} row(s) (result capped).`
    : `${rowCount.value} rows`,
);
</script>

<template>
  <div class="sql-workspace" data-testid="sql-workspace">
    <div class="toolbar q-glass-bar">
      <button
        type="button"
        class="run"
        data-testid="sql-run"
        :disabled="running || !hasLiveConnection"
        @click="onRun()"
      >
        {{ running ? "Running…" : "Run" }}
      </button>
      <!-- #2036: the cancel control while the query streams. -->
      <button
        v-if="running"
        type="button"
        class="cancel"
        data-testid="sql-cancel"
        @click="onCancel"
      >
        Cancel
      </button>
      <button
        type="button"
        class="format"
        data-testid="sql-format"
        title="Format (Shift+Alt+F)"
        :disabled="running"
        @click="onFormat"
      >
        Format
      </button>
      <span class="hint">
        Editor session is kept while you browse tables · Ctrl/Cmd+Enter runs
        a statement · F5 runs the script
      </span>
      <span v-if="!hasLiveConnection" class="warn">
        Live SQLite required for Run (Demo uses table Data view)
      </span>
    </div>
    <div class="editor-pane">
      <SqlEditor
        ref="editorRef"
        v-model="sql"
        :disabled="running"
        @run="onRun"
        @format="onFormat"
        @history="onHistory"
      />
      <SqlQueryHistoryDialog
        :open="historyOpen"
        :connection-id="nav.selectedConnectionId"
        :current-sql="sql"
        @select="onHistorySelect"
        @open-in-new-tab="onHistoryOpenInNewTab"
        @close="historyOpen = false"
      />
    </div>
    <div class="result-pane" data-testid="sql-result-preview">
      <!-- C80: the error paragraph below owns the message; the meta bar
           no longer repeats it in 11px mono. -->
      <div class="meta" v-if="showPane || affectedRows != null">
        <template v-if="hasGrid">
          <span class="summary">{{ resultSummary }}</span>
          <template v-if="elapsedMs != null"> · {{ elapsedMs }} ms</template>
        </template>
        <template v-else-if="affectedRows != null">
          {{ affectedRows }} rows affected
          <template v-if="elapsedMs != null"> · {{ elapsedMs }} ms</template>
        </template>
      </div>
      <p v-if="error" class="error">{{ error }}</p>
      <!-- The gate preserves the pane across re-runs AND across errors:
           only a workspace that never produced a grid shows the
           placeholder (#2247 review). -->
      <div v-if="showPane" class="grid-host">
        <ResultViewPane />
      </div>
      <p v-if="!showPane" class="empty">
        Results appear here after Run.
      </p>
    </div>
  </div>
</template>

<style scoped>
.sql-workspace {
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-rows: auto minmax(140px, 42%) minmax(120px, 1fr);
  gap: 0;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 10px;
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  /* Glass chrome (#2612 wave 1) — material rides `.q-glass-bar`. */
}

.run {
  appearance: none;
  height: var(--q-control-h-sm);
  padding: 0 12px;
  border: 0;
  border-radius: var(--q-radius-control);
  background: var(--q-primary);
  color: var(--q-primary-foreground);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.run:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.format {
  appearance: none;
  height: var(--q-control-h-sm);
  padding: 0 12px;
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  border-radius: var(--q-radius-control);
  background: var(--q-surface);
  color: var(--q-foreground);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.format:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* #2036: the secondary cancel control — the Format button's shape. */
.cancel {
  appearance: none;
  height: var(--q-control-h-sm);
  padding: 0 12px;
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  border-radius: var(--q-radius-control);
  background: var(--q-surface);
  color: var(--q-foreground);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.hint {
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.warn {
  font-size: 11px;
  color: var(--q-danger, #c44);
  margin-left: auto;
}

.editor-pane {
  min-height: 0;
  padding: 8px 10px 0;
}

.result-pane {
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 8px 10px 10px;
  border-top: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
}

.meta {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--q-muted-foreground);
  margin-bottom: 6px;
  font-family: var(--q-font-mono);
}

/* Flutter results-bar summary: `.small().semiBold()` — 14px w600, with the
 * elapsed readout staying the small mono chip (#2064). */
.meta .summary {
  font-size: 14px;
  font-weight: 600;
  color: var(--q-foreground);
}

.grid-host {
  flex: 1;
  min-height: 0;
}

.empty,
.error {
  margin: 12px 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.error {
  color: var(--q-danger, #c44);
}
</style>
