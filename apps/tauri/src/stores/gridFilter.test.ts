//! #2084: the quick filter store — bar visibility, debounced evaluation,
//! the worker gate and the staged-edit refresh.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGridFilterStore } from "./gridFilter";
import { useQueryResultStore } from "./queryResult";
import { useGridStagingStore } from "./gridStaging";
import {
  kFilterWorkerCellThreshold,
  resetFilterWorker,
} from "../ui/glide/gridFilterEngine";

function seedRows(rows: unknown[][], columns = ["id", "name"]) {
  const query = useQueryResultStore();
  query.columns = columns;
  query.rows = rows;
  query.rowCount = rows.length;
  const staging = useGridStagingStore();
  staging.attachFromQuery(columns, rows);
}

describe("gridFilter store (#2084)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("toggles the bar and clears through closeBar", () => {
    const filter = useGridFilterStore();
    expect(filter.showBar).toBe(false);
    filter.toggleBar();
    expect(filter.showBar).toBe(true);
    filter.setText("x");
    expect(filter.isFiltered).toBe(true);
    filter.closeBar();
    expect(filter.showBar).toBe(false);
    expect(filter.text).toBe("");
    expect(filter.isFiltered).toBe(false);
  });

  it("filters synchronously below the worker threshold", () => {
    seedRows([
      ["1", "ada"],
      ["2", "bob"],
      ["3", "cara"],
    ]);
    const filter = useGridFilterStore();
    filter.setText("name = ada");
    expect(filter.filteredRows).toEqual([["1", "ada"]]);
    expect(filter.totalRowCount).toBe(3);
    // The match index maps display row → buffer row (the grid's edit path).
    expect(filter.filteredIndices).toEqual([0]);
    filter.setText("name = cara");
    expect(filter.filteredIndices).toEqual([2]);
    filter.setText("");
    expect(filter.filteredIndices).toBeNull();
  });

  it("a broken predicate does not crash — the grid keeps its rows", () => {
    seedRows([
      ["1", "ada"],
      ["2", "bob"],
    ]);
    const filter = useGridFilterStore();
    expect(() => filter.setText("((")).not.toThrow();
    expect(() => filter.setText("name = 'ada")).not.toThrow();
    // The fallback path still yields a usable row set.
    expect(Array.isArray(filter.filteredRows)).toBe(true);
  });

  it("re-evaluates when the result set is replaced (refresh)", async () => {
    seedRows([
      ["1", "ada"],
      ["2", "bob"],
    ]);
    const filter = useGridFilterStore();
    filter.setText("name = ada");
    expect(filter.filteredRows).toEqual([["1", "ada"]]);
    seedRows([
      ["1", "ada"],
      ["2", "bob"],
      ["3", "cara"],
    ]);
    filter.refresh();
    await flushPromises();
    expect(filter.filteredRows).toEqual([["1", "ada"]]);
  });

  it("#2705: displayRows stringifies only the streamed tail, not the matrix", () => {
    const query = useQueryResultStore();
    const filter = useGridFilterStore();
    query.feedEvent({ type: "columns", names: ["id", "name"] });
    query.feedEvent({ type: "rows", rows: [["1", "ada"]], offset: 0 });
    const first = filter.displayRows;
    expect(first).toEqual([["1", "ada"]]);
    // A streamed batch appends in place — the materialized prefix must be
    // REUSED (same array identity), not re-stringified (the O(n²) path).
    query.feedEvent({ type: "rows", rows: [["2", "bob"]], offset: 1 });
    const second = filter.displayRows;
    expect(second).toBe(first);
    expect(second).toEqual([
      ["1", "ada"],
      ["2", "bob"],
    ]);
    // The reducer's columns-reset (rows.length = 0, identity KEPT) must not
    // reuse the stale prefix once the buffer regrows PAST the cached length
    // — the `first` sentinel catches it (a length-only check would splice
    // the new rows onto the old two-row prefix). No read between the reset
    // and the regrow, exactly like a streamed re-run.
    query.feedEvent({ type: "columns", names: ["id", "name"] });
    query.feedEvent({
      type: "rows",
      offset: 0,
      rows: [
        ["0", "n0"],
        ["1", "n1"],
        ["2", "n2"],
      ],
    });
    const third = filter.displayRows;
    expect(third).not.toBe(second);
    expect(third).toEqual([
      ["0", "n0"],
      ["1", "n1"],
      ["2", "n2"],
    ]);
    // A replaced buffer (new identity) rematerializes whole.
    query.rows = [["3", "cara"]];
    const fourth = filter.displayRows;
    expect(fourth).not.toBe(third);
    expect(fourth).toEqual([["3", "cara"]]);
  });

  it("offloads to the worker above the cell-count gate", async () => {
    // #2713 f2 — 2 columns, so the gate needs 100k rows (200_000 cells).
    const rows = Array.from(
      { length: kFilterWorkerCellThreshold / 2 + 5 },
      (_, i) => [String(i), `name${i}`],
    );
    seedRows(rows, ["id", "name"]);
    const filter = useGridFilterStore();

    const post = vi.fn();
    const onMessage = vi.fn();
    const worker = {
      postMessage: post,
      addEventListener: onMessage,
      terminate: vi.fn(),
    } as unknown as Worker;
    vi.stubGlobal("Worker", vi.fn(function () { return worker; }));

    filter.setText("name = name7");
    // Above the threshold: nothing synchronous, a debounced worker request.
    expect(post).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 200));
    expect(post).toHaveBeenCalledOnce();
    const handler = onMessage.mock
      .calls[0]![1] as (ev: { data: { id: number; indices: number[] } }) => void;
    handler({ data: { id: 1, indices: [7] } });
    await flushPromises();
    expect(filter.filteredRows).toEqual([["7", "name7"]]);

    vi.unstubAllGlobals();
  });

  /* #2779 MIN-3 — a worker crash/termination rejects the adaptive promise;
     the store must fall back to the SYNCHRONOUS filter so the match set
     never silently sticks on the old rows. */
  it("falls back to the synchronous filter when the worker errors", async () => {
    const rows = Array.from(
      { length: kFilterWorkerCellThreshold / 2 + 5 },
      (_, i) => [String(i), `name${i}`],
    );
    seedRows(rows, ["id", "name"]);
    const filter = useGridFilterStore();
    resetFilterWorker();

    const post = vi.fn();
    const onEvent = vi.fn();
    const worker = {
      postMessage: post,
      addEventListener: onEvent,
      terminate: vi.fn(),
    } as unknown as Worker;
    vi.stubGlobal("Worker", vi.fn(function () {
      return worker;
    }));

    filter.setText("name = name7");
    await new Promise((r) => setTimeout(r, 200));
    expect(post).toHaveBeenCalledOnce();
    // addEventListener("message", …) is calls[0], ("error", …) calls[1].
    const errorHandler = onEvent.mock
      .calls[1]![1] as (ev: { error?: Error }) => void;
    errorHandler({ error: new Error("worker died") });
    await flushPromises();
    expect(filter.filteredRows).toEqual([["7", "name7"]]);

    vi.unstubAllGlobals();
    resetFilterWorker();
  });
});