import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { sqlBackslashEscapes } from "../extensions/driverCatalog";
import { formatSqlScript } from "../ui/sqlScriptFormat";
import { useConfirmStore } from "./confirm";
import type { LiveConnection } from "./connections";

export type WorkspaceTabKind = "welcome" | "sql" | "result";

export type WorkspaceTab = {
  id: string;
  title: string;
  kind: WorkspaceTabKind;
};

let seq = 1;

function nextId(): string {
  seq += 1;
  return `tab-${seq}`;
}

const DEFAULT_SQL = "SELECT name FROM sqlite_master WHERE type = 'table';\n";

/** Workspace tabs + per-tab SQL buffers. */
export const useWorkspaceStore = defineStore("workspace", () => {
  const tabs = ref<WorkspaceTab[]>([
    { id: "tab-1", title: "Welcome", kind: "welcome" },
  ]);
  const activeId = ref("tab-1");
  const sqlBuffers = ref<Record<string, string>>({});
  /**
   * Last saved/opened snapshot per tab — the dirty registry. A tab is dirty
   * when its buffer differs; `requestClose` guards on it and a future
   * Save-.sql action calls `markSaved` (guard registry parity, #2076).
   */
  const savedSql = ref<Record<string, string>>({});

  const activeTab = computed(
    () => tabs.value.find((t) => t.id === activeId.value) ?? null,
  );

  function activate(id: string) {
    if (tabs.value.some((t) => t.id === id)) activeId.value = id;
  }

  function ensureSql(id: string, seed = DEFAULT_SQL) {
    if (!(id in sqlBuffers.value)) {
      sqlBuffers.value[id] = seed;
      savedSql.value[id] = seed; // fresh tab starts clean
    }
  }

  function sqlFor(id: string): string {
    return sqlBuffers.value[id] ?? DEFAULT_SQL;
  }

  function setSql(id: string, sql: string) {
    // In-place — avoid `{ ...buffers }` identity churn on every keystroke.
    sqlBuffers.value[id] = sql;
  }

  function isDirty(id: string): boolean {
    return id in sqlBuffers.value && sqlBuffers.value[id] !== savedSql.value[id];
  }

  function markSaved(id: string) {
    if (id in sqlBuffers.value) savedSql.value[id] = sqlBuffers.value[id];
  }

  /** Close through the unsaved-changes guard (#2076). */
  function requestClose(id: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    if (tab.kind === "sql" && isDirty(id)) {
      // #2104: the shared confirm dialog replaces window.confirm — the
      // close lands when the dialog settles true.
      void useConfirmStore()
        .confirm({
          title: "Unsaved changes",
          message: `"${tab.title}" has unsaved changes. Close anyway?`,
          confirmLabel: "Discard & close",
          // #2467: the 3s destructive-run hold must not gate the close
          // guard — «Discard & close» arms at once.
          holdSeconds: 0,
        })
        .then((ok) => {
          if (ok) closeTab(id);
        });
      return;
    }
    closeTab(id);
  }

  /**
   * Format the active SQL tab's script in place — the Flutter
   * `session.formatSql()` parity (#2080). `conn` is the workspace's
   * connection, feeding the formatter's dialect axis; null keeps the
   * unknown-dialect behaviour (backslash escapes on, like Flutter's
   * null dialect). The formatter keeps the length, so the caret does not
   * move.
   */
  async function formatActiveSql(conn: LiveConnection | null) {
    const tab = activeTab.value;
    if (!tab || tab.kind !== "sql") return;
    const escapes = await sqlBackslashEscapes(conn);
    setSql(
      tab.id,
      formatSqlScript(sqlFor(tab.id), { backslashEscapes: escapes }),
    );
  }

  /** `initialSql` seeds a fresh SQL tab's buffer — the Flutter
   * `addNewTab(initialSql:)` parity (#2081 history dialog's Open in New Tab). */
  function addTab(
    partial?: Partial<Pick<WorkspaceTab, "title" | "kind">> & {
      initialSql?: string;
    },
  ) {
    const tab: WorkspaceTab = {
      id: nextId(),
      title: partial?.title ?? `Query ${seq}`,
      kind: partial?.kind ?? "sql",
    };
    tabs.value = [...tabs.value, tab];
    if (tab.kind === "sql")
      ensureSql(tab.id, partial?.initialSql ?? DEFAULT_SQL);
    activeId.value = tab.id;
    return tab;
  }

  function closeTab(id: string) {
    const idx = tabs.value.findIndex((t) => t.id === id);
    if (idx < 0) return;
    delete sqlBuffers.value[id];
    delete savedSql.value[id];
    if (tabs.value.length === 1) {
      const welcome = { id: nextId(), title: "Welcome", kind: "welcome" as const };
      tabs.value = [welcome];
      activeId.value = welcome.id;
      return;
    }
    const next = tabs.value.filter((t) => t.id !== id);
    tabs.value = next;
    if (activeId.value === id) {
      const fallback = next[Math.max(0, idx - 1)] ?? next[0];
      activeId.value = fallback.id;
    }
  }

  return {
    tabs,
    activeId,
    activeTab,
    sqlBuffers,
    activate,
    addTab,
    closeTab,
    requestClose,
    ensureSql,
    sqlFor,
    setSql,
    isDirty,
    markSaved,
    formatActiveSql,
  };
});
