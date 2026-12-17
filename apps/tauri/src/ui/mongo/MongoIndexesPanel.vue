<script setup lang="ts">
//! #2092: the index manager — the selected collection's indexes as cards
//! (badges PRIMARY / UNIQUE / SPARSE / TTL, keys, on-disk size) with
//! create (dialog) and drop (shared ConfirmDialog) over them. Flutter
//! `mongo_indexes_view.dart` parity; the drop confirm is the #2104
//! ConfirmDialog, not a second modal.
import { computed, onMounted, ref, watch } from "vue";
import {
  mongoCreateIndex,
  mongoDropIndex,
  mongoListIndexes,
  type MongoIndexInfo,
} from "../../api/mongo";
import { useConnectionsStore } from "../../stores/connections";
import ConfirmDialog from "../ConfirmDialog.vue";
import MongoCreateIndexDialog from "./MongoCreateIndexDialog.vue";

const props = defineProps<{
  connectionId: string;
  database: string;
  collection: string;
}>();

const connections = useConnectionsStore();

const indexes = ref<MongoIndexInfo[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

/** C45 pattern: a list in flight when the collection changes must not
 * paint the new collection's indexes. */
let listGen = 0;

async function load() {
  const gen = ++listGen;
  loading.value = true;
  error.value = null;
  try {
    const res = await mongoListIndexes(
      props.connectionId,
      props.database,
      props.collection,
    );
    // C45 pattern: every branch gates on the generation — a stale list
    // must not paint the new collection's indexes.
    if (gen !== listGen) return;
    indexes.value = res;
  } catch (err) {
    // #2577: a dead tunnel un-marks the row and its error replaces the
    // opaque driver message; the generation re-checks after the await.
    const msg = await connections.surfaceDriverError(
      err,
      props.connectionId,
    );
    if (gen !== listGen) return;
    indexes.value = [];
    error.value = msg;
  } finally {
    if (gen === listGen) loading.value = false;
  }
}

onMounted(load);
watch(() => props.collection, load);

/* ── Create (#2092) ───────────────────────────────────────────────── */

const dialog = ref(false);
const dialogError = ref<string | null>(null);

function openCreate() {
  dialogError.value = null;
  dialog.value = true;
}

async function submitCreate(payload: {
  keysJson: string;
  name: string | null;
  unique: boolean;
  sparse: boolean;
  expireAfterSeconds: number | null;
}) {
  dialogError.value = null;
  try {
    await mongoCreateIndex(
      props.connectionId,
      props.database,
      props.collection,
      payload.keysJson,
      {
        name: payload.name,
        unique: payload.unique,
        sparse: payload.sparse,
        expireAfterSeconds: payload.expireAfterSeconds,
      },
    );
  } catch (err) {
    // The dialog stays open: the typed rows survive a failed write.
    dialogError.value = await connections.surfaceDriverError(
      err,
      props.connectionId,
    );
    return;
  }
  dialog.value = false;
  await load();
}

/* ── Drop (#2092) ─────────────────────────────────────────────────── */

const dropTarget = ref<MongoIndexInfo | null>(null);

function requestDrop(index: MongoIndexInfo) {
  dropTarget.value = index;
}

const dropPreview = computed(
  () => `db.${props.collection}.dropIndex("${dropTarget.value?.name ?? ""}")`,
);

async function confirmDrop() {
  const target = dropTarget.value;
  /* #2577 review: the C45 token — a collection switch during the drop
     retires this run's error paint (load()'s own listGen supersedes). */
  const gen = listGen;
  dropTarget.value = null;
  if (!target) return;
  try {
    await mongoDropIndex(
      props.connectionId,
      props.database,
      props.collection,
      target.name,
    );
  } catch (err) {
    const msg = await connections.surfaceDriverError(
      err,
      props.connectionId,
    );
    if (gen === listGen) error.value = msg;
    return;
  }
  await load();
}

/* ── Display (#2092) ──────────────────────────────────────────────── */

function keysText(index: MongoIndexInfo): string {
  return index.keys.map(([field, direction]) => `${field}: ${direction}`).join(", ");
}

/** Flutter `sizeFormatted` parity — a missing size renders as "—". */
function sizeText(bytes: number | null): string {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
</script>

<template>
  <div class="indexes-panel" data-testid="mongo-indexes-panel">
    <header class="head">
      <h3 data-testid="mongo-indexes-title">
        Indexes: {{ props.collection }}
      </h3>
      <span class="badge" data-testid="mongo-indexes-count">
        {{ indexes.length }} indexes
      </span>
      <span class="spacer" />
      <button
        type="button"
        class="refresh"
        data-testid="mongo-indexes-refresh"
        @click="load"
      >
        Refresh
      </button>
      <button
        type="button"
        class="create"
        data-testid="mongo-index-create-open"
        @click="openCreate"
      >
        Create Index
      </button>
    </header>

    <p v-if="error" class="err" data-testid="mongo-indexes-error">{{ error }}</p>
    <p v-else-if="loading" class="muted">Loading collection indexes…</p>
    <p v-else-if="indexes.length === 0" class="muted" data-testid="mongo-indexes-empty">
      No indexes found — this collection has no index definitions.
    </p>
    <ul v-else class="cards" data-testid="mongo-index-list">
      <li
        v-for="index in indexes"
        :key="index.name"
        class="card"
        :data-testid="`mongo-index-${index.name}`"
      >
        <div class="info">
          <div class="line">
            <span class="name">{{ index.name }}</span>
            <span v-if="index.isPrimary" class="badge primary">PRIMARY</span>
            <span v-else-if="index.unique" class="badge unique">UNIQUE</span>
            <span v-if="index.sparse" class="badge">SPARSE</span>
            <span v-if="index.expireAfterSeconds !== null" class="badge ttl">
              TTL: {{ index.expireAfterSeconds }}s
            </span>
          </div>
          <div class="meta">
            <span class="keys" :data-testid="`mongo-index-keys-${index.name}`">
              Keys: {{ keysText(index) }}
            </span>
            <span class="size">
              Size: {{ sizeText(index.sizeBytes) }}
            </span>
          </div>
        </div>
        <button
          v-if="!index.isPrimary"
          type="button"
          class="drop"
          :data-testid="`mongo-index-drop-${index.name}`"
          @click="requestDrop(index)"
        >
          Drop
        </button>
        <span v-else class="locked" title="Primary index _id_ cannot be dropped">
          🔒
        </span>
      </li>
    </ul>

    <MongoCreateIndexDialog
      :open="dialog"
      :collection="props.collection"
      :error="dialogError"
      @close="dialog = false"
      @submit="submitCreate"
    />

    <ConfirmDialog
      :open="dropTarget !== null"
      title="Drop Index"
      :message="`Are you sure you want to drop index &quot;${dropTarget?.name}&quot; from collection &quot;${props.collection}&quot;?`"
      :preview="dropPreview"
      confirm-label="Drop Index"
      @confirm="confirmDrop"
      @cancel="dropTarget = null"
    />
  </div>
</template>

<style scoped>
.indexes-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}

.head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.spacer {
  margin-left: auto;
}

.badge {
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--q-border);
  font-size: 11px;
  color: color-mix(in srgb, var(--q-foreground) 70%, transparent);
}

.badge.primary {
  border-color: var(--q-primary);
  color: var(--q-primary);
}

.badge.unique {
  border-color: var(--q-primary);
  color: var(--q-primary);
}

.badge.ttl {
  border-color: var(--q-warning, #b45309);
  color: var(--q-warning, #b45309);
}

.refresh,
.create {
  font: inherit;
  font-size: 13px;
  padding: 4px 10px;
  border-radius: var(--q-radius-control);
  /* Kit secondary glass recipe (#2726) — flat-outline retired. */
  border: 1px solid var(--q-border-hairline);
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  color: var(--q-foreground);
  cursor: pointer;
}

.refresh:hover {
  background: var(--q-glass-bg-strong);
}

/* Kit primary variant: the filled accent keeps its own hover vocabulary
   (foreground@12 mix) instead of the secondary frost hover. */
.create {
  background: var(--q-primary);
  color: var(--q-primary-foreground);
  border-color: var(--q-primary);
}

.create:hover {
  background: color-mix(
    in srgb,
    var(--q-primary-foreground) 12%,
    var(--q-primary)
  );
}

.cards {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: auto;
}

.card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-md);
  background: color-mix(in srgb, var(--q-surface) 92%, var(--q-foreground) 8%);
}

.info {
  flex: 1;
  min-width: 0;
}

.line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.name {
  font-family: var(--q-font-mono);
  font-size: 14px;
  font-weight: 600;
}

.meta {
  display: flex;
  gap: 16px;
  margin-top: 3px;
  font-size: 12px;
  color: color-mix(in srgb, var(--q-foreground) 65%, transparent);
}

.keys {
  font-family: var(--q-font-mono);
}

.drop {
  font: inherit;
  font-size: 13px;
  padding: 4px 10px;
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-destructive);
  background: transparent;
  color: var(--q-destructive);
  cursor: pointer;
}

.locked {
  font-size: 14px;
  opacity: 0.6;
}

.muted {
  margin: 0;
  font-size: 14px;
  color: color-mix(in srgb, var(--q-foreground) 55%, transparent);
}

.err {
  margin: 0;
  color: var(--q-danger);
  font-size: 14px;
}
</style>