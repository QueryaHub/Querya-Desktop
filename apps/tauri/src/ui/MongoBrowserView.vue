<script setup lang="ts">
//! The Mongo workspace shell: a database/collection picker, a filter +
//! skip/limit pager and the three document views (table / tree / JSON) with
//! insert, edit and delete over them (#2090, Flutter `mongo_documents_view.dart`
//! parity), plus the MQL console (#2091, Flutter `mongo_query_workspace.dart`
//! parity) behind the toolbar toggle. The views themselves live in `./mongo/`.
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import {
  mongoCollectionStats,
  mongoCountDocuments,
  mongoCreateCollection,
  mongoDeleteDocument,
  mongoDropCollection,
  mongoFind,
  mongoInsertDocument,
  mongoListCollections,
  mongoListDatabases,
  mongoReplaceDocument,
  type MongoCollectionStat,
  type MongoFindResult,
} from "../api/mongo";
import { useShellNavStore } from "../stores/shellNav";
import { useConnectionsStore } from "../stores/connections";
import ConfirmDialog from "./ConfirmDialog.vue";
import QueryaButton from "./QueryaButton.vue";
import QueryaButtonGroup from "./QueryaButtonGroup.vue";
import MongoDocumentDialog from "./mongo/MongoDocumentDialog.vue";
import MongoDocumentsTable from "./mongo/MongoDocumentsTable.vue";
import MongoDocumentsTree from "./mongo/MongoDocumentsTree.vue";
import MongoIndexesPanel from "./mongo/MongoIndexesPanel.vue";
import { mongoCellText } from "./mongo/mongoValueDisplay";

/** #2091: async — the console drags the CodeMirror editor along, and the
 * explorer must not pay for it until the toggle is pressed. */
const MongoMqlConsole = defineAsyncComponent(
  () => import("./mongo/MongoMqlConsole.vue"),
);

const nav = useShellNavStore();
const connections = useConnectionsStore();
const { selectedConnectionId } = storeToRefs(nav);

/** #2091: the console body swap (RedisBrowserView's showCli pattern). The
 * key mirrors Flutter's `ValueKey('mql_<db>_<coll>')`: a collection switch
 * remounts the console, so its starter text follows the selection. */
const showConsole = ref(false);
/** `host:port` — the console's header chip (connLabel parity). The
 * extension variant's open driver id defeats literal narrowing — the
 * `in` exclusion restores it (#2448). */
const endpointLabel = computed(() => {
  const id = selectedConnectionId.value;
  const conn = id ? connections.byId.get(id) : undefined;
  return conn && !("extensionId" in conn) && conn.driver === "mongo"
    ? `${conn.host}:${conn.port}`
    : "";
});

type ViewMode = "table" | "tree" | "json" | "indexes";
const VIEW_MODES: { label: string; mode: ViewMode }[] = [
  { label: "Table", mode: "table" },
  { label: "Tree", mode: "tree" },
  { label: "JSON", mode: "json" },
  { label: "Indexes", mode: "indexes" },
];
/** The empty draft of the Add-Document dialog (Flutter
 * `kDefaultDraftMongoDocument` parity). */
const EMPTY_DOCUMENT = "{\n  \n}";

const databases = ref<string[]>([]);
const collections = ref<string[]>([]);
/** #2092: per-collection doc counts and sizes — keyed by name, a missing
 * entry (or null count) renders as "—" like Flutter's collStats fallback. */
const collStats = ref<Record<string, MongoCollectionStat>>({});
/** #2092: the tree's create-row draft and the drop confirm's target. */
const newCollection = ref("");
const collToDelete = ref<string | null>(null);
const selectedDb = ref<string>("");
const selectedColl = ref<string | null>(null);
const filterJson = ref("{}");
const limit = ref(50);
const skip = ref(0);
const total = ref<number | null>(null);
const result = ref<MongoFindResult | null>(null);
const viewMode = ref<ViewMode>("table");
const loadingDbs = ref(false);
const loadingCols = ref(false);
const loadingDocs = ref(false);
const error = ref<string | null>(null);

/** The insert/edit dialog's state. `editing` null means an insert; otherwise
 * it is the SNAPSHOT taken when the editor opened — the document's own
 * Extended-JSON text plus the filter that addresses it. Indexing the page at
 * save time would let a refresh underneath retarget the write. */
type EditSnapshot = { text: string; filter: string | null };
const dialog = ref<{ open: boolean; editing: EditSnapshot | null }>({
  open: false,
  editing: null,
});
/** A failed write keeps the dialog open with the error inside it. */
const dialogError = ref<string | null>(null);
/** The delete confirm's SNAPSHOT (the filter addressing the document and
 * the label its preview shows) — taken on the row click, like the editor's. */
const deleteTarget = ref<{ filter: string; label: string } | null>(null);

/** The page's documents, parsed once from the Extended-JSON text the server
 * wrote (#2090): the views read the parsed values, the editor the text. */
const documents = computed<Record<string, unknown>[]>(() =>
  (result.value?.documents ?? []).map((raw) =>
    JSON.parse(raw) as Record<string, unknown>,
  ),
);

/** The JSON view: the page as one Extended-JSON array, pretty-printed —
 * Flutter `mongoDocumentsToEjson` parity. */
const prettyDocs = computed(() => JSON.stringify(documents.value, null, 2));

const currentPage = computed(() => Math.floor(skip.value / limit.value) + 1);
const totalPages = computed(() =>
  total.value === null ? null : Math.max(1, Math.ceil(total.value / limit.value)),
);
const canPrev = computed(() => skip.value > 0);
const canNext = computed(
  () =>
    total.value === null
      ? documents.value.length >= limit.value
      : skip.value + limit.value < total.value,
);
const firstShown = computed(() =>
  documents.value.length === 0 ? skip.value : skip.value + 1,
);
const lastShown = computed(() => skip.value + documents.value.length);

const dialogTitle = computed(() =>
  dialog.value.editing === null ? "Add document" : "Edit document",
);
const dialogHint = computed(() =>
  dialog.value.editing === null
    ? `Insert a new document into ${selectedDb.value}.${selectedColl.value}.`
    : `Replace this document in ${selectedDb.value}.${selectedColl.value}.`,
);
/** The editor pre-fills from the server's own Extended-JSON text — a JS
 * round-trip would re-type an int64 and drop a long's low digits. */
const dialogText = computed(
  () => dialog.value.editing?.text ?? EMPTY_DOCUMENT,
);

/** The delete confirm's command preview (Flutter
 * `confirmDestructiveMongoAction` parity). */
const deletePreview = computed(
  () =>
    `db.${selectedColl.value ?? ""}.deleteOne({ _id: ${deleteTarget.value?.label ?? ""} })`,
);

/* C45/#2461: the db and collection loads race when the connection
   switches fast — a slow `mongoListDatabases` for A resolving after a
   fast run for B painted A's list under B's connect. Each load keeps a
   generation token and drops the stragglers (PgObjectView's loadGen
   pattern). */
let dbGen = 0;
let collGen = 0;

async function loadDatabases() {
  /* The token goes FIRST (PgObjectView's load) — an early-returning
     switch (a non-mongo connection) still supersedes the run in flight,
     and that run's gated finally must not leave the busy flag stuck. */
  const gen = ++dbGen;
  const id = selectedConnectionId.value;
  if (!id) {
    loadingDbs.value = false;
    return;
  }
  const conn = connections.byId.get(id);
  // The extension variant's open driver id defeats literal narrowing —
  // the `in` exclusion restores it (#2448).
  if (!conn || "extensionId" in conn || conn.driver !== "mongo") {
    loadingDbs.value = false;
    return;
  }

  /* The db switch supersedes any find in flight (#2249 review). */
  findGen++;
  loadingDbs.value = true;
  error.value = null;
  try {
    const names = await mongoListDatabases(id);
    if (gen !== dbGen) return;
    databases.value = names.filter((n) => !n.startsWith("system.")).sort();
    const preferred = conn.database?.trim();
    selectedDb.value =
      preferred && databases.value.includes(preferred)
        ? preferred
        : (databases.value[0] ?? preferred ?? "");
    await loadCollections();
  } catch (err) {
    // #2577: a dead tunnel un-marks the row and its error replaces the
    // opaque driver message; the liveness await can be superseded by a
    // switch, so the generation re-checks before painting.
    const msg = await connections.surfaceDriverError(err, id);
    if (gen !== dbGen) return;
    error.value = msg;
    databases.value = [];
    collections.value = [];
  } finally {
    if (gen === dbGen) loadingDbs.value = false;
  }
}

async function loadCollections() {
  const gen = ++collGen;
  const id = selectedConnectionId.value;
  if (!id || !selectedDb.value) {
    collections.value = [];
    collStats.value = {};
    loadingCols.value = false;
    return;
  }
  /* Same for the collection reset — a stale find must not paint the
     new collection's header (#2249 review). */
  findGen++;
  loadingCols.value = true;
  error.value = null;
  selectedColl.value = null;
  result.value = null;
  total.value = null;
  skip.value = 0;
  try {
    const names = await mongoListCollections(id, selectedDb.value);
    // The gen AND the connection identity: a switch to a connection whose
    // loadDatabases early-returns never bumps collGen, so the id check is
    // what drops the old connection's straggler (#2461 review).
    if (gen !== collGen || id !== selectedConnectionId.value) return;
    collections.value = names.sort();
    // #2092: the counts ride a second, non-blocking call — the tree lists
    // names first and fills the count column when collStats lands.
    statsGen++;
    void loadCollStats(id, statsGen);
  } catch (err) {
    const msg = await connections.surfaceDriverError(err, id);
    if (gen !== collGen || id !== selectedConnectionId.value) return;
    error.value = msg;
    collections.value = [];
    collStats.value = {};
  } finally {
    if (gen === collGen) loadingCols.value = false;
  }
}

async function loadCollStats(id: string, gen: number) {
  // C45 pattern: the db switch supersedes stats in flight — a stale
  // answer must not paint the new database's counts.
  try {
    const stats = await mongoCollectionStats(id, selectedDb.value);
    if (gen !== statsGen) return;
    collStats.value = Object.fromEntries(stats.map((s) => [s.name, s]));
  } catch {
    // A failed stats call only blanks the count column — the list stays.
    if (gen === statsGen) collStats.value = {};
  }
}

/* ── Tree create / drop / refresh (#2092) ────────────────────────── */

async function createCollection() {
  const id = selectedConnectionId.value;
  const name = newCollection.value.trim();
  if (!id || !selectedDb.value || !name) return;
  error.value = null;
  try {
    await mongoCreateCollection(id, selectedDb.value, name);
  } catch (err) {
    error.value = await connections.surfaceDriverError(err, id);
    return;
  }
  newCollection.value = "";
  await loadCollections();
}

function requestDropCollection(name: string) {
  collToDelete.value = name;
}

const dropCollPreview = computed(
  () => `db.${collToDelete.value ?? ""}.drop()`,
);

async function confirmDropCollection() {
  const id = selectedConnectionId.value;
  const name = collToDelete.value;
  collToDelete.value = null;
  if (!id || !selectedDb.value || !name) return;
  try {
    await mongoDropCollection(id, selectedDb.value, name);
  } catch (err) {
    error.value = await connections.surfaceDriverError(err, id);
    return;
  }
  await loadCollections();
}

/** The count cell — "—" until (or unless) collStats lands for the row. */
function collCount(name: string): string {
  const stat = collStats.value[name];
  return stat?.count === null || stat?.count === undefined ? "—" : String(stat.count);
}

async function selectCollection(name: string) {
  selectedColl.value = name;
  skip.value = 0;
  await runFind();
}

/* C45: a find in flight when the collection changes must not paint the
   new collection's name with the old collection's documents. */
let findGen = 0;
/* #2092: the same guard for collStats — a db switch supersedes stats
   in flight (loadCollections bumps the generation). */
let statsGen = 0;

/** #2090: the filter actually sent — a blank `{}` means "no filter". */
function activeFilter(): string | null {
  const raw = filterJson.value.trim();
  return raw && raw !== "{}" ? raw : null;
}

async function runFind() {
  const id = selectedConnectionId.value;
  if (!id || !selectedDb.value || !selectedColl.value) return;

  // C46: an emptied Limit box used to reach serde as "" — bound it here
  // so the error reads like the form, not like the wire.
  const limitN = Number(limit.value);
  if (!Number.isInteger(limitN) || limitN < 1 || limitN > 1000) {
    error.value = "Limit must be a whole number between 1 and 1000.";
    result.value = null;
    return;
  }

  const gen = ++findGen;
  const filter = activeFilter();
  loadingDocs.value = true;
  error.value = null;
  try {
    const res = await mongoFind(id, {
      database: selectedDb.value,
      collection: selectedColl.value,
      filterJson: filter,
      limit: limitN,
      skip: skip.value,
    });
    if (gen !== findGen) return;
    result.value = res;
    // The count is a second round trip and never blocks the page (#2090):
    // the pager keeps its "N+" reading until it lands.
    void loadTotal(filter, gen);
  } catch (err) {
    const msg = await connections.surfaceDriverError(err, id);
    if (gen !== findGen) return;
    result.value = null;
    error.value = msg;
  } finally {
    if (gen === findGen) loadingDocs.value = false;
  }
}

async function loadTotal(filter: string | null, gen: number) {
  const id = selectedConnectionId.value;
  if (!id || !selectedDb.value || !selectedColl.value) return;
  try {
    const count = await mongoCountDocuments(
      id,
      selectedDb.value,
      selectedColl.value,
      filter,
    );
    if (gen !== findGen) return;
    total.value = count;
  } catch {
    // A stale count must not clear the total of a newer find.
    if (gen === findGen) total.value = null;
  }
}

function goNextPage() {
  if (!canNext.value) return;
  skip.value += Number(limit.value) || 1;
  void runFind();
}

function goPrevPage() {
  if (!canPrev.value) return;
  skip.value = Math.max(0, skip.value - (Number(limit.value) || 1));
  void runFind();
}

function applyFilter() {
  skip.value = 0;
  void runFind();
}

function clearFilter() {
  filterJson.value = "{}";
  skip.value = 0;
  void runFind();
}

/* ── CRUD (#2090) ─────────────────────────────────────────────────── */

function openInsert() {
  dialogError.value = null;
  dialog.value = { open: true, editing: null };
}

function openEdit(index: number) {
  const text = result.value?.documents[index];
  if (text === undefined) return;
  const doc = documents.value[index];
  dialogError.value = null;
  dialog.value = {
    open: true,
    editing: {
      text,
      // Keyed by the document's own `_id` — an empty filter would replace
      // an arbitrary document (the views hide the action without one).
      filter: doc?._id === undefined ? null : JSON.stringify({ _id: doc._id }),
    },
  };
}

async function saveDocument(text: string) {
  const id = selectedConnectionId.value;
  const editing = dialog.value.editing;
  if (!id || !selectedDb.value || !selectedColl.value) return;
  dialogError.value = null;
  try {
    if (editing === null) {
      await mongoInsertDocument(id, selectedDb.value, selectedColl.value, text);
    } else {
      const matched = await mongoReplaceDocument(
        id,
        selectedDb.value,
        selectedColl.value,
        text,
        editing.filter,
      );
      // Nothing matched: the document was deleted (or edited elsewhere)
      // while this dialog was open.
      if (matched === 0) {
        dialogError.value =
          "No document matched — it may have been deleted since you opened this";
        return;
      }
    }
  } catch (err) {
    // The dialog stays open: the typed text survives a failed write.
    dialogError.value = await connections.surfaceDriverError(err, id);
    return;
  }
  dialog.value = { open: false, editing: null };
  await runFind();
}

function requestDelete(index: number) {
  const doc = documents.value[index];
  if (!doc) return;
  deleteTarget.value = {
    filter: JSON.stringify({ _id: doc._id }),
    label: mongoCellText(doc._id),
  };
}

async function confirmDelete() {
  const id = selectedConnectionId.value;
  const target = deleteTarget.value;
  deleteTarget.value = null;
  if (!id || !selectedDb.value || !selectedColl.value || !target) return;
  try {
    const deleted = await mongoDeleteDocument(
      id,
      selectedDb.value,
      selectedColl.value,
      target.filter,
    );
    if (deleted === 0) {
      error.value = "No document matched — the page may have changed";
      return;
    }
  } catch (err) {
    error.value = await connections.surfaceDriverError(err, id);
    return;
  }
  // A delete on the last row leaves an empty page — step back one page so
  // the user lands on documents instead of a blank pane.
  if (documents.value.length === 1 && skip.value > 0) {
    skip.value = Math.max(0, skip.value - (Number(limit.value) || 1));
  }
  await runFind();
}

watch(
  selectedConnectionId,
  () => {
    void loadDatabases();
  },
  { immediate: true },
);
</script>

<template>
  <div class="mongo-browser" data-testid="mongo-browser">
    <aside class="side">
      <label class="field">
        <span>Database</span>
        <select
          v-model="selectedDb"
          data-testid="mongo-db-select"
          :disabled="loadingDbs || databases.length === 0"
          @change="loadCollections"
        >
          <option v-for="db in databases" :key="db" :value="db">
            {{ db }}
          </option>
        </select>
      </label>
      <div class="cols-head">
        <button
          type="button"
          class="refresh"
          data-testid="mongo-refresh-collections"
          title="Refresh collections"
          @click="loadCollections"
        >
          ⟳
        </button>
      </div>
      <p v-if="loadingCols" class="muted">Loading collections…</p>
      <ul class="cols" data-testid="mongo-collection-list">
        <li v-for="c in collections" :key="c" class="coll-row">
          <button
            type="button"
            class="col"
            :class="{ active: selectedColl === c }"
            :data-testid="`mongo-coll-${c}`"
            @click="selectCollection(c)"
          >
            <span class="coll-name">{{ c }}</span>
            <span class="coll-count" :data-testid="`mongo-coll-count-${c}`">
              {{ collCount(c) }}
            </span>
          </button>
          <button
            type="button"
            class="coll-drop"
            :data-testid="`mongo-coll-drop-${c}`"
            title="Drop collection"
            @click="requestDropCollection(c)"
          >
            ×
          </button>
        </li>
      </ul>
      <p v-if="!loadingCols && collections.length === 0" class="muted">
        No collections
      </p>
      <form class="new-coll" data-testid="mongo-new-collection-form" @submit.prevent="createCollection">
        <input
          v-model="newCollection"
          type="text"
          spellcheck="false"
          placeholder="New collection…"
          data-testid="mongo-new-collection"
        />
        <button
          type="submit"
          class="create-coll"
          data-testid="mongo-create-collection"
          :disabled="!newCollection.trim()"
        >
          Create
        </button>
      </form>
    </aside>

    <section class="main">
      <!-- #2091: the console body swap — the sidebar keeps working, so
           the collection picker retargets a remounted console. -->
      <div v-if="showConsole" class="console-host" data-testid="mongo-mql-host">
        <MongoMqlConsole
          :key="`${selectedConnectionId}:${selectedDb}:${selectedColl}`"
          :connection-id="selectedConnectionId ?? ''"
          :database="selectedDb"
          :endpoint="endpointLabel"
          :default-collection="selectedColl"
          @close="showConsole = false"
        />
      </div>
      <template v-else>
      <header class="toolbar">
        <h2 data-testid="mongo-selected-coll">
          {{ selectedColl ?? "Select a collection" }}
        </h2>
        <label class="field inline">
          <span>Filter</span>
          <input
            v-model="filterJson"
            type="text"
            data-testid="mongo-filter"
            spellcheck="false"
            placeholder="{}"
            @keydown.enter="applyFilter"
          />
        </label>
        <label class="field inline narrow">
          <span>Limit</span>
          <input
            v-model.number="limit"
            type="number"
            min="1"
            max="1000"
            data-testid="mongo-limit"
          />
        </label>
        <button
          type="button"
          class="run"
          data-testid="mongo-find"
          :disabled="!selectedColl || loadingDocs"
          @click="applyFilter"
        >
          Find
        </button>
        <QueryaButton
          variant="ghost"
          size="sm"
          data-testid="mongo-clear-filter"
          @click="clearFilter"
        >
          Clear
        </QueryaButton>
        <QueryaButton
          variant="ghost"
          size="sm"
          :active="showConsole"
          data-testid="mongo-console-toggle"
          @click="showConsole = !showConsole"
        >
          MQL Console
        </QueryaButton>
        <QueryaButtonGroup
          :items="VIEW_MODES.map((m) => ({
            label: m.label,
            active: viewMode === m.mode,
          }))"
          size="sm"
          aria-label="Document view"
          data-testid="mongo-view-modes"
          @click="viewMode = VIEW_MODES[$event].mode"
        />
        <QueryaButton
          variant="primary"
          size="sm"
          :disabled="!selectedColl"
          data-testid="mongo-add-document"
          @click="openInsert"
        >
          Add document
        </QueryaButton>
      </header>

      <p v-if="error" class="err" data-testid="mongo-error">{{ error }}</p>
      <p v-else-if="loadingDocs" class="muted">Loading documents…</p>
      <MongoIndexesPanel
        v-else-if="viewMode === 'indexes' && selectedColl && selectedConnectionId"
        :connection-id="selectedConnectionId"
        :database="selectedDb"
        :collection="selectedColl"
      />
      <p
        v-else-if="viewMode === 'indexes'"
        class="muted"
        data-testid="mongo-indexes-need-collection"
      >
        Pick a collection to manage its indexes.
      </p>
      <template v-else-if="result">
        <p class="meta" data-testid="mongo-meta">
          {{ total === null ? `${documents.length}+` : total }} document{{
            (total ?? documents.length) === 1 ? "" : "s"
          }}
          <span v-if="result.truncated"> · truncated</span>
        </p>

        <MongoDocumentsTable
          v-if="viewMode === 'table'"
          :documents="documents"
          @edit="openEdit"
          @delete="requestDelete($event)"
        />
        <MongoDocumentsTree
          v-else-if="viewMode === 'tree'"
          :documents="documents"
          @edit="openEdit"
          @delete="requestDelete($event)"
        />
        <pre v-else class="docs" data-testid="mongo-documents">{{
          prettyDocs
        }}</pre>
      </template>
      <p v-else class="muted">Pick a collection to load documents.</p>

      <footer
        v-if="result && viewMode !== 'indexes'"
        class="pager"
        data-testid="mongo-pager"
      >
        <span class="muted">
          {{ firstShown }}–{{ lastShown }} of
          {{ total === null ? "?" : total }}
        </span>
        <span class="spacer" />
        <button
          type="button"
          class="page"
          :disabled="!canPrev"
          data-testid="mongo-prev-page"
          @click="goPrevPage"
        >
          ‹ Prev
        </button>
        <span data-testid="mongo-page-indicator">
          {{ currentPage }} / {{ totalPages ?? "?" }}
        </span>
        <button
          type="button"
          class="page"
          :disabled="!canNext"
          data-testid="mongo-next-page"
          @click="goNextPage"
        >
          Next ›
        </button>
      </footer>
      </template>
    </section>

    <MongoDocumentDialog
      :open="dialog.open"
      :title="dialogTitle"
      :hint="dialogHint"
      :initial-text="dialogText"
      :submit-label="dialog.editing === null ? 'Insert document' : 'Save document'"
      :error="dialogError"
      @close="dialog = { open: false, editing: null }"
      @submit="saveDocument"
    />

    <ConfirmDialog
      :open="deleteTarget !== null"
      title="Delete document"
      message="The document is removed from the collection."
      :preview="deletePreview"
      confirm-label="Delete"
      @confirm="confirmDelete"
      @cancel="deleteTarget = null"
    />

    <ConfirmDialog
      :open="collToDelete !== null"
      title="Drop Collection"
      message="The collection and all its documents are dropped."
      :preview="dropCollPreview"
      confirm-label="Drop Collection"
      @confirm="confirmDropCollection"
      @cancel="collToDelete = null"
    />
  </div>
</template>

<style scoped>
.mongo-browser {
  display: grid;
  grid-template-columns: minmax(180px, 240px) 1fr;
  gap: 0;
  min-height: 0;
  height: 100%;
  border: 1px solid var(--q-border);
  border-radius: 10px;
  overflow: hidden;
  background: var(--q-surface);
}

.side {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.75rem;
  border-right: 1px solid var(--q-border);
  min-height: 0;
  overflow: auto;
  background: color-mix(in srgb, var(--q-surface) 92%, var(--q-foreground) 8%);
}

.main {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.75rem 1rem;
  min-height: 0;
  overflow: auto;
}

/* #2091: the console fills the main pane (RedisBrowserView's cli-host). */
.console-host {
  flex: 1;
  min-height: 0;
  display: flex;
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.75rem;
}

.toolbar h2 {
  margin: 0;
  font-size: 1rem;
  font-weight: 600;
  margin-right: auto;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  font-size: 0.75rem;
  color: color-mix(in srgb, var(--q-foreground) 70%, transparent);
}

.field.inline {
  flex-direction: row;
  align-items: center;
  gap: 0.4rem;
}

.field.narrow input {
  width: 4.5rem;
}

.field select,
.field input {
  font: inherit;
  font-size: 0.85rem;
  color: var(--q-foreground);
  background: var(--q-surface);
  border: 1px solid var(--q-border-strong);
  border-radius: 6px;
  padding: 0.35rem 0.5rem;
}

.field.inline input[type="text"] {
  min-width: 12rem;
  font-family: var(--q-font-mono);
}

.cols-head {
  display: flex;
  justify-content: flex-end;
}

.refresh {
  border: 1px solid var(--q-border);
  background: var(--q-surface);
  color: var(--q-foreground);
  border-radius: 6px;
  font-size: 0.85rem;
  line-height: 1;
  padding: 0.25rem 0.45rem;
  cursor: pointer;
}

.cols {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}

/* #2092: the row is name + count cell + a drop affordance — the drop sits
   OUTSIDE the select button so it never double-fires the select. */
.coll-row {
  display: flex;
  align-items: center;
  gap: 0.2rem;
}

.coll-row .col {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  min-width: 0;
  flex: 1;
}

.coll-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.coll-count {
  margin-left: auto;
  font-family: var(--q-font-mono);
  font-size: 0.7rem;
  color: color-mix(in srgb, var(--q-foreground) 55%, transparent);
}

.coll-drop {
  border: none;
  background: transparent;
  color: color-mix(in srgb, var(--q-foreground) 55%, transparent);
  font-size: 0.9rem;
  line-height: 1;
  padding: 0.2rem 0.3rem;
  border-radius: 4px;
  cursor: pointer;
}

.coll-drop:hover {
  color: var(--q-destructive);
  background: var(--q-tree-row-hover);
}

.new-coll {
  display: flex;
  gap: 0.3rem;
  margin-top: 0.25rem;
}

.new-coll input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 0.8rem;
  color: var(--q-foreground);
  background: var(--q-surface);
  border: 1px solid var(--q-border-strong);
  border-radius: 6px;
  padding: 0.3rem 0.45rem;
}

.create-coll {
  font: inherit;
  font-size: 0.8rem;
  padding: 0.3rem 0.55rem;
  border-radius: 6px;
  border: 1px solid var(--q-primary);
  background: var(--q-primary);
  color: var(--q-primary-foreground);
  cursor: pointer;
}

.create-coll:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Row chrome reuses the connection-tree tokens (#2063 / audit C48):
 * Flutter InkWell borderRadius 4 + hoverColor primary@0.07
 * (querya_connection_tree_row.dart:128-129); selection = fill primary@0.12
 * + 1px border primary@0.35 on radius 4 (:335-346), painted as an inset
 * shadow so selection never shifts the row (SqlObjectTreeNodes.vue:427-430
 * pattern). The old accent mixes sat ~2 RGB steps from the sidebar bg in
 * both themes, and --q-accent always resolves, so the #3b82f6 fallback was
 * dead (docs/ui-audit-2026-12-08.md C48/C60). */
.col {
  width: 100%;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-size: 0.85rem;
  padding: 0.35rem 0.45rem;
  border-radius: var(--q-tree-row-radius);
  cursor: pointer;
}

.col:hover {
  background: var(--q-tree-row-hover);
}

.col.active {
  background: var(--q-tree-row-selected);
  box-shadow: inset 0 0 0 1px var(--q-tree-row-selected-border);
  /* Selected label goes w600 — querya_connection_tree_row.dart:169-174. */
  font-weight: 600;
}

/* Audit C40 (docs/ui-audit-2026-12-08.md): --q-accent resolves in both
 * themes (#e4e4e7 light / #27272a dark), so #3b82f6 was dead and
 * #fff-on-accent measured ≈1.2:1 in light. Flutter filled buttons are the
 * primary pair: --q-primary / --q-primary-foreground (tokens.css:124-125
 * light #0e7490/#fff, :154-155 dark #22d3ee/#0a0a0a) — dead hex fallbacks
 * dropped. */
.run {
  font: inherit;
  font-size: 0.85rem;
  padding: 0.35rem 0.75rem;
  border-radius: 6px;
  border: 1px solid var(--q-border);
  background: var(--q-primary);
  color: var(--q-primary-foreground);
  cursor: pointer;
}

.run:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.meta {
  margin: 0;
  font-size: 0.8rem;
  color: color-mix(in srgb, var(--q-foreground) 65%, transparent);
}

.pager {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--q-border);
  font-size: 0.8rem;
}

.spacer {
  margin-left: auto;
}

.page {
  font: inherit;
  font-size: 0.8rem;
  padding: 0.2rem 0.55rem;
  border-radius: 6px;
  border: 1px solid var(--q-border);
  background: var(--q-surface);
  color: var(--q-foreground);
  cursor: pointer;
}

.page:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.docs {
  margin: 0;
  padding: 0.75rem;
  border-radius: 8px;
  border: 1px solid var(--q-border);
  /* C60: the #000 mix hard-coded a darkening step — swap to the per-theme
   * muted token (#f4f4f5 light / #18181b dark), same 88/12 ratio. */
  background: color-mix(in srgb, var(--q-surface) 88%, var(--q-muted) 12%);
  font-family: var(--q-font-mono);
  font-size: 0.78rem;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  flex: 1;
}

.muted {
  margin: 0;
  font-size: 0.85rem;
  color: color-mix(in srgb, var(--q-foreground) 55%, transparent);
}

.err {
  margin: 0;
  /* C60: the only error string in the app not on --q-danger — #ef4444
   * fails AA on white (tokens.css:44-56). */
  color: var(--q-danger);
  font-size: 0.85rem;
}
</style>