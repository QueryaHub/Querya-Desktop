<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";
import { useConfirmStore } from "../stores/confirm";
import {
  historyClear,
  historyList,
  historySetPinned,
  type SqlHistoryEntry,
} from "../api/queryHistory";

/**
 * #2081: the SQL query history dialog — Flutter
 * `sql_query_history_dialog` parity. Rows list this connection's recent SQL
 * (newest first); choosing one inserts it into the active editor, the pin
 * star is the favorites stretch (pinned rows lead the list and survive the
 * store's cap prune), and Clear removes the connection's history.
 */
const props = defineProps<{
  open: boolean;
  connectionId: string | null;
}>();

const emit = defineEmits<{
  close: [];
  /** The chosen entry's SQL — the host inserts it into the active editor. */
  select: [sql: string];
}>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

const entries = ref<SqlHistoryEntry[]>([]);
const loading = ref(false);
const busy = ref(false);

async function load() {
  if (!props.connectionId) return;
  loading.value = true;
  try {
    entries.value = await historyList(props.connectionId);
  } catch (err) {
    console.warn("querya.history: load failed", err);
    entries.value = [];
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.open, props.connectionId] as const,
  ([open]) => {
    if (open) void load();
  },
  { immediate: true },
);

/* The list already arrives pinned-first; the two sections split it. */
const favorites = computed(() => entries.value.filter((e) => e.pinned));
const history = computed(() => entries.value.filter((e) => !e.pinned));

/** One-line preview — Flutter `previewSqlOneLine` parity, clamped. */
function preview(sql: string): string {
  const one = sql.replace(/\s+/g, " ").trim();
  return one.length > 140 ? `${one.slice(0, 140)}…` : one;
}

/** Flutter dialog's `_formatWhen`: local `YYYY-MM-DD HH:mm`. */
function formatWhen(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const z = (n: number) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${z(t.getMonth() + 1)}-${z(t.getDate())} ${z(t.getHours())}:${z(t.getMinutes())}`;
}

async function togglePin(entry: SqlHistoryEntry) {
  busy.value = true;
  try {
    await historySetPinned(entry.id, !entry.pinned);
    await load();
  } catch (err) {
    console.warn("querya.history: pin failed", err);
  } finally {
    busy.value = false;
  }
}

async function onClear() {
  if (!props.connectionId) return;
  const ok = await useConfirmStore().confirm({
    title: "Clear query history?",
    message:
      "Removes saved SQL for this connection. This cannot be undone.",
    confirmLabel: "Clear",
  });
  if (!ok) return;
  busy.value = true;
  try {
    await historyClear(props.connectionId);
    await load();
  } catch (err) {
    console.warn("querya.history: clear failed", err);
  } finally {
    busy.value = false;
  }
}

function onKey(e: KeyboardEvent) {
  if (props.open && e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}
onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => window.removeEventListener("keydown", onKey, true));
</script>

<template>
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="history-dialog"
    @click.self="emit('close')"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-label="Query history"
    >
      <header>
        <h2>Query history</h2>
        <QueryaButton
          variant="ghost"
          size="sm"
          type="button"
          data-testid="history-close"
          @click="emit('close')"
        >
          Close
        </QueryaButton>
      </header>

      <p v-if="loading" class="status">Loading…</p>
      <p v-else-if="entries.length === 0" class="status" data-testid="history-empty">
        No saved queries for this connection yet — run one and it lands here.
      </p>
      <template v-else>
        <template v-if="favorites.length">
          <h3 class="section">Favorites</h3>
          <ul class="list" data-testid="history-favorites">
            <li v-for="entry in favorites" :key="entry.id" class="row">
              <button
                type="button"
                class="row-main"
                data-testid="history-row"
                :title="entry.sql_text"
                @click="emit('select', entry.sql_text)"
              >
                <span class="sql">{{ preview(entry.sql_text) }}</span>
                <span class="when">{{ formatWhen(entry.recorded_at) }}</span>
              </button>
              <button
                type="button"
                class="pin on"
                :aria-pressed="entry.pinned"
                :disabled="busy"
                :aria-label="`Unpin ${preview(entry.sql_text)}`"
                data-testid="history-pin"
                @click="togglePin(entry)"
              >
                ★
              </button>
            </li>
          </ul>
        </template>
        <template v-if="history.length">
          <h3 class="section">Recent</h3>
          <ul class="list" data-testid="history-recent">
            <li v-for="entry in history" :key="entry.id" class="row">
              <button
                type="button"
                class="row-main"
                data-testid="history-row"
                :title="entry.sql_text"
                @click="emit('select', entry.sql_text)"
              >
                <span class="sql">{{ preview(entry.sql_text) }}</span>
                <span class="when">{{ formatWhen(entry.recorded_at) }}</span>
              </button>
              <button
                type="button"
                class="pin"
                :aria-pressed="entry.pinned"
                :disabled="busy"
                :aria-label="`Pin ${preview(entry.sql_text)}`"
                data-testid="history-pin"
                @click="togglePin(entry)"
              >
                ☆
              </button>
            </li>
          </ul>
        </template>
      </template>

      <footer>
        <QueryaButton
          variant="destructive"
          size="sm"
          type="button"
          :disabled="loading || busy || entries.length === 0"
          data-testid="history-clear"
          @click="onClear"
        >
          Clear
        </QueryaButton>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  z-index: 2100;
  place-items: center;
}

.dialog {
  width: min(560px, 92vw);
  max-height: 72vh;
  display: flex;
  flex-direction: column;
  padding: 18px 18px 14px;
}

header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.section {
  margin: 14px 0 4px;
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.status {
  margin: 12px 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 40vh;
  overflow: auto;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-sm, 6px);
  background: var(--q-surface);
}

.row {
  display: flex;
  align-items: stretch;
  border-bottom: 1px solid var(--q-border);
}

.row:last-child {
  border-bottom: 0;
}

.row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.row-main:hover {
  background: color-mix(in srgb, var(--q-primary) 8%, transparent);
}

.row-main .sql {
  font-family: var(--q-font-mono);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-main .when {
  font-size: 10.5px;
  color: var(--q-muted-foreground);
}

.pin {
  flex: 0 0 auto;
  padding: 0 10px;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  font-size: 13px;
  cursor: pointer;
}

.pin.on {
  color: var(--q-primary);
}

footer {
  display: flex;
  justify-content: flex-end;
  margin-top: 14px;
}
</style>