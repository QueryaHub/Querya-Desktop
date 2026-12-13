import { invoke } from "@tauri-apps/api/core";

export type StagingApplyRequest = {
  connectionId: string;
  tableName: string;
  schema?: string | null;
  /** #2109: the staged object's tree id — routes the apply transaction
   * to that object's PG database. Absent → the connection's main pool. */
  objectId?: string | null;
  columns: string[];
  primaryKeys: string[];
  /** Row count of the untouched baseline (#2277 delta wire). */
  originalRowCount: number;
  /** Original values of the rows the plan reads: edited + deleted rows. */
  originalRowsDelta: { row: number; values: string[] }[];
  modifiedCells: { row: number; col: number; value: string }[];
  insertedRows: string[][];
  deletedRowIndices: number[];
};

export type ApplyResult = {
  statementsApplied: number;
};

/** Apply staged grid edits in one DB transaction. */
export async function dbApplyStaging(
  request: StagingApplyRequest,
): Promise<ApplyResult> {
  return invoke<ApplyResult>("db_apply_staging", { request });
}
