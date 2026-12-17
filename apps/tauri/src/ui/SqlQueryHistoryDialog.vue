<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";
import QueryaIcon from "./icons/QueryaIcon.vue";
import { useConfirmStore } from "../stores/confirm";
import { useShellStatusStore } from "../stores/shellStatus";
import { usePreferencesStore } from "../stores/preferences";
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
  /** The active editor's text — a differing non-empty editor triggers the
   * Replace/Copy/Open-in-New-Tab confirm instead of a silent overwrite. */
  currentSql: string;
}>();

const emit = defineEmits<{
  close: [];
  /** The chosen entry's SQL — the host inserts it into the active editor. */
  select: [sql: string];
  /** The entry's SQL in a fresh tab — Flutter `onOpenInNewTab` parity. */
  openInNewTab: [sql: string];
}>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

const entries = ref<SqlHistoryEntry[]>([]);
const loading = ref(false);
const busy = ref(false);
/* #2510: the entry whose tap armed the Replace confirm (null = none). */
const pending = ref<SqlHistoryEntry | null>(null);

async function load() {
  if (!props.connectionId) return;
  loading.value = true;
  try {
    // #2039: the `historyMax` preference bounds the list like the store's
    // prune cap.
    entries.value = await historyList(
      props.connectionId,
      usePreferencesStore().state.historyMax,
    );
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
    else pending.value = null; // a reopened dialog never keeps a stale confirm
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

/* #2510: the Flutter toast parity — copy feedback ("Query copied to
   clipboard", AppToastVariant.success) rendered inside the dialog. */
const toastMsg = ref<string | null>(null);
let toastTimer: number | undefined;
function showToast(text: string) {
  toastMsg.value = text;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toastMsg.value = null), 2000);
}

async function copyEntry(sql: string) {
  try {
    await navigator.clipboard.writeText(sql);
  } catch {
    // Denied permission — the same voice ConfirmDialog/DdlDialog use
    // (#2471/#2533), instead of an unhandled rejection (#2552).
    useShellStatusStore().setError("Clipboard unavailable");
    return;
  }
  showToast("Query copied to clipboard");
}

/* #2510: the Flutter `_onEntryTapped` parity — a differing non-empty
   editor arms the Replace confirm; empty/same applies directly. */
function onEntryTapped(entry: SqlHistoryEntry) {
  const current = props.currentSql.trim();
  if (!current || current === entry.sql_text.trim()) {
    emit("select", entry.sql_text);
    return;
  }
  pending.value = entry;
}

/** Per-row Open-in-New-Tab — Flutter `_openInNewTab` pops the dialog. */
function onRowOpenInNewTab(entry: SqlHistoryEntry) {
  emit("openInNewTab", entry.sql_text);
  emit("close");
}

function resolvePending(action: "replace" | "copy" | "openInNewTab") {
  const entry = pending.value;
  pending.value = null;
  if (!entry) return;
  if (action === "copy") {
    void copyEntry(entry.sql_text);
    return; // Flutter: the confirm closes, the list stays, the toast shows.
  }
  if (action === "openInNewTab") {
    emit("openInNewTab", entry.sql_text);
    emit("close");
    return;
  }
  emit("select", entry.sql_text);
  emit("close");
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
    // #2542: the App-level Clear confirm owns Escape while its request is
    // open — one press must pop the confirm, not the dialog behind it.
    if (useConfirmStore().request != null) return;
    e.preventDefault();
    // Escape pops the topmost layer: the Replace confirm first (#2510).
    if (pending.value) {
      pending.value = null;
      return;
    }
    emit("close");
  }
}
onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => {
  window.removeEventListener("keydown", onKey, true);
  window.clearTimeout(toastTimer);
});
</script>

<template>
  <Transition name="q-overlay">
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
                @click="onEntryTapped(entry)"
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
              <!-- #2510: the Flutter per-row icon actions (copy → toast;
                   open in a new tab). -->
              <button
                type="button"
                class="row-act"
                aria-label="Copy to clipboard"
                data-testid="history-copy"
                @click="copyEntry(entry.sql_text)"
              >
                <QueryaIcon name="copy" :size="13" />
              </button>
              <button
                type="button"
                class="row-act"
                aria-label="Open in new tab"
                data-testid="history-newtab"
                @click="onRowOpenInNewTab(entry)"
              >
                <QueryaIcon name="openInNew" :size="13" />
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
                @click="onEntryTapped(entry)"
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
              <button
                type="button"
                class="row-act"
                aria-label="Copy to clipboard"
                data-testid="history-copy"
                @click="copyEntry(entry.sql_text)"
              >
                <QueryaIcon name="copy" :size="13" />
              </button>
              <button
                type="button"
                class="row-act"
                aria-label="Open in new tab"
                data-testid="history-newtab"
                @click="onRowOpenInNewTab(entry)"
              >
                <QueryaIcon name="openInNew" :size="13" />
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

    <!-- #2510: the Flutter `_confirmOverwrite` card, layered over the
         list. Own modal rather than the #2104 confirm store: that store
         resolves one boolean with a 3s destructive hold, this needs the
         Replace / Copy / Open-in-New-Tab / Cancel action set. -->
    <div
      v-if="pending"
      class="overlay confirm q-modal-scrim"
      data-testid="history-replace-confirm"
      @click.self="pending = null"
    >
      <div
        class="dialog confirm-card"
        role="dialog"
        aria-modal="true"
        aria-label="Replace editor content?"
      >
        <h2>Replace editor content?</h2>
        <p class="msg">
          The active tab already contains query text. Overwriting it will
          discard unsaved text.
        </p>
        <footer>
          <QueryaButton
            variant="ghost"
            size="lg"
            type="button"
            data-testid="replace-cancel"
            @click="pending = null"
          >
            Cancel
          </QueryaButton>
          <QueryaButton
            variant="secondary"
            size="lg"
            type="button"
            data-testid="replace-copy"
            @click="resolvePending('copy')"
          >
            Copy to Clipboard
          </QueryaButton>
          <QueryaButton
            variant="secondary"
            size="lg"
            type="button"
            data-testid="replace-newtab"
            @click="resolvePending('openInNewTab')"
          >
            Open in New Tab
          </QueryaButton>
          <QueryaButton
            variant="destructive"
            size="lg"
            type="button"
            data-testid="replace-accept"
            @click="resolvePending('replace')"
          >
            Replace
          </QueryaButton>
        </footer>
      </div>
    </div>

    <!-- #2510: the copy success toast (Flutter `showAppToast`). -->
    <div
      v-if="toastMsg"
      class="toast"
      data-testid="history-toast"
      role="status"
    >
      {{ toastMsg }}
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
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
  border-radius: var(--q-radius-sm);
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

/* #2510: per-row icon actions — the Flutter row's copy / open-in-new-tab
   icon buttons. */
.row-act {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  padding: 0 8px;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  cursor: pointer;
}

.row-act:hover {
  color: var(--q-foreground);
}

.confirm {
  z-index: calc(var(--q-z-dialog) + 1);
  place-items: center;
}

.confirm-card {
  width: min(440px, 92vw);
  padding: 18px 18px 14px;
}

.confirm-card h2 {
  margin: 0 0 6px;
  font-size: 16px;
  font-weight: 600;
}

.confirm-card .msg {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--q-muted-foreground);
}

.confirm-card footer {
  margin-top: 16px;
}

/* #2510: the copy success toast — floats over the list, reverts in 2s. */
.toast {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translateX(-50%);
  z-index: calc(var(--q-z-dialog) + 2);
  padding: 8px 14px;
  border-radius: var(--q-radius-sm);
  border: 1px solid var(--q-border);
  background: var(--q-surface);
  color: var(--q-foreground);
  font-size: 12px;
  box-shadow: 0 4px 16px rgb(0 0 0 / 0.18);
}

footer {
  display: flex;
  justify-content: flex-end;
  margin-top: 14px;
}
</style>