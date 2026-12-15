//! #2079: the file-menu path for .sql — Open loads a picked file into a
//! fresh tab, Save/Save As write the active tab's buffer back. Same wire
//! shape as `gridExport` (plugin-dialog picks the path, `read_text_file` /
//! `write_text_file` do the IO); the dirty-guard on close is the shared
//! workspace registry (`requestClose`), not re-implemented here.
import { invoke } from "@tauri-apps/api/core";
import {
  open as pickOpenPath,
  save as pickSavePath,
} from "@tauri-apps/plugin-dialog";
import { useShellStatusStore } from "../stores/shellStatus";
import { useWorkspaceStore } from "../stores/workspace";

/** The tab title for a file path — the file name without its extension. */
function titleForPath(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

export function useSqlFileActions() {
  const workspace = useWorkspaceStore();
  const status = useShellStatusStore();

  async function write(id: string, path: string): Promise<boolean> {
    // The tab may have closed while the dialog was open — a vanished
    // buffer must not fall back to DEFAULT_SQL on disk (#2079 review).
    if (!(id in workspace.sqlBuffers)) return false;
    // One capture: what goes to disk is what markSaved snapshots — an
    // edit landing during the await stays dirty (#2079 review).
    const contents = workspace.sqlFor(id);
    try {
      await invoke("write_text_file", { path, contents });
    } catch (err) {
      status.setError(err instanceof Error ? err.message : String(err));
      return false;
    }
    workspace.setTabFile(id, path);
    workspace.markSaved(id, contents);
    return true;
  }

  /** Open .sql — the picker's file becomes a fresh, clean SQL tab. */
  async function open(): Promise<void> {
    const path = await pickOpenPath({
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (!path) return; // cancelled
    let contents: string;
    try {
      contents = await invoke<string>("read_text_file", { path });
    } catch (err) {
      status.setError(err instanceof Error ? err.message : String(err));
      return;
    }
    workspace.addTab({
      title: titleForPath(path),
      kind: "sql",
      filePath: path,
      initialSql: contents,
    });
    status.setDone(`Opened ${path.split(/[\\/]/).pop()}`);
  }

  /** Save acts on sql tabs; a DIRTY Welcome buffer also has something to
   * save — the close guard promises that edit survives, so it must be
   * saveable too (#2079 review). An untouched Welcome (no buffer or a
   * DEFAULT_SQL echo) stays a no-op: its fallback text never lands on
   * disk. */
  function isSavable(tab: { id: string; kind: string }): boolean {
    return tab.kind === "sql" || workspace.isDirty(tab.id);
  }

  /** Save — writes back to the tab's file; a tab with no file falls
   * through to Save As. */
  async function save(): Promise<void> {
    const tab = workspace.activeTab;
    if (!tab || !isSavable(tab)) return;
    if (tab.filePath) {
      if (await write(tab.id, tab.filePath)) {
        status.setDone(`Saved ${titleForPath(tab.filePath)}`);
      }
      return;
    }
    await saveAs();
  }

  /** Save As — pick a path, write, and rebind the tab to it. */
  async function saveAs(): Promise<void> {
    const tab = workspace.activeTab;
    if (!tab || !isSavable(tab)) return;
    const path = await pickSavePath({
      defaultPath: `${tab.title}.sql`,
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (!path) return; // cancelled
    if (await write(tab.id, path)) {
      // The tab now lives at the new file — rename it to match.
      const next = workspace.tabs.find((t) => t.id === tab.id);
      if (next) next.title = titleForPath(path);
      status.setDone(`Saved ${titleForPath(path)}`);
    }
  }

  return { open, save, saveAs };
}