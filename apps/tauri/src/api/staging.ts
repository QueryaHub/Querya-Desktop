import { invoke } from "@tauri-apps/api/core";

export type StagingApplyRequest = {
  connectionId: string;
  tableName: string;
  /* #2709 — required-and-nullable, not optional-and-nullable: Rust's
   * StagingApplyRequest.schema is Option WITHOUT #[serde(default)], so
   * the field must be present on the wire (null included); the producer
   * (gridStaging.buildApplyRequest) always writes `t.schema ?? null`. */
  schema: string | null;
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
  /** #2087: the DML preview dialog's EDITED statements — when present the
   * apply executes THESE verbatim (one transaction) instead of
   * regenerating the plan from the buffer. Absent → the plan path. */
  scriptStatements?: string[];
};

export type ApplyResult = {
  statementsApplied: number;
  /** Summed rowcounts (#2545) — 0 means every WHERE matched nothing. */
  rowsAffected: number;
  /** Statements whose rowcount was 0 (#2545 review) — the gate the sum
   * hides: one concurrent miss among several statements still totals > 0. */
  unmatchedStatements: number;
};

/** One generated statement of a preview plan (#2087). */
export type StagingPreviewStatement = {
  mutationType: "insert" | "update" | "delete";
  sql: string;
  description: string;
};

/** The DML preview dialog's plan payload (#2087 — Rust `StagingPreview`). */
export type StagingPreview = {
  dialect: "postgres" | "mysql" | "sqlite";
  tableName: string;
  schema: string | null;
  statements: StagingPreviewStatement[];
  hasPrimaryKey: boolean;
  /** The BEGIN…COMMIT script the dialog pre-fills its editor with. */
  transactionSql: string;
};

/** Apply staged grid edits in one DB transaction. */
export async function dbApplyStaging(
  request: StagingApplyRequest,
): Promise<ApplyResult> {
  return invoke<ApplyResult>("db_apply_staging", { request });
}

/** Generate the apply's mutation plan WITHOUT applying (#2087 preview). */
export async function dbPreviewStaging(
  request: StagingApplyRequest,
): Promise<StagingPreview> {
  return invoke<StagingPreview>("db_preview_staging", { request });
}
