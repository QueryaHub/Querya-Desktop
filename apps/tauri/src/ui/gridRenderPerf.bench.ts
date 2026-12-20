//! #2711 F1/F2 + #2723 f1 + #2713 f3 probe-verification bench — the
//! magnitudes the inventories derive from complexity, measured on the
//! real functions:
//!   • #2711 F1 — 5k×20 grid + filter active: the cellToText share of one
//!     render and the full-grid damage (fresh row identities per re-map);
//!   • #2711 F2 — the relations re-walk per idle-sweep step over the live
//!     querya-dev PG tree (probe fixtures, 281 nodes);
//!   • #2723 f1 — the 50k-row stream replay profile (256-row batches, the
//!     Rust DEFAULT_BATCH): cellToText + refresh calls per batch;
//!   • worker clone — structuredClone cost 5k×20 vs 10k×20 on the main
//!     thread (#2713 f2's 200k-cell gate: 10k×20 sits exactly at it);
//!   • #2713 f3 — the selectionValues extraction the eager per-step path
//!     paid (one drag band vs a full-grid selection).
//! Run: `pnpm vitest bench`. jsdom timings are a scope proxy (no real frame
//! clock — the #2630 renderPerf.bench precedent): the numbers measure how
//! much work one render/batch does, not the frame cadence around it.
import { describe, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  cellToText,
  filterRowIndices,
  kFilterWorkerCellThreshold,
} from "./glide/gridFilterEngine";
import { damagedCells } from "./glide/gridDamage";
import { selectionValues } from "./glide/gridCalc";
import { applyQueryEvent, emptyAccumulatedQuery } from "../api/queryAccumulate";
import { useQueryResultStore } from "../stores/queryResult";
import { useGridFilterStore } from "../stores/gridFilter";
import { useObjectTreeStore, type TreeUiNode } from "../stores/objectTree";
import { useShellNavStore } from "../stores/shellNav";
import fixtures from "../../probe/fixtures.json";

/** The bench functions return void (BenchFunction) — the sink keeps the
 * computed value alive for the optimizer AND proves the work ran. */
let sink: number | undefined;

/* ------------------------------------------------------------------ */
/* Fixtures — the real shapes: 20 columns of mixed cells, the Rust      */
/* stream batch size, a free-text filter (the #2723 f3 lowercase path).  */
/* ------------------------------------------------------------------ */

const COLS = 20;
const COLUMN_NAMES = Array.from({ length: COLS }, (_, c) => `col_${c}`);
/** "filter active" for every bench below — free-text branch. */
const FILTER_TEXT = "value_42";
/** postgres_query.rs DEFAULT_BATCH — the stream batch the UI replays per. */
const STREAM_BATCH = 256;
const STREAM_ROWS = 50_000;

/** Mixed cells — text/number/bool/NULL: every cellToText branch. */
function mixedCell(r: number, c: number): unknown {
  switch ((r * 7 + c * 3) % 10) {
    case 0:
      return null;
    case 1:
      return r * 1000 + c;
    case 2:
      return true;
    default:
      return `value_${r}_${c}`;
  }
}

function makeRawRows(n: number): unknown[][] {
  return Array.from({ length: n }, (_, r) =>
    Array.from({ length: COLS }, (_, c) => mixedCell(r, c)),
  );
}

const RAW_5K = makeRawRows(5_000);
const RAW_50K = makeRawRows(STREAM_ROWS);

/* ------------------------------------------------------------------ */
/* #2711 F1 — displayRows re-maps the whole buffer per revision bump;   */
/* new row identities per re-map revert the #2283 damage to full-grid.  */
/* ------------------------------------------------------------------ */

describe("#2711 F1 — 5k×20 grid, filter active: one render's cost", () => {
  setActivePinia(createPinia());
  const q = useQueryResultStore();
  q.setSnapshot({ columns: COLUMN_NAMES, rows: RAW_5K });
  const f = useGridFilterStore();

  /** A stream batch's only store effect on an existing buffer: bump. */
  const bump = () =>
    q.feedEvent({ type: "rows", rows: [], offset: q.rowCount });

  // One mapped matrix reused by the filter/damage benches — the exact
  // output shape displayRows produces (string[][] of 5k rows × 20).
  const mapped5k = f.displayRows;

  // vitest 5: `bench` is a test-context fixture (register + .run()), no
  // longer a top-level export — #2734 wave 1.
  it("displayRows re-map — 5k×20 = 100k cellToText per invalidation", async ({ bench }) => {
    await bench(
      "displayRows re-map — 5k×20 = 100k cellToText per invalidation",
      () => {
        bump();
        sink = f.displayRows.length;
      },
    ).run();
  });

  it("filter eval — filterRowIndices over the 5k mapped rows", async ({ bench }) => {
    await bench(
      "filter eval — filterRowIndices over the 5k mapped rows",
      () => {
        sink = filterRowIndices(FILTER_TEXT, COLUMN_NAMES, mapped5k).length;
      },
    ).run();
  });

  // F1 second-order: ResultDataEditor diffs row identities — a fresh
  // matrix per re-map damages EVERY row (5k×20 = 100k cells). #2705:
  // damagedCells pushes {cell:[c,r]} directly (2 allocations per cell,
  // the intermediate tuple pass is gone) — this prices that path.
  let prev = mapped5k;
  it("full-grid damage — fresh identities: damagedCells {cell} pushes", async ({ bench }) => {
    await bench(
      "full-grid damage — fresh identities: damagedCells {cell} pushes",
      () => {
        bump();
        const next = f.displayRows;
        const cells = damagedCells(prev, next, COLS);
        prev = next;
        sink = cells.length;
      },
    ).run();
  });

  // The contrast #2283 was built for: a staged single-row edit replaces
  // ONE row array — the identity diff damages 20 tuples, not 100k.
  const stagedNext = mapped5k.map((r, i) => (i === 42 ? [...r] : r));
  it("staged single-row edit — identity diff damages 20 tuples", async ({ bench }) => {
    await bench(
      "staged single-row edit — identity diff damages 20 tuples",
      () => {
        sink = damagedCells(mapped5k, stagedNext, COLS).length;
      },
    ).run();
  });

  // One render end-to-end (JS scope): the re-map + the filter evaluation
  // the per-batch watch triggers + the full-grid damage. The cellToText
  // share = re-map bench ms ÷ this bench ms.
  let prevFull = mapped5k;
  it("ONE render — re-map + filter eval + full-grid damage", async ({ bench }) => {
    await bench("ONE render — re-map + filter eval + full-grid damage", () => {
      bump();
      const rowsNow = f.displayRows;
      const matches = filterRowIndices(FILTER_TEXT, COLUMN_NAMES, rowsNow).length;
      const cells = damagedCells(prevFull, rowsNow, COLS);
      prevFull = rowsNow;
      sink = matches + cells.length;
    }).run();
  });
});

/* ------------------------------------------------------------------ */
/* #2723 f1 — every batch replays the WHOLE pipeline: queryAccumulate    */
/* appends in place (fixed), but displayRows re-strings the ENTIRE       */
/* accumulated buffer and filter.refresh re-evaluates the whole matrix.  */
/* Σ over batches ≈ O(n²/batch) — this bench counts and times it.       */
/* ------------------------------------------------------------------ */

describe("#2723 f1 — 50k-row stream, 256-row batches: replay profile", () => {
  const batches: unknown[][][] = [];
  for (let i = 0; i < STREAM_ROWS; i += STREAM_BATCH) {
    batches.push(RAW_50K.slice(i, i + STREAM_BATCH));
  }

  let reported = false;
  it(
    "whole stream — Σ full-buffer re-map + filter eval per batch",
    // 195 batches × full-buffer re-map ≈ 10.3 s per sample in jsdom — the
    // bench runs its full sample count (tinybench defaults: 16 warmup + 64
    // iterations ≈ 825 s), far past the 60 s default test timeout; the 600 s
    // round measured 814 s wall and still timed out, so 1200 s.
    { timeout: 1_200_000 },
    async ({ bench }) => {
    await bench(
      "whole stream — Σ full-buffer re-map + filter eval per batch",
      () => {
        const acc = emptyAccumulatedQuery();
        acc.columns = COLUMN_NAMES;
        let cellCalls = 0;
        for (const batch of batches) {
          applyQueryEvent(acc, { type: "rows", rows: batch, offset: acc.rows.length });
          // gridFilter.displayRows parity — the full-buffer re-map per bump.
          const rowsNow = acc.rows.map((row) =>
            row.map((cell) => {
              cellCalls += 1;
              return cellToText(cell);
            }),
          );
          // ResultGrid's per-batch watch → filter.refresh() (filter active).
          sink = filterRowIndices(FILTER_TEXT, COLUMN_NAMES, rowsNow).length;
        }
        if (!reported) {
          reported = true;
          console.log(
            `[stream] batches=${batches.length} cellToText=${cellCalls} refreshEvals=${batches.length} matched=${sink}`,
          );
        }
      },
    ).run();
    },
  );

  // Late-stream steady state: one batch's replay over 25k accumulated rows
  // — the per-batch cost the O(n²/batch) curve reaches at the tail.
  const lateRows = makeRawRows(25_000);
  it("one batch at 25k accumulated rows — late-stream per-batch cost", async ({ bench }) => {
    await bench(
      "one batch at 25k accumulated rows — late-stream per-batch cost",
      () => {
        const rowsNow = lateRows.map((row) => row.map(cellToText));
        sink = filterRowIndices(FILTER_TEXT, COLUMN_NAMES, rowsNow).length;
      },
    ).run();
  });
});

/* ------------------------------------------------------------------ */
/* Worker clone — #2713 f2 gates the worker on payload CELLS            */
/* (rows × cols ≥ kFilterWorkerCellThreshold); at/above the gate every  */
/* dispatch copies the whole row matrix twice: rows.map(r => [...r]) on */
/* the main thread, then structuredClone inside postMessage. Both sizes  */
/* below stay measured — they are what the sync path avoids paying.     */
/* ------------------------------------------------------------------ */

describe(`worker clone — structuredClone at the ${kFilterWorkerCellThreshold}-cell gate (10k rows × 20 cols)`, () => {
  const m5 = RAW_5K.map((row) => row.map(cellToText));
  const m10 = makeRawRows(10_000).map((row) => row.map(cellToText));

  it("row copy 5k×20 — rows.map(r => [...r])", async ({ bench }) => {
    await bench("row copy 5k×20 — rows.map(r => [...r])", () => {
      sink = m5.map((r) => [...r]).length;
    }).run();
  });
  it("structuredClone 5k×20", async ({ bench }) => {
    await bench("structuredClone 5k×20", () => {
      sink = structuredClone(m5).length;
    }).run();
  });
  it("worker request build 5k×20 — copy + structuredClone", async ({ bench }) => {
    await bench("worker request build 5k×20 — copy + structuredClone", () => {
      sink = structuredClone(m5.map((r) => [...r])).length;
    }).run();
  });

  it("row copy 10k×20 — rows.map(r => [...r])", async ({ bench }) => {
    await bench("row copy 10k×20 — rows.map(r => [...r])", () => {
      sink = m10.map((r) => [...r]).length;
    }).run();
  });
  it("structuredClone 10k×20", async ({ bench }) => {
    await bench("structuredClone 10k×20", () => {
      sink = structuredClone(m10).length;
    }).run();
  });
  it("worker request build 10k×20 — copy + structuredClone", async ({ bench }) => {
    await bench("worker request build 10k×20 — copy + structuredClone", () => {
      sink = structuredClone(m10.map((r) => [...r])).length;
    }).run();
  });
});

/* ------------------------------------------------------------------ */
/* #2713 f3 — the calc bar's selection extraction. The eager path ran    */
/* selectionValues per selection-change STEP: a drag pays Σ(steps ×     */
/* selected cells) of cellText (#2713 estimated 2.5M over a full-grid   */
/* drag). The fix moved the extraction inside ResultGrid's 60 ms stats   */
/* timer — once per settle — so these benches price ONE extraction.      */
/* ------------------------------------------------------------------ */

describe("#2713 f3 — selection extraction, 5k×20 grid", () => {
  it("selectionValues — one 200-row drag band (4k cellText)", async ({ bench }) => {
    await bench("selectionValues — one 200-row drag band (4k cellText)", () => {
      sink = selectionValues(RAW_5K, [
        { x: 0, y: 2_400, width: COLS, height: 200 },
      ]).length;
    }).run();
  });
  it("selectionValues — full-grid selection (100k cellText)", async ({ bench }) => {
    await bench("selectionValues — full-grid selection (100k cellText)", () => {
      sink = selectionValues(RAW_5K, [
        { x: 0, y: 0, width: COLS, height: 5_000 },
      ]).length;
    }).run();
  });
});

/* ------------------------------------------------------------------ */
/* #2711 F2 — relationsOf tracks the children dep of EVERY visited      */
/* node through the deep reactive proxy, and the idle sweep mutates each  */
/* node's children idle→loading→loaded = 2 invalidations per node, each  */
/* re-walking the whole tree. Measured on the live querya-dev PG tree    */
/* shape (the probe fixtures dump: 281 nodes, 18 relations).              */
/* ------------------------------------------------------------------ */

describe("#2711 F2 — relations re-walk per sweep step (live PG tree)", () => {
  setActivePinia(createPinia());
  const PG_ID = "fa82bdfe-ec0b-4428-98d0-783993985f5a";

  type FixtureNode = {
    id: string;
    name: string;
    kind: string;
    schema?: string | null;
    database?: string | null;
    parent_id?: string | null;
    expandable: boolean;
    badge?: string | null;
  };
  const pgTree = (
    fixtures.trees as Record<
      string,
      { roots: FixtureNode[]; byParent: Record<string, FixtureNode[]> }
    >
  )[PG_ID]!;

  /** The fixture tree materialised the way fetchIntoNode/toUi leaves it:
   * every expandable node loaded (the post-sweep steady state). */
  function uiFromTree(): TreeUiNode[] {
    const build = (n: FixtureNode): TreeUiNode =>
      ({
        id: n.id,
        name: n.name,
        kind: n.kind,
        schema: n.schema,
        database: n.database,
        parent_id: n.parent_id ?? null,
        expandable: n.expandable,
        badge: n.badge,
        expanded: false,
        children: {
          s: "loaded",
          items: (pgTree.byParent[n.id] ?? []).map(build),
        },
      }) as unknown as TreeUiNode;
    return pgTree.roots.map(build);
  }

  const tree = useObjectTreeStore();
  const nav = useShellNavStore();
  const roots = uiFromTree();
  // The store reads roots through the deep reactive proxy — the tracking
  // cost the finding measures lives here.
  tree.byConnection.set(PG_ID, {
    roots,
    loading: false,
    error: null,
    loaded: true,
  });
  nav.selectedConnectionId = PG_ID;

  let nodeCount = 0;
  const count = (ns: TreeUiNode[]) => {
    for (const n of ns) {
      nodeCount++;
      if (n.children.s === "loaded") count(n.children.items);
    }
  };
  count(roots);

  // The sweep victim: the first schema node — loadSubtree/fetchIntoNode
  // flip every node's children idle→loading→loaded (2 invalidations each).
  // Found THROUGH the reactive proxy (tree.roots): a mutation on the raw
  // node would never invalidate the relations computed.
  function findSchema(ns: TreeUiNode[]): TreeUiNode | null {
    for (const n of ns) {
      if (n.kind === "schema") return n;
      if (n.children.s === "loaded") {
        const hit = findSchema(n.children.items);
        if (hit) return hit;
      }
    }
    return null;
  }
  const victim = findSchema(tree.roots);
  const victimItems =
    victim?.children.s === "loaded" ? victim.children.items : [];

  console.log(
    `[F2] tree nodes=${nodeCount} relations=${tree.relations.length}`,
  );

  it("one sweep-step invalidation — relations re-walk (deep reactive)", async ({ bench }) => {
    await bench(
      "one sweep-step invalidation — relations re-walk (deep reactive)",
      () => {
        if (victim === null) return;
        victim.children = { s: "loading" };
        void tree.relations; // re-walk #1
        victim.children = { s: "loaded", items: victimItems };
        sink = tree.relations.length; // re-walk #2
      },
    ).run();
  });
});