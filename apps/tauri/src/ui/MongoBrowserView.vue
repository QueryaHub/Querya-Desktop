<script setup lang="ts">
//! The Mongo workspace shell: a database/collection picker, a filter +
//! skip/limit pager and the three document views (table / tree / JSON) with
//! insert, edit and delete over them (#2090, Flutter `mongo_documents_view.dart`
//! parity), plus the MQL console (#2091, Flutter `mongo_query_workspace.dart`
//! parity) behind the toolbar toggle. The views themselves live in `./mongo/`.
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import {
  mongoCountDocuments,
  mongoCreateCollection,
  mongoDeleteDocument,
  mongoDropCollection,
  mongoFind,
  mongoInsertDocument,
  mongoReplaceDocument,
  type MongoFindResult,
} from "../api/mongo";
import { useShellNavStore } from "../stores/shellNav";
import { useObjectTreeStore } from "../stores/objectTree";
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

/** #2092: the create-row draft and the drop confirm's target. */
const newCollection = ref("");
const showNewColl = ref(false);
const collToDelete = ref<string | null>(null);
/* #2624 — the picker lives in the sidebar tree now: the collection
 * node's `schema` IS its database and its name the collection, so this
 * pane owns documents and never the list. */
const selectedDb = computed(() => {
  const obj = nav.selectedObject;
  return obj && obj.kind === "collection" ? (obj.schema ?? "") : "";
});
const selectedColl = computed(() => {
  const obj = nav.selectedObject;
  return obj && obj.kind === "collection" ? obj.name : null;
});
const filterJson = ref("{}");
const limit = ref(50);
const skip = ref(0);
const total = ref<number | null>(null);
const result = ref<MongoFindResult | null>(null);
const viewMode = ref<ViewMode>("table");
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
  (result.value?.documents ?? []).map((raw) => {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // #2731: one malformed document must not throw mid-render and take
      // the whole pane down — the row rides as its raw EJSON text under a
      // `raw` key (no `_id`, so the row's Edit/Delete stay hidden).
      return { raw };
    }
  }),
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

/* C45/#2461 + #2624: the sidebar tree owns the db/collection loads;
   a find in flight when the selection moves must not paint the OLD
   collection's documents over the new one — the generation token below
   drops the straggler. */
let findGen = 0;

watch([selectedDb, selectedColl], () => {
  // #2624 security review: bump FIRST — a find in flight from the old
  // collection must fail its gen check even when this tick only clears
  // (runFind's own ++ would never run on a cleared selection).
  findGen++;
  // The cleared-selection path never runs a new find — the spinner must
  // clear here or it strands over an empty pane.
  loadingDocs.value = false;
  skip.value = 0;
  result.value = null;
  total.value = null;
  error.value = null;
  if (selectedColl.value) void runFind();
});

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
  showNewColl.value = false;
  // #2624 — the tree's collection list is the source of truth now.
  void useObjectTreeStore().refresh(id);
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
  void useObjectTreeStore().refresh(id);
}

/** #2090: the filter actually sent — a blank `{}` means "no filter". */
function activeFilter(): string | null {
  const raw = filterJson.value.trim();
  return raw && raw !== "{}" ? raw : null;
}

/** C46/#2731: the Limit box's bound — ONE guard shared by runFind and the
 * pager. An emptied box reaches Vue as `""` (v-model.number keeps the
 * unparseable text); the pager used to step by `Number(limit) || 1` while
 * runFind refused the same value — the mismatch is gone: every caller
 * takes the validated number or the error. */
function limitNumber(): number | null {
  const limitN = Number(limit.value);
  return Number.isInteger(limitN) && limitN >= 1 && limitN <= 1000
    ? limitN
    : null;
}

async function runFind() {
  const id = selectedConnectionId.value;
  if (!id || !selectedDb.value || !selectedColl.value) return;

  // C46: an emptied Limit box used to reach serde as "" — bound it here
  // so the error reads like the form, not like the wire.
  const limitN = limitNumber();
  if (limitN == null) {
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
  // #2731: the pager steps by the SAME validated limit runFind demands —
  // an emptied box refuses with the form's error instead of stepping by 1.
  const step = limitNumber();
  if (step == null) {
    error.value = "Limit must be a whole number between 1 and 1000.";
    return;
  }
  skip.value += step;
  void runFind();
}

function goPrevPage() {
  if (!canPrev.value) return;
  const step = limitNumber();
  if (step == null) {
    error.value = "Limit must be a whole number between 1 and 1000.";
    return;
  }
  skip.value = Math.max(0, skip.value - step);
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
    skip.value = Math.max(0, skip.value - (limitNumber() ?? 1));
  }
  await runFind();
}

</script>

<template>
  <div class="mongo-browser" data-testid="mongo-browser">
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
        <!-- #2624 — create/drop moved out of the removed aside: the
             tree lists collections, the toolbar acts on the pick. -->
        <QueryaButton
          variant="ghost"
          size="sm"
          :active="showNewColl"
          data-testid="mongo-new-collection-toggle"
          @click="showNewColl = !showNewColl"
        >
          New collection
        </QueryaButton>
        <form
          v-if="showNewColl"
          class="new-coll-inline"
          data-testid="mongo-new-collection-form"
          @submit.prevent="createCollection"
        >
          <input
            v-model="newCollection"
            type="text"
            spellcheck="false"
            placeholder="collection name"
            data-testid="mongo-new-collection"
            aria-label="New collection name"
          />
          <QueryaButton
            variant="ghost"
            size="sm"
            type="submit"
            :disabled="!newCollection.trim()"
            data-testid="mongo-create-collection"
          >
            Create
          </QueryaButton>
        </form>
        <QueryaButton
          variant="ghost"
          size="sm"
          :disabled="!selectedColl"
          data-testid="mongo-drop-collection"
          @click="requestDropCollection(selectedColl ?? '')"
        >
          Drop
        </QueryaButton>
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
  /* #2624 — single content column: the collection picker moved to the
   * sidebar tree, this pane IS the content area. */
  display: grid;
  grid-template-columns: 1fr;
  gap: 0;
  min-height: 0;
  height: 100%;
  border: 1px solid var(--q-border);
  border-radius: 10px;
  overflow: hidden;
  background: var(--q-surface);
}

.main {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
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
  gap: 8px 12px;
}

.toolbar h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  margin-right: auto;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
  color: color-mix(in srgb, var(--q-foreground) 70%, transparent);
}

.field.inline {
  flex-direction: row;
  align-items: center;
  gap: 6px;
}

.field.narrow input {
  width: 72px;
}

.field select,
.field input {
  font: inherit;
  font-size: 14px;
  color: var(--q-foreground);
  background: var(--q-surface);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-control);
  padding: 6px 8px;
}

.field.inline input[type="text"] {
  min-width: 192px;
  font-family: var(--q-font-mono);
}

/* #2624 — the inline create form that replaced the aside's new-collection
   row: same chrome language as the filter field, inline in the toolbar. */
.new-coll-inline {
  display: flex;
  align-items: center;
  gap: 6px;
}

.new-coll-inline input {
  font: inherit;
  font-size: 14px;
  color: var(--q-foreground);
  background: var(--q-surface);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-control);
  padding: 6px 8px;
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
  font-size: 14px;
  padding: 6px 7px;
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
  font-size: 14px;
  padding: 6px 12px;
  border-radius: var(--q-radius-control);
  /* Kit primary: filled accent, no stray outline border (#2726). */
  border: 1px solid transparent;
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
  font-size: 13px;
  color: color-mix(in srgb, var(--q-foreground) 65%, transparent);
}

.pager {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--q-border);
  font-size: 13px;
}

.spacer {
  margin-left: auto;
}

.page {
  font: inherit;
  font-size: 13px;
  padding: 3px 9px;
  border-radius: var(--q-radius-control);
  /* Kit secondary glass recipe (#2726) — flat-outline retired. */
  border: 1px solid var(--q-border-hairline);
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  color: var(--q-foreground);
  cursor: pointer;
}

.page:hover:not(:disabled) {
  background: var(--q-glass-bg-strong);
}

.page:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.docs {
  margin: 0;
  padding: 12px;
  border-radius: var(--q-radius-md);
  border: 1px solid var(--q-border);
  /* C60: the #000 mix hard-coded a darkening step — swap to the per-theme
   * muted token (#f4f4f5 light / #18181b dark), same 88/12 ratio. */
  background: color-mix(in srgb, var(--q-surface) 88%, var(--q-muted) 12%);
  font-family: var(--q-font-mono);
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  flex: 1;
}

.muted {
  margin: 0;
  font-size: 14px;
  color: color-mix(in srgb, var(--q-foreground) 55%, transparent);
}

.err {
  margin: 0;
  /* C60: the only error string in the app not on --q-danger — #ef4444
   * fails AA on white (tokens.css:44-56). */
  color: var(--q-danger);
  font-size: 14px;
}
</style>