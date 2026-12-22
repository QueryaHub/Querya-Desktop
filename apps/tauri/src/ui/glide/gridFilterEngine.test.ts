//! #2084: the quick-filter grammar engine — Flutter grid_filter_engine parity.
//! Covers the predicate grammar (AND/OR/NOT/BETWEEN/IN/LIKE + comparisons),
//! the free-text fallback and the worker-offload threshold behaviour.
import { describe, expect, it, vi } from "vitest";
import {
  filterRowIndices,
  filterRowIndicesAdaptive,
  kFilterWorkerCellThreshold,
  resetFilterWorker,
} from "./gridFilterEngine";

/* #2713 f2 — the worker gate counts payload CELLS (rows × cols), not
   rows: build gate-crossing matrices at the audit's 20-column shape. */
const GATE_COLS = 20;
const gateRows = (rowCount: number): string[][] =>
  Array.from({ length: rowCount }, (_, i) =>
    Array.from({ length: GATE_COLS }, (_, c) =>
      c === 0 ? String(i) : `x${i}_${c}`,
    ),
  );

const COLUMNS = ["id", "name", "status"];
const ROWS: string[][] = [
  ["1", "ada", "ACTIVE"],
  ["2", "bob", "INACTIVE"],
  ["3", "cara", "ACTIVE"],
  ["4", "dan", "PENDING"],
  ["5", "eve", "ACTIVE"],
];

const match = (text: string) =>
  filterRowIndices(text, COLUMNS, ROWS);

describe("gridFilterEngine — predicate grammar (#2084)", () => {
  it("returns every row for empty text / empty inputs", () => {
    expect(match("   ")).toEqual([0, 1, 2, 3, 4]);
    expect(filterRowIndices("x = 1", [], ROWS)).toEqual([0, 1, 2, 3, 4]);
    expect(filterRowIndices("x = 1", COLUMNS, [])).toEqual([]);
  });

  it("equality, inequality and comparison operators", () => {
    expect(match("status = ACTIVE")).toEqual([0, 2, 4]);
    expect(match("status != ACTIVE")).toEqual([1, 3]);
    expect(match("status = active")).toEqual([0, 2, 4]); // case-insensitive text
  });

  it("numeric comparison parses cells as numbers", () => {
    const rows = [["1"], ["5"], ["10"]];
    expect(filterRowIndices("id > 4", ["id"], rows)).toEqual([1, 2]);
    expect(filterRowIndices("id <= 5", ["id"], rows)).toEqual([0, 1]);
  });

  it("AND / OR / NOT and parentheses", () => {
    expect(match("status = ACTIVE AND name = ada")).toEqual([0]);
    expect(match("status = INACTIVE OR name = dan")).toEqual([1, 3]);
    expect(match("NOT status = ACTIVE")).toEqual([1, 3]);
    expect(match("(status = INACTIVE OR name = dan) AND id != 99")).toEqual([
      1, 3,
    ]);
  });

  it("implicit AND between juxtaposed clauses", () => {
    expect(match("status = ACTIVE name = ada")).toEqual([0]);
  });

  /* #2686 m8 — IDENTIFIER_RE is ASCII-only, so a bare CJK column name
     used to fail the column match and degrade the whole expression to
     free text (which then matches nothing). */
  it("a bare CJK column name parses as an identifier", () => {
    const cols = ["id", "名前"];
    const rows = [
      ["1", "ユーザー名"],
      ["2", "email"],
    ];
    expect(filterRowIndices("名前 = email", cols, rows)).toEqual([1]);
  });

  /* #2686 m8 review — the widened identifier class must still stop at the
     comparison operator in the spaceless form (no free-text swallow). */
  it("a spaceless identifier stops at the operator", () => {
    expect(match("id=1")).toEqual([0]);
    expect(match("status=ACTIVE")).toEqual([0, 2, 4]);
  });

  it("IN / NOT IN lists (quoted and bare)", () => {
    expect(match("status IN ('ACTIVE', 'PENDING')")).toEqual([0, 2, 3, 4]);
    expect(match("status IN (ACTIVE)")).toEqual([0, 2, 4]);
    expect(match("status NOT IN ('ACTIVE')")).toEqual([1, 3]);
  });

  it("BETWEEN x AND y", () => {
    const rows = [["10"], ["20"], ["30"], ["40"]];
    expect(filterRowIndices("id BETWEEN 15 AND 35", ["id"], rows)).toEqual([
      1, 2,
    ]);
    expect(filterRowIndices("name BETWEEN 'b' AND 'd'", ["name"], [["a"], ["b"], ["c"], ["e"]])).toEqual([1, 2]);
  });

  it("LIKE / ILIKE wildcards (% and _), NOT LIKE", () => {
    expect(match("name LIKE 'a%'")).toEqual([0]);
    expect(match("name LIKE '_a%'")).toEqual([2, 3]); // '_a%' — cara/dan
    expect(match("status LIKE 'active'")).toEqual([]); // LIKE is case-sensitive
    expect(match("status ILIKE 'active'")).toEqual([0, 2, 4]);
    expect(match("name NOT LIKE 'a%'")).toEqual([1, 2, 3, 4]);
  });

  it("IS NULL / IS NOT NULL", () => {
    const rows = [["1"], ["NULL"], [""], ["2"]];
    expect(filterRowIndices("id IS NULL", ["id"], rows)).toEqual([1, 2]);
    expect(filterRowIndices("id IS NOT NULL", ["id"], rows)).toEqual([0, 3]);
  });

  it("quoted column names", () => {
    expect(match('"status" = "ACTIVE"')).toEqual([0, 2, 4]);
  });

  it("free-text substring search across all cells", () => {
    expect(match("da")).toEqual([0, 3]); // 'ada' and 'dan'
    // Two bare terms are an implicit AND — one row must hold both.
    expect(match("ACTIVE inactive")).toEqual([1]);
  });

  it("falls back to multi-term substring on a parse error (no crash)", () => {
    // A dangling operator: the catch-all fallback matches the terms.
    expect(match("status && =")).toEqual([]); // 'status'/'=' match no cell
    // An unterminated quote falls back the same way.
    expect(match("name = 'ada")).toEqual([0]);
    // A predicate whose column is unknown tokenises as free text.
    expect(match("nosuchcol = 1")).toEqual([]);
  });

  it("parse-error surface keeps the grid alive (no throw)", () => {
    expect(() => match("((")).not.toThrow();
    expect(() => match("status IN (")).not.toThrow();
    expect(() => match("name BETWEEN 5")).not.toThrow();
  });
});

describe("worker offload (#2084)", () => {
  it("stays synchronous below the cell-count gate", async () => {
    // floor((200k-1)/20) rows × 20 cols = 199_980 cells < the gate.
    const rows = gateRows(Math.floor((kFilterWorkerCellThreshold - 1) / GATE_COLS));
    const post = vi.fn();
    vi.stubGlobal("Worker", vi.fn(function () {
      return { postMessage: post, addEventListener: vi.fn(), terminate: vi.fn() };
    }));
    resetFilterWorker();
    const indices = await filterRowIndicesAdaptive(
      "id = 5",
      Array.from({ length: GATE_COLS }, (_, c) => (c === 0 ? "id" : `c${c}`)),
      rows,
    );
    expect(indices).toEqual([5]);
    expect(post).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    resetFilterWorker();
  });

  it("offloads to the worker at or above the cell-count gate", async () => {
    // Exactly the gate: 10_000 rows × 20 cols = 200_000 cells.
    const rows = gateRows(kFilterWorkerCellThreshold / GATE_COLS);
    const cols = Array.from({ length: GATE_COLS }, (_, c) => (c === 0 ? "id" : `c${c}`));
    const post = vi.fn();
    const onMessage = vi.fn();
    const worker = {
      postMessage: post,
      addEventListener: onMessage,
      terminate: vi.fn(),
    } as unknown as Worker;
    const Ctor = vi.fn(function () { return worker; });
    vi.stubGlobal("Worker", Ctor);
    resetFilterWorker();

    const pending = filterRowIndicesAdaptive("id = 7", cols, rows);
    expect(Ctor).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
    // Resolve through the worker's message listener.
    const handler = onMessage.mock
      .calls[0]![1] as (ev: { data: { id: number; indices: number[] } }) => void;
    handler({ data: { id: 1, indices: [7] } });
    expect(await pending).toEqual([7]);

    vi.unstubAllGlobals();
    resetFilterWorker();
  });

  /* #2779 MIN-3 — a crashed/terminated worker answers NOTHING: the parked
     request must REJECT (the store falls back to the synchronous filter),
     and the dead worker must be dropped so the next filter recreates it. */
  it("a worker error rejects the parked request and drops the worker", async () => {
    const rows = gateRows(kFilterWorkerCellThreshold / GATE_COLS + 1);
    const cols = Array.from({ length: GATE_COLS }, (_, c) => (c === 0 ? "id" : `c${c}`));
    const post = vi.fn();
    const onEvent = vi.fn();
    const terminate = vi.fn();
    const worker = {
      postMessage: post,
      addEventListener: onEvent,
      terminate,
    } as unknown as Worker;
    const Ctor = vi.fn(function () {
      return worker;
    });
    vi.stubGlobal("Worker", Ctor);
    resetFilterWorker();

    const pending = filterRowIndicesAdaptive("id = 7", cols, rows);
    expect(post).toHaveBeenCalledOnce();
    // addEventListener("message", …) is calls[0], ("error", …) calls[1].
    const errorHandler = onEvent.mock
      .calls[1]![1] as (ev: { error?: Error; message?: string }) => void;
    errorHandler({ error: new Error("worker OOM") });
    await expect(pending).rejects.toThrow("worker OOM");
    expect(terminate).toHaveBeenCalledOnce();

    // The next filter gets a FRESH worker, not the dead one.
    const second = filterRowIndicesAdaptive("id = 8", cols, rows);
    expect(Ctor).toHaveBeenCalledTimes(2);
    const messageHandler = onEvent.mock
      .calls[2]![1] as (ev: { data: { id: number; indices: number[] } }) => void;
    // The ids come from the module-global counter — read the real one.
    const secondId = post.mock.calls[1]![0].id as number;
    messageHandler({ data: { id: secondId, indices: [8] } });
    expect(await second).toEqual([8]);

    vi.unstubAllGlobals();
    resetFilterWorker();
  });

  it("returns the identity index list for empty text (no worker)", async () => {
    const rows = [["a"], ["b"]];
    const post = vi.fn();
    const worker = {
      postMessage: post,
      addEventListener: vi.fn(),
      terminate: vi.fn(),
    } as unknown as Worker;
    vi.stubGlobal("Worker", vi.fn(function () { return worker; }));
    resetFilterWorker();
    expect(await filterRowIndicesAdaptive("  ", ["c"], rows)).toEqual([0, 1]);
    expect(post).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    resetFilterWorker();
  });
});
describe("lowered-matrix cache (#2723)", () => {
  it("extends the cached lowering when the SAME rows array grows", () => {
    // The gridFilter store materializes displayRows IN PLACE during a
    // stream — the WeakMap entry must extend, not serve a stale prefix.
    const rows: string[][] = [["a"], ["B"]];
    expect(filterRowIndices("b", ["c"], rows)).toEqual([1]);
    rows.push(["C"], ["d"]);
    expect(filterRowIndices("c", ["c"], rows)).toEqual([2]);
    expect(filterRowIndices("d", ["c"], rows)).toEqual([3]);
  });

  it("rebuilds when the head row is replaced under the same identity", () => {
    // #2705's columns-reset sentinel, mirrored: identity kept, contents swapped.
    const rows: string[][] = [["a"], ["b"]];
    expect(filterRowIndices("a", ["c"], rows)).toEqual([0]);
    rows[0] = ["z"];
    rows.length = 1; // shrink-then-grow keeps the WeakMap entry alive
    rows.push(["b"]);
    expect(filterRowIndices("z", ["c"], rows)).toEqual([0]);
    expect(filterRowIndices("a", ["c"], rows)).toEqual([]);
  });
});
