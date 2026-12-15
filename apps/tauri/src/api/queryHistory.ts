/**
 * #2081: the SQL query history wire — the profiles-store parity of Flutter's
 * `SqlQueryHistoryRepository` (LocalDb `sql_query_history`). The favorites
 * stretch rides the same table as `pinned` rows.
 */
import { invoke } from "@tauri-apps/api/core";

/** Mirrors Rust `SqlHistoryEntry` (snake_case on the wire, like `FolderRow`). */
export type SqlHistoryEntry = {
  id: number;
  connection_id: string;
  sql_text: string;
  /** UTC ISO-8601 — the dialog renders it local-time. */
  recorded_at: string;
  pinned: boolean;
};

/** The dialog's list cap — the store's `K_SQL_HISTORY_CAP` parity. */
export const SQL_HISTORY_LIMIT = 100;

export async function historyRecord(
  connectionId: string,
  sqlText: string,
): Promise<void> {
  return invoke("history_record", { connectionId, sqlText });
}

export async function historyList(
  connectionId: string,
): Promise<SqlHistoryEntry[]> {
  return invoke<SqlHistoryEntry[]>("history_list", {
    connectionId,
    limit: SQL_HISTORY_LIMIT,
  });
}

export async function historyClear(connectionId: string): Promise<void> {
  return invoke("history_clear", { connectionId });
}

/** Pin/unpin one entry — the favorites stretch (#2081). */
export async function historySetPinned(
  id: number,
  pinned: boolean,
): Promise<void> {
  return invoke("history_set_pinned", { id, pinned });
}