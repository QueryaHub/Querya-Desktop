import { defineStore } from "pinia";
import { computed, ref, shallowRef } from "vue";
import { sqlBackslashEscapes } from "../extensions/driverCatalog";
import { formatSqlScript } from "../ui/sqlScriptFormat";
import { useConfirmStore } from "./confirm";
import type { LiveConnection } from "./connections";
import type { QuerySurfaceSnapshot } from "./queryResult";
import type { StagingSurfaceSnapshot } from "./gridStaging";
import type { ShellStatus } from "./shellStatus";

/**
 * #2550: a tab's frozen result surface (queryResult + gridStaging +
 * shellStatus) — the per-tab lifetime counterpart to #2470's bleed fix.
 * Shallow-held store objects live inside, so the registry is a shallowRef
 * and every write replaces the record.
 */
export type SurfaceSnapshot = {
  /** #2550 review: the connection the surface was produced on — a snapshot
   * from another connection is stale (#2247's latch axis) and resets. */
  connectionId: string | null;
  query: QuerySurfaceSnapshot;
  staging: StagingSurfaceSnapshot;
  status: ShellStatus;
};

export type WorkspaceTabKind = "welcome" | "sql" | "result";

export type WorkspaceTab = {
  id: string;
  title: string;
  kind: WorkspaceTabKind;
  /** #2079: the .sql file a tab was opened from / last saved to — Save
   * writes back here; Save As replaces it. */
  filePath?: string;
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
  /**
   * #2550: preserved result surfaces keyed by tab id — switch away keeps
   * the tab's grid/staging/status, switch back restores them. Shallow: the
   * snapshots hold live store objects (an `acc`, a `StagingBuffer`).
   */
  const surfaces = shallowRef<Record<string, SurfaceSnapshot>>({});

  const activeTab = computed(
    () => tabs.value.find((t) => t.id === activeId.value) ?? null,
  );

  function activate(id: string) {
    if (tabs.value.some((t) => t.id === id)) activeId.value = id;
  }

  function ensureSql(id: string, seed = DEFAULT_SQL) {
    if (!Object.hasOwn(sqlBuffers.value, id)) {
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
    if (!Object.hasOwn(sqlBuffers.value, id)) return false;
    // #2471 review: a buffer WITHOUT a snapshot (welcome tabs — ensureSql
    // seeds sql tabs only) is measured against the fallback text the
    // editor shows it, not against `undefined`: a run echo of the
    // untouched DEFAULT_SQL must not read as dirty.
    const base =
      Object.hasOwn(savedSql.value, id) ? savedSql.value[id] : DEFAULT_SQL;
    return sqlBuffers.value[id] !== base;
  }

  /** #2079 review: `contents` snapshots WHAT was persisted — a Save that
   * awaited mid-edit must not mark a newer buffer as saved (TOCTOU). */
  function markSaved(id: string, contents = sqlBuffers.value[id]) {
    if (Object.hasOwn(sqlBuffers.value, id)) savedSql.value[id] = contents;
  }

  /** #2079: Save As rebinds a tab to the newly written file. */
  function setTabFile(id: string, filePath: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (tab) tab.filePath = filePath;
  }

  /* #2550: the preservation registry — replace-on-write keeps the
     shallowRef's record immutable for readers. */
  function preserveSurface(id: string, snap: SurfaceSnapshot) {
    surfaces.value = { ...surfaces.value, [id]: snap };
  }

  function surfaceFor(id: string): SurfaceSnapshot | undefined {
    return surfaces.value[id];
  }

  function dropSurface(id: string) {
    if (!Object.hasOwn(surfaces.value, id)) return;
    const next = { ...surfaces.value };
    delete next[id];
    surfaces.value = next;
  }

  /** Close through the unsaved-changes guard (#2076). Resolves with the id
   * of the tab that takes over (TabStrip's focus restore, #2471) or null
   * when nothing closed. */
  function requestClose(id: string): Promise<string | null> {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return Promise.resolve(null);
    // #2471: any tab with a dirty buffer is guarded, not just `sql` ones —
    // the Welcome tab's editor binds the same sqlFor buffer, so its "●"
    // must promise the same guard the sql tabs have.
    if (isDirty(id)) {
      // #2104: the shared confirm dialog replaces window.confirm — the
      // close lands when the dialog settles true.
      return useConfirmStore()
        .confirm({
          title: "Unsaved changes",
          message: `"${tab.title}" has unsaved changes. Close anyway?`,
          confirmLabel: "Discard & close",
          // #2467: the 3s destructive-run hold must not gate the close
          // guard — «Discard & close» arms at once.
          holdSeconds: 0,
        })
        .then((ok) => (ok ? closeTab(id) : null));
    }
    return Promise.resolve(closeTab(id));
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
   * `addNewTab(initialSql:)` parity (#2081 history dialog's Open in New Tab).
   * #2079: `filePath` records the .sql file the tab is bound to (Open). */
  function addTab(
    partial?: Partial<Pick<WorkspaceTab, "title" | "kind" | "filePath">> & {
      initialSql?: string;
    },
  ) {
    const tab: WorkspaceTab = {
      id: nextId(),
      // #2585: a named default so the strip never shows an empty line;
      // blank titles fall back the same way.
      title: partial?.title?.trim() || `Untitled-${seq}`,
      kind: partial?.kind ?? "sql",
      filePath: partial?.filePath,
    };
    tabs.value = [...tabs.value, tab];
    if (tab.kind === "sql")
      ensureSql(tab.id, partial?.initialSql ?? DEFAULT_SQL);
    activeId.value = tab.id;
    return tab;
  }

  /** Closes `id` and returns the tab that takes over — the active tab
   * (unchanged when an inactive tab closed), so callers can restore focus
   * (#2471). Null when there was nothing to close. */
  function closeTab(id: string): string | null {
    const idx = tabs.value.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    delete sqlBuffers.value[id];
    delete savedSql.value[id];
    dropSurface(id); // #2550: tab close → the preserved surface is dropped
    if (tabs.value.length === 1) {
      const welcome = { id: nextId(), title: "Welcome", kind: "welcome" as const };
      tabs.value = [welcome];
      activeId.value = welcome.id;
      return welcome.id;
    }
    const next = tabs.value.filter((t) => t.id !== id);
    tabs.value = next;
    if (activeId.value === id) {
      const fallback = next[Math.max(0, idx - 1)] ?? next[0];
      activeId.value = fallback.id;
      return fallback.id;
    }
    return activeId.value;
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
    setTabFile,
    formatActiveSql,
    surfaces,
    preserveSurface,
    surfaceFor,
    dropSurface,
  };
});
