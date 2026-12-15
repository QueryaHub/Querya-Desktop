import { defineStore } from "pinia";
import { computed, reactive } from "vue";
import { foldersDelete, foldersList, foldersUpsert } from "../api/folders";
import { useShellStatusStore } from "./shellStatus";

/** The pre-#2108 localStorage key — read once on hydrate to seed the
 * profiles store, then removed (Flutter migrated its legacy folders.json
 * the same way). */
const LEGACY_STORAGE_KEY = "querya.folders.v1";

export type ConnectionFolder = {
  id: string;
  name: string;
  /** Expanded in the SERVERS tree. */
  expanded: boolean;
};

type Stored = { folders: { id: string; name: string }[] };

function readLegacy(): ConnectionFolder[] {
  // Read outside the try so a parse failure can log the raw value (#2131).
  const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
  try {
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Stored;
    return (parsed.folders ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      expanded: true,
    }));
  } catch (err) {
    // Corrupted or stale storage used to erase every folder silently; the
    // status bar names the reset and the console keeps the raw value.
    console.warn("querya.folders: reset to empty", err, raw);
    useShellStatusStore().setError(
      "Connection folders could not be read — reset to empty",
    );
    return [];
  }
}

function newId(): string {
  return `folder-${crypto.randomUUID()}`;
}

/** Persist a mutation to the profiles store; a failed write names itself
 * on the status bar instead of vanishing (the #2131 reset message is the
 * load-path's job, this is the write-path's). */
function report(err: unknown): void {
  console.warn("querya.folders: persist failed", err);
  useShellStatusStore().setError(
    `Connection folders could not be saved — ${err instanceof Error ? err.message : String(err)}`,
  );
}

/** SERVERS tree folders, persisted in the profiles store (#2108 — Flutter
 * `FoldersStorage`/LocalDb parity; the localStorage era is over, the legacy
 * key migrates once on hydrate). Mutations update the reactive list first
 * and persist after — the tree must not wait on the round trip. */
export const useFoldersStore = defineStore("folders", () => {
  const folders = reactive<ConnectionFolder[]>([]);
  let hydrated = false;

  const byId = computed(() => {
    const map = new Map<string, ConnectionFolder>();
    for (const f of folders) map.set(f.id, f);
    return map;
  });

  /** Load from the profiles store, seeding the legacy localStorage key once.
   * Idempotent — App.vue calls it on mount, and a second call is a no-op. */
  async function hydrate(): Promise<void> {
    if (hydrated) return;
    try {
      const rows = await foldersList();
      if (rows.length === 0) {
        const legacy = readLegacy();
        if (legacy.length > 0) {
          for (const f of legacy) await foldersUpsert(f.id, f.name);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
        }
        rows.push(...(await foldersList()));
      }
      folders.splice(
        0,
        folders.length,
        ...rows.map((r) => ({ id: r.id, name: r.name, expanded: true })),
      );
      hydrated = true;
    } catch (err) {
      report(err);
    }
  }

  function create(name: string): ConnectionFolder {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Folder name is empty");
    if (folders.some((f) => f.name.toLowerCase() === trimmed.toLowerCase())) {
      throw new Error(`Folder "${trimmed}" already exists`);
    }
    const folder: ConnectionFolder = {
      id: newId(),
      name: trimmed,
      expanded: true,
    };
    folders.push(folder);
    void foldersUpsert(folder.id, folder.name).catch(report);
    return folder;
  }

  function remove(id: string) {
    const i = folders.findIndex((f) => f.id === id);
    if (i >= 0) folders.splice(i, 1);
    void foldersDelete(id).catch(report);
  }

  function rename(id: string, name: string) {
    // #2293 S13: the byId map exists — O(1) lookup instead of a scan.
    const f = byId.value.get(id);
    if (!f) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    // create()'s duplicate gate — case-insensitive, excluding self (#2108
    // review). The DB's UNIQUE is case-sensitive; the store gate is the
    // stricter of the two, so the constraint only catches direct writes.
    if (
      folders.some(
        (o) => o.id !== id && o.name.toLowerCase() === trimmed.toLowerCase(),
      )
    ) {
      throw new Error(`Folder "${trimmed}" already exists`);
    }
    const prev = f.name;
    f.name = trimmed;
    void foldersUpsert(id, trimmed).catch((err) => {
      // A rejected write restores the old name — the optimistic rename
      // must not outlive the failure (#2108 review).
      f.name = prev;
      report(err);
    });
  }

  // Expand toggles are view state — they never touch the store (#2108
  // keeps the old localStorage watcher's rule: id/name persistence only).

  function toggleExpanded(id: string) {
    const f = byId.value.get(id);
    if (f) f.expanded = !f.expanded;
  }

  function setExpanded(id: string, expanded: boolean) {
    const f = byId.value.get(id);
    if (f) f.expanded = expanded;
  }

  /** Seed a sample folder once for Demo UX if none exist. */
  function ensureDemoFolder(): ConnectionFolder {
    const existing = folders.find((f) => f.name === "Samples");
    if (existing) return existing;
    return create("Samples");
  }

  return {
    folders,
    byId,
    hydrate,
    create,
    remove,
    rename,
    toggleExpanded,
    setExpanded,
    ensureDemoFolder,
  };
});