<script setup lang="ts">
//! The MQL console (#2091) — Flutter `mongo_query_workspace.dart` parity:
//! a statement editor + Run (Ctrl/Cmd+Enter), the parsed statement executed
//! over the selected collection, the result summary with timing, a
//! Grid/JSON result view, the persisted statement history and the error
//! surface. Parsing is `mqlParser.ts` (Flutter `mql_parser.dart` parity);
//! execution is `mongo_mql_execute` (Flutter `mongo_query_executor.dart`
//! parity). Destructive statements (update / delete / drop) confirm
//! through the shared #2104 store — no second modal here.
import { computed, ref } from "vue";
import { mongoExecuteMql } from "../../api/mongo";
import { useConnectionsStore } from "../../stores/connections";
import { useConfirmStore } from "../../stores/confirm";
import QueryaButtonGroup from "../QueryaButtonGroup.vue";
import SqlEditor from "../SqlEditor.vue";
import { QueryaIcon } from "../icons";
import MongoDocumentsTable from "./MongoDocumentsTable.vue";
import { MqlParseError, parseMql, type MqlCommand } from "./mqlParser";

const props = defineProps<{
  connectionId: string;
  database: string;
  /** `host:port` — the header chip (RedisCliConsole parity). */
  endpoint: string;
  /** The explorer's selected collection — a statement without one falls
   * back to it (Flutter `defaultCollection` parity). */
  defaultCollection: string | null;
}>();
const emit = defineEmits<{ close: [] }>();

const confirmStore = useConfirmStore();
const connections = useConnectionsStore();
const editorRef = ref<InstanceType<typeof SqlEditor> | null>(null);

/** Flutter `initState`'s starter text: the selected collection's find, or
 * the ping command when none is selected. */
const statement = ref(
  props.defaultCollection !== null && props.defaultCollection !== ""
    ? `db.${props.defaultCollection}.find({})`
    : "db.runCommand({ ping: 1 })",
);

type MqlRun = {
  documents: Record<string, unknown>[];
  summary: string;
  elapsedMs: number;
};
const result = ref<MqlRun | null>(null);
const runError = ref<string | null>(null);
const executing = ref(false);

type ResultViewMode = "grid" | "json";
/** The result bar's mode switcher (Flutter `Grid` / `JSON`). */
const RESULT_VIEWS: { label: string; mode: ResultViewMode }[] = [
  { label: "Grid", mode: "grid" },
  { label: "JSON", mode: "json" },
];
const viewMode = ref<ResultViewMode>("grid");

const prettyDocs = computed(() =>
  result.value === null
    ? ""
    : JSON.stringify(result.value.documents, null, 2),
);

/* ─── History ───────────────────────────────────────────────────────────
 *
 * Flutter persists statements in LocalDb and lists the last 30 in a
 * dialog; #2089's Redis console already made per-connection localStorage
 * the house pattern — same slot, an inline panel instead of a dialog. */
const HISTORY_CAP = 50;
const HISTORY_SHOWN = 30;
const historyKey = `mongo_mql_history_${props.connectionId}_${props.database}`;
const history = ref<string[]>([]);
const showHistory = ref(false);

const shownHistory = computed(() =>
  history.value.slice(-HISTORY_SHOWN).reverse(),
);

function loadHistory() {
  try {
    const raw = localStorage.getItem(historyKey);
    if (!raw) return;
    const decoded: unknown = JSON.parse(raw);
    if (Array.isArray(decoded)) {
      history.value = decoded.map((entry) => String(entry));
    }
  } catch {
    // A corrupt slot degrades to empty history — never blocks the console.
  }
}

function recordHistory(raw: string) {
  const last = history.value[history.value.length - 1];
  if (last === raw) return;
  history.value.push(raw);
  if (history.value.length > HISTORY_CAP) {
    history.value = history.value.slice(-HISTORY_CAP);
  }
  try {
    localStorage.setItem(historyKey, JSON.stringify(history.value));
  } catch {
    // Storage full or blocked: history stays in memory for this session.
  }
}

function restoreHistory(item: string) {
  statement.value = item;
  showHistory.value = false;
}

loadHistory();

/* ─── Execution ────────────────────────────────────────────────────── */

/** The runCommand keys and aggregate stages that WRITE — the confirm's
 * coverage, so `db.runCommand({ drop: … })` doesn't take the collection
 * without asking what `db.coll.drop()` asks (#2104). The review's
 * minimum write set: the legacy `findAndModify` family writes like the
 * bulk commands, `applyOps` is a write batch, `convertToCapped` /
 * `dropIndexes` reshape the collection. */
const WRITING_COMMAND_KEYS = new Set([
  "insert",
  "update",
  "delete",
  "drop",
  "dropDatabase",
  "dropIndexes",
  "renameCollection",
  "collMod",
  "create",
  "createIndexes",
  "findAndModify",
  "findAndMove",
  "applyOps",
  "convertToCapped",
]);
const WRITING_STAGES = new Set(["$out", "$merge"]);

/** A pipeline whose stages end in `$out`/`$merge` — the write shapes. */
function pipelineWrites(pipeline: readonly unknown[]): boolean {
  return pipeline.some(
    (stage) =>
      typeof stage === "object" &&
      stage !== null &&
      Object.keys(stage).some((key) => WRITING_STAGES.has(key)),
  );
}

/** Any writing pipeline in a command map — the `{ aggregate: "coll",
 * pipeline: […] }` shape that rides as a command, sibling-key form first,
 * a nested `{ aggregate: { pipeline: […] } }` after. */
function commandCarriesPipelineWrites(
  map: Record<string, unknown>,
): boolean {
  if (Array.isArray(map.pipeline) && pipelineWrites(map.pipeline)) return true;
  return Object.values(map).some(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      Array.isArray((value as { pipeline?: unknown }).pipeline) &&
      pipelineWrites((value as { pipeline: unknown[] }).pipeline),
  );
}

/** The statements that write (#2104's confirm — the update/delete set,
 * plus `drop`: it takes the collection with it; plus the `runCommand` /
 * `$out`-`$merge` shapes that reach the same ground by another door). */
function dangerCopy(
  command: MqlCommand,
): { title: string; message: string } | null {
  const target = command.collection ?? "?";
  switch (command.method) {
    case "updateOne":
    case "updateMany":
      return {
        title: "Destructive MQL statement",
        message: `${command.method}() writes documents in ${target}.`,
      };
    case "deleteOne":
      return {
        title: "Destructive MQL statement",
        message: `deleteOne() removes one document from ${target}.`,
      };
    case "deleteMany":
      return {
        title: "Destructive MQL statement",
        message: `deleteMany() removes every document matching the filter in ${target}.`,
      };
    case "drop":
      return {
        title: "Destructive MQL statement",
        message: `drop() removes the collection ${target} entirely.`,
      };
    case "runCommand": {
      const map = command.commandMap ?? {};
      const writes = Object.keys(map).filter((key) =>
        WRITING_COMMAND_KEYS.has(key),
      );
      // `{ aggregate: "coll", pipeline: […, { $out }] }` rides as a
      // command — its stages confirm like the aggregate method's.
      const stageWrites = writes.length === 0 && commandCarriesPipelineWrites(map);
      if (writes.length === 0 && !stageWrites) return null;
      return {
        title: "Destructive MQL statement",
        message:
          writes.length > 0
            ? `runCommand() carries ${writes.join(", ")} — the command writes.`
            : "runCommand() carries a pipeline ending in $out/$merge — it writes.",
      };
    }
    case "aggregate": {
      if (!pipelineWrites(command.pipeline ?? [])) return null;
      return {
        title: "Destructive MQL statement",
        message:
          "aggregate() ends in $out/$merge — the pipeline writes to a collection.",
      };
    }
    default:
      return null;
  }
}

async function onRun() {
  if (executing.value) return;
  // The editor's selection when there is one (SqlEditor's contract),
  // else the whole statement.
  const raw = (editorRef.value?.getRunnableSql?.() ?? statement.value).trim();
  if (raw === "") {
    // Flutter's empty-query refusal.
    runError.value = "Query cannot be empty";
    result.value = null;
    return;
  }
  executing.value = true;
  runError.value = null;
  showHistory.value = false;
  try {
    const command = parseMql(raw, props.defaultCollection);
    const danger = dangerCopy(command);
    if (danger !== null) {
      // The shared #2104 confirm store — one dialog app-wide.
      const ok = await confirmStore.confirm({
        title: danger.title,
        message: danger.message,
        preview: raw,
        confirmLabel: "Run",
      });
      if (!ok) {
        runError.value = "(cancelled: operation aborted by user)";
        result.value = null;
        return;
      }
    }
    const res = await mongoExecuteMql(
      props.connectionId,
      props.database,
      props.defaultCollection,
      command,
    );
    result.value = {
      documents: res.documents.map((text) => {
        try {
          return JSON.parse(text) as Record<string, unknown>;
        } catch {
          // #2731 (MongoBrowserView's twin): a malformed document rides
          // as its raw text instead of failing the whole run.
          return { raw: text };
        }
      }),
      summary: res.summary,
      elapsedMs: res.elapsedMs,
    };
    viewMode.value = "grid";
    // History rides successful runs — Flutter `_saveHistory` parity.
    recordHistory(raw);
  } catch (err) {
    result.value = null;
    // #2577: a parse error is local; the host error goes through the
    // tunnel-death path — a dead tunnel un-marks the row and replaces the
    // opaque driver message.
    runError.value =
      err instanceof MqlParseError
        ? err.message
        : await connections.surfaceDriverError(err, props.connectionId);
  } finally {
    executing.value = false;
  }
}
</script>

<template>
  <div class="mql-console" data-testid="mongo-mql-console">
    <header class="mql-head">
      <QueryaIcon name="terminal" :size="16" class="head-ico" />
      <span class="head-title">MQL Console</span>
      <span class="head-conn" data-testid="mongo-mql-target">
        {{ database }}<template v-if="endpoint"> · {{ endpoint }}</template>
      </span>
      <span class="head-spacer" />
      <button
        type="button"
        class="btn"
        :class="{ active: showHistory }"
        :aria-pressed="showHistory"
        data-testid="mongo-mql-history-toggle"
        @click="showHistory = !showHistory"
      >
        History
      </button>
      <button type="button" class="btn" data-testid="mongo-mql-close" @click="emit('close')">
        Close Console
      </button>
    </header>

    <div v-if="showHistory" class="history-panel" data-testid="mongo-mql-history">
      <p v-if="shownHistory.length === 0" class="muted">
        No query history recorded yet
      </p>
      <button
        v-for="(item, i) in shownHistory"
        :key="`${i}:${item}`"
        type="button"
        class="history-item"
        data-testid="mongo-mql-history-item"
        @click="restoreHistory(item)"
      >
        {{ item }}
      </button>
    </div>

    <div class="mql-toolbar">
      <button
        type="button"
        class="run"
        data-testid="mongo-mql-run"
        :disabled="executing"
        @click="onRun"
      >
        {{ executing ? "Running…" : "Run" }}
      </button>
      <span class="hint">MQL statement — Ctrl/Cmd+Enter to run</span>
      <span class="head-spacer" />
      <QueryaButtonGroup
        v-if="result !== null"
        :items="RESULT_VIEWS.map((view) => ({
          label: view.label,
          active: viewMode === view.mode,
        }))"
        size="sm"
        aria-label="Result view"
        data-testid="mongo-mql-view-modes"
        @click="viewMode = RESULT_VIEWS[$event].mode"
      />
    </div>

    <div class="editor-pane">
      <SqlEditor
        ref="editorRef"
        v-model="statement"
        :disabled="executing"
        placeholder="db.collection.find({})  (Ctrl/Cmd+Enter to run)"
        aria-label="MQL editor — Ctrl/Cmd+Enter to run"
        @run="onRun"
      />
    </div>

    <section class="result-pane">
      <div v-if="result !== null" class="meta">
        <span class="summary" data-testid="mongo-mql-summary">
          {{ result.summary }}
        </span>
        <span class="chip" data-testid="mongo-mql-elapsed">
          {{ result.elapsedMs }} ms
        </span>
        <span class="chip">
          {{ result.documents.length }} row{{
            result.documents.length === 1 ? "" : "s"
          }}
        </span>
      </div>
      <p v-if="runError !== null" class="err" data-testid="mongo-mql-error">
        {{ runError }}
      </p>
      <MongoDocumentsTable
        v-else-if="result !== null && viewMode === 'grid'"
        :documents="result.documents"
        :actions="false"
      />
      <pre v-else-if="result !== null" class="docs" data-testid="mongo-mql-json">
        {{ prettyDocs }}
      </pre>
      <p v-else class="muted empty">Results appear here after Run.</p>
    </section>
  </div>
</template>

<style scoped>
.mql-console {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  background: var(--q-editor-bg);
  color: var(--q-foreground);
  border: 1px solid var(--q-border);
  border-radius: 10px;
  overflow: hidden;
}

/* Header toolbar — RedisCliConsole's 40px bar (terminal icon, title,
 * target chip, History / Close). */
.mql-head {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 12px;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--q-foreground) 6%, transparent);
  border-bottom: 1px solid var(--q-border-hairline);
}

.head-ico {
  color: var(--q-primary);
}

.head-title {
  font-size: 13px;
  font-weight: 600;
}

.head-conn {
  padding: 2px 6px;
  border-radius: var(--q-radius-sm);
  font-family: var(--q-font-mono);
  font-size: 11px;
  color: var(--q-muted-foreground);
  background: color-mix(in srgb, var(--q-foreground) 10%, transparent);
}

.head-spacer {
  flex: 1;
}

.btn {
  font: inherit;
  font-size: 12px;
  /* Kit secondary glass recipe (#2726): borderless chips join the
     material language of .q-btn--secondary instead of a bare 8% fill. */
  border: 1px solid var(--q-border-hairline);
  border-radius: var(--q-radius-sm);
  padding: 4px 10px;
  cursor: pointer;
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  color: var(--q-foreground);
}

.btn.active {
  background: color-mix(in srgb, var(--q-primary) 15%, transparent);
  color: var(--q-primary);
}

/* The history panel — Flutter's dialog list, inline: the last 30
 * statements, newest first, click restores into the editor. */
.history-panel {
  max-height: 180px;
  overflow: auto;
  padding: 8px 12px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  border-bottom: 1px solid var(--q-border-hairline);
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
}

.history-item {
  font: inherit;
  font-family: var(--q-font-mono);
  font-size: 11px;
  text-align: left;
  border: none;
  border-radius: var(--q-radius-sm);
  padding: 4px 8px;
  cursor: pointer;
  background: transparent;
  color: var(--q-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.history-item:hover {
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
}

.mql-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--q-border-hairline);
}

.run {
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  padding: 4px 12px;
  border-radius: var(--q-radius-sm);
  border: none;
  cursor: pointer;
  background: var(--q-primary);
  color: var(--q-primary-foreground);
}

.run:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.hint {
  font-size: 11px;
  color: var(--q-muted-foreground);
}

/* Flutter's 4/6 editor-over-results split. */
.editor-pane {
  flex: 4;
  min-height: 0;
  display: flex;
}

.editor-pane > * {
  flex: 1;
  min-height: 0;
}

.result-pane {
  flex: 6;
  min-height: 0;
  overflow: auto;
  padding: 8px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-top: 1px solid var(--q-border-hairline);
}

.meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.summary {
  font-size: 12px;
  font-weight: 600;
}

.chip {
  padding: 1px 6px;
  border-radius: var(--q-radius-sm);
  font-family: var(--q-font-mono);
  font-size: 10px;
  color: var(--q-muted-foreground);
  background: color-mix(in srgb, var(--q-foreground) 10%, transparent);
}

.err {
  margin: 0;
  color: var(--q-danger);
  font-size: 12px;
}

.docs {
  margin: 0;
  padding: 8px;
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border);
  background: color-mix(in srgb, var(--q-surface) 88%, var(--q-muted) 12%);
  font-family: var(--q-font-mono);
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
}

.muted {
  margin: 0;
  font-size: 12px;
  color: color-mix(in srgb, var(--q-foreground) 55%, transparent);
}

.empty {
  padding: 12px 0;
}
</style>