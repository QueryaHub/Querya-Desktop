/**
 * The SERVERS folders wire (#2108) — the profiles-store parity of Flutter's
 * `FoldersStorage`/LocalDb `folders` table. The frontend owns the folder
 * ids (`folder-<uuid>`) and the duplicate-name check; the commands only
 * persist the outcome.
 */
import { invoke } from "@tauri-apps/api/core";

/** Mirrors Rust `Folder` (snake_case on the wire, like `ConnectionProfile`). */
export type FolderRow = {
  id: string;
  name: string;
  sort_order: number;
};

export async function foldersList(): Promise<FolderRow[]> {
  return invoke<FolderRow[]>("folders_list");
}

/** Insert or replace one folder — create and rename share this path. */
export async function foldersUpsert(id: string, name: string): Promise<void> {
  return invoke("folders_upsert", { id, name });
}

export async function foldersDelete(id: string): Promise<boolean> {
  return invoke<boolean>("folders_delete", { id });
}