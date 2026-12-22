/** Frontend staging buffer — Flutter / Rust `StagingBuffer` parity (cell layer). */

export const NULL_SENTINEL = "\u0000__QUERYA_NULL__\u0000";

export type StagedRowStatus =
  | "unchanged"
  | "modified"
  | "inserted"
  | "deleted";

export type StagedCellStatus = "clean" | "modified";

export class StagingBuffer {
  private columns: string[];
  private originalRows: string[][];
  /**
   * Unmaterialized query rows — stringified on first access, so a query
   * the user never edits costs no `String()` per cell (#2045).
   */
  private lazySource: unknown[][] | null = null;
  private materialized = true;
  private primaryKeys: string[];
  private modifiedCells = new Map<number, Map<number, string>>();
  private insertedRows: string[][] = [];
  private deletedRowIndices = new Set<number>();
  private revision = 0;

  constructor(
    columns: string[],
    rows: string[][],
    primaryKeys: string[] = [],
  ) {
    this.columns = [...columns];
    this.originalRows = rows.map((r) => [...r]);
    this.primaryKeys = [...primaryKeys];
  }

  /** Replace baseline (e.g. after a new query) and clear staged edits. */
  replaceBaseline(
    columns: string[],
    rows: string[][],
    primaryKeys?: string[],
  ): void {
    this.columns = [...columns];
    this.originalRows = rows.map((r) => [...r]);
    this.lazySource = null;
    this.materialized = true;
    if (primaryKeys) this.primaryKeys = [...primaryKeys];
    this.modifiedCells.clear();
    this.insertedRows = [];
    this.deletedRowIndices.clear();
    this.revision += 1;
  }

  /**
   * Lazy baseline from raw query rows (#2045): the string conversion waits
   * for the first read that needs strings (setCell, getCellValue,
   * toApplySnapshot, effectiveRows). Row counts and status queries work
   * without it.
   */
  setLazyBaseline(
    columns: string[],
    rows: unknown[][],
    primaryKeys?: string[],
  ): void {
    this.columns = [...columns];
    this.originalRows = [];
    this.lazySource = rows;
    this.materialized = false;
    if (primaryKeys) this.primaryKeys = [...primaryKeys];
    this.modifiedCells.clear();
    this.insertedRows = [];
    this.deletedRowIndices.clear();
    this.revision += 1;
  }

  private ensureOriginalRows(): string[][] {
    if (!this.materialized && this.lazySource) {
      this.originalRows = rowsToStrings(this.lazySource);
      this.lazySource = null;
      this.materialized = true;
    }
    return this.originalRows;
  }

  /** Baseline length without materializing strings. */
  private baseRowCount(): number {
    return this.materialized
      ? this.originalRows.length
      : (this.lazySource?.length ?? 0);
  }

  getRevision(): number {
    return this.revision;
  }

  getColumns(): string[] {
    return this.columns;
  }

  getPrimaryKeys(): string[] {
    return this.primaryKeys;
  }

  totalRowCount(): number {
    return this.baseRowCount() + this.insertedRows.length;
  }

  isDirty(): boolean {
    return (
      this.modifiedCells.size > 0 ||
      this.insertedRows.length > 0 ||
      this.deletedRowIndices.size > 0
    );
  }

  changeCount(): number {
    let cells = 0;
    for (const m of this.modifiedCells.values()) cells += m.size;
    return cells + this.insertedRows.length + this.deletedRowIndices.size;
  }

  getCellValue(row: number, col: number): string {
    const original = this.ensureOriginalRows();
    if (row < original.length) {
      const staged = this.modifiedCells.get(row)?.get(col);
      if (staged !== undefined) return sanitizeNull(staged);
      return original[row]?.[col] ?? "";
    }
    const insertIdx = row - this.originalRows.length;
    return sanitizeNull(this.insertedRows[insertIdx]?.[col] ?? "");
  }

  rowStatus(row: number): StagedRowStatus {
    if (row >= this.baseRowCount()) {
      return row < this.totalRowCount() ? "inserted" : "unchanged";
    }
    if (this.deletedRowIndices.has(row)) return "deleted";
    const mods = this.modifiedCells.get(row);
    if (mods && mods.size > 0) return "modified";
    return "unchanged";
  }

  cellStatus(row: number, col: number): StagedCellStatus {
    if (
      row < this.baseRowCount() &&
      this.modifiedCells.get(row)?.has(col)
    ) {
      return "modified";
    }
    return "clean";
  }

  setCell(row: number, col: number, value: string): void {
    if (row < 0 || col < 0) return;
    const original = this.ensureOriginalRows();
    if (row < original.length) {
      const orig = original[row]?.[col] ?? "";
      if (value === orig) {
        const map = this.modifiedCells.get(row);
        if (map) {
          map.delete(col);
          if (map.size === 0) this.modifiedCells.delete(row);
          this.revision += 1;
        }
      } else {
        let map = this.modifiedCells.get(row);
        if (!map) {
          map = new Map();
          this.modifiedCells.set(row, map);
        }
        if (map.get(col) !== value) {
          map.set(col, value);
          this.revision += 1;
        }
      }
      return;
    }
    const insertIdx = row - this.baseRowCount();
    const ins = this.insertedRows[insertIdx];
    if (!ins) return;
    while (ins.length <= col) ins.push("");
    if (ins[col] !== value) {
      ins[col] = value;
      this.revision += 1;
    }
  }

  setCellNull(row: number, col: number): void {
    this.setCell(row, col, NULL_SENTINEL);
  }

  toggleDeleteRow(row: number): void {
    if (row < 0) return;
    if (row < this.baseRowCount()) {
      if (this.deletedRowIndices.has(row)) this.deletedRowIndices.delete(row);
      else this.deletedRowIndices.add(row);
      this.revision += 1;
    } else {
      const insertIdx = row - this.baseRowCount();
      if (insertIdx >= 0 && insertIdx < this.insertedRows.length) {
        this.insertedRows.splice(insertIdx, 1);
        this.revision += 1;
      }
    }
  }

  revertAll(): void {
    if (!this.isDirty()) return;
    this.modifiedCells.clear();
    this.insertedRows = [];
    this.deletedRowIndices.clear();
    this.revision += 1;
  }

  addRow(initial?: string[]): number {
    const row =
      initial ?? Array.from({ length: this.columns.length }, () => "");
    this.insertedRows.push([...row]);
    this.revision += 1;
    return this.totalRowCount() - 1;
  }

  /** Snapshot for `db_apply_staging` IPC. */
  toApplySnapshot(): {
    columns: string[];
    primaryKeys: string[];
    originalRowCount: number;
    originalRowsDelta: { row: number; values: string[] }[];
    modifiedCells: { row: number; col: number; value: string }[];
    insertedRows: string[][];
    deletedRowIndices: number[];
  } {
    const modifiedCells: { row: number; col: number; value: string }[] = [];
    for (const [row, cols] of this.modifiedCells) {
      for (const [col, value] of cols) {
        modifiedCells.push({ row, col, value });
      }
    }
    const original = this.ensureOriginalRows();
    // #2277: delta wire — only the rows the apply plan reads (edited +
    // deleted) carry values; a 5000-row table with three edits ships three.
    const deltaRows = new Set<number>([
      ...this.modifiedCells.keys(),
      ...this.deletedRowIndices,
    ]);
    const originalRowsDelta = [...deltaRows]
      .sort((a, b) => a - b)
      .map((row) => ({ row, values: [...(original[row] ?? [])] }));
    return {
      columns: [...this.columns],
      primaryKeys: [...this.primaryKeys],
      originalRowCount: original.length,
      originalRowsDelta,
      modifiedCells,
      insertedRows: this.insertedRows.map((r) => [...r]),
      deletedRowIndices: [...this.deletedRowIndices],
    };
  }

  setPrimaryKeys(keys: string[]): void {
    this.primaryKeys = [...keys];
    this.revision += 1;
  }

  /** Effective grid values (deleted rows kept for strike-through). */
  /**
   * Effective grid values (deleted rows kept for strike-through).
   * Copy-on-write (#2045): only edited rows are cloned — unedited rows are
   * shared with the baseline, and nothing mutates them in place (edits go
   * through modifiedCells).
   */
  effectiveRows(): string[][] {
    const original = this.ensureOriginalRows();
    const out: string[][] = [];
    for (let r = 0; r < original.length; r++) {
      const mods = this.modifiedCells.get(r);
      if (mods) {
        const row = [...(original[r] ?? [])];
        for (const [c, v] of mods) {
          if (c < row.length) row[c] = sanitizeNull(v);
        }
        out.push(row);
      } else {
        out.push(original[r] ?? []);
      }
    }
    for (const ins of this.insertedRows) {
      out.push(ins.map(sanitizeNull));
    }
    return out;
  }
}

function sanitizeNull(value: string): string {
  return value === NULL_SENTINEL ? "NULL" : value;
}

/** Coerce query result cells to staging strings. */
export function rowsToStrings(rows: unknown[][]): string[][] {
  return rows.map((row) =>
    row.map((cell) => {
      if (cell === null || cell === undefined) return "NULL";
      if (typeof cell === "string") return cell;
      if (typeof cell === "number" || typeof cell === "boolean") {
        return String(cell);
      }
      return JSON.stringify(cell);
    }),
  );
}
