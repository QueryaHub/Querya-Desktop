import { defineStore } from "pinia";
import { computed, ref } from "vue";

export type QueryMetrics = {
  rows: number | null;
  cols: number | null;
  durationMs: number | null;
};

/**
 * One status field, four phases (#2117): the old flat `isBusy` +
 * `statusMessage` + metrics pile made busy-without-message,
 * message-after-failure and stale-metrics desyncs representable.
 */
export type ShellStatus =
  | { phase: "idle"; message: string | null }
  | { phase: "busy"; message: string | null }
  | { phase: "done"; message: string | null; metrics: QueryMetrics | null }
  | { phase: "error"; message: string };

/** Flutter QueryaShellStatus — workspaces publish busy/metrics here. */
export const useShellStatusStore = defineStore("shellStatus", () => {
  const status = ref<ShellStatus>({ phase: "idle", message: null });
  const connectionName = ref<string | null>(null);
  const connectionHost = ref<string | null>(null);
  const isReadOnly = ref(false);

  // Derived views for consumers (StatusBar, tests) — the store writes go
  // through the setters below so a phase can never contradict its message.
  const statusMessage = computed(() => status.value.message);
  const isBusy = computed(() => status.value.phase === "busy");
  const rowCount = computed(() =>
    status.value.phase === "done"
      ? (status.value.metrics?.rows ?? null)
      : null,
  );
  const columnCount = computed(() =>
    status.value.phase === "done"
      ? (status.value.metrics?.cols ?? null)
      : null,
  );
  const lastQueryMs = computed(() =>
    status.value.phase === "done"
      ? (status.value.metrics?.durationMs ?? null)
      : null,
  );

  function clear() {
    status.value = { phase: "idle", message: null };
  }

  function setBusy(message: string | null = null) {
    status.value = { phase: "busy", message };
  }

  function setDone(message: string | null, metrics: QueryMetrics | null = null) {
    status.value = { phase: "done", message, metrics };
  }

  function setError(message: string) {
    status.value = { phase: "error", message };
  }

  function setConnection(name: string | null, host: string | null = null) {
    connectionName.value = name;
    connectionHost.value = host;
    // A new connection owns the badge; connectSqlite re-arms it from the
    // persisted read-only flag right after (#2236).
    isReadOnly.value = false;
    if (!name) clear();
  }

  function setReadOnly(value: boolean) {
    isReadOnly.value = value;
  }

  return {
    status,
    statusMessage,
    isBusy,
    rowCount,
    columnCount,
    lastQueryMs,
    connectionName,
    connectionHost,
    isReadOnly,
    setReadOnly,
    clear,
    setBusy,
    setDone,
    setError,
    setConnection,
  };
});