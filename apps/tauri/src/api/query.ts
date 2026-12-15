import { Channel, invoke } from "@tauri-apps/api/core";
import type { ConnectionError } from "./connection";

export type QueryEvent =
  | { type: "columns"; names: string[] }
  | { type: "rows"; rows: unknown[][]; offset: number }
  | {
      type: "done";
      row_count: number;
      truncated: boolean;
      affected_rows?: number | null;
      elapsed_ms: number;
    }
  | { type: "error"; error: ConnectionError };

export type QueryEventHandler = (event: QueryEvent) => void;

/** Stream SQL results over a Tauri Channel. */
export async function dbExecuteQuery(
  id: string,
  sql: string,
  onEvent: QueryEventHandler,
  opts?: {
    limit?: number;
    /** #2039: the per-driver statement budget in seconds — `0` is the
     * UI's "No limit"; absent keeps the backend's global default (#2022). */
    timeoutSecs?: number | null;
    confirmed?: boolean;
    /** #2109: the selected object's tree id — routes the stream to that
     * object's PG database (sibling pool). Absent → the connection's own
     * database. */
    objectId?: string | null;
  },
): Promise<void> {
  const channel = new Channel<QueryEvent>();
  channel.onmessage = onEvent;
  await invoke("db_execute_query", {
    id,
    sql,
    limit: opts?.limit ?? null,
    timeoutSecs: opts?.timeoutSecs ?? null,
    confirmed: opts?.confirmed ?? false,
    objectId: opts?.objectId ?? null,
    onEvent: channel,
  });
}

/** #2036: cancels the connection's running UI query — the driver reacts
 * (pg cancel key / mysql KILL QUERY / sqlite interrupt) and the stream
 * ends; `false` when no stream is running for the connection. */
export async function dbCancelQuery(id: string): Promise<boolean> {
  return invoke<boolean>("db_cancel_query", { id });
}
