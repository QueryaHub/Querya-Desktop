/**
 * Quick Filter store (#2084) — the Flutter `results_tab.dart` filter state
 * (`_showFilterBar` / `_filterText` / the memoised filtered rows) as a
 * Pinia store. Holds the filter text, the bar visibility and the debounced
 * evaluation; ResultGrid consumes `filteredRows` and the palette's
 * `querya.grid.toggleFilter` command toggles the bar.
 */
import { defineStore } from "pinia";
import { computed, onScopeDispose, ref, shallowRef } from "vue";
import { storeToRefs } from "pinia";
import {
  cellToText,
  filterRowIndices,
  filterRowIndicesAdaptive,
  kFilterWorkerCellThreshold,
} from "../ui/glide/gridFilterEngine";
import { useQueryResultStore } from "./queryResult";
import { useGridStagingStore } from "./gridStaging";

/** Flutter `results_tab.dart` — the debounce between keystrokes and evaluate. */
const FILTER_DEBOUNCE_MS = 150;

export const useGridFilterStore = defineStore("gridFilter", () => {
  const text = ref("");
  const showBar = ref(false);
  const filteredRows = shallowRef<string[][]>([]);
  /** The matched indices into `displayRows` when a filter is active — the
   * grid composes sort index → filter index → buffer row through it. */
  const filteredIndices = shallowRef<number[] | null>(null);

  const query = useQueryResultStore();
  const staging = useGridStagingStore();
  const { columns, rows, revision } = storeToRefs(query);
  const { revision: stagingRevision, isDirty, rowCount: stagedRowCount } =
    storeToRefs(staging);

  /**
   * The staging-aware display rows — ResultGrid's `displayRows` parity.
   * `cellToText` coerces the raw (unknown) query cells the way the
   * staging buffer's `rowsToStrings` does, so the engine always sees text.
   *
   * #2705: tail-only materialization. `queryResult.feedEvent` bumps the
   * revision per 256-row batch and the buffer appends in place, so a
   * full re-stringify per batch made a 5k-row stream pay O(n²) cell
   * conversions. The cache reuses the materialized prefix whenever the
   * buffer is the SAME array grown at the tail (the `first` sentinel
   * catches the reducer's `rows.length = 0` columns-reset, which keeps
   * identity but swaps every row); anything else rematerializes whole.
   */
  let displayCache: {
    raw: unknown[][];
    materialized: string[][];
    length: number;
    first: unknown[] | undefined;
  } | null = null;

  const displayRows = computed<string[][]>(() => {
    void revision.value;
    void stagingRevision.value;
    if (isDirty.value && stagedRowCount.value > 0) {
      return staging.effectiveRows();
    }
    const raw = rows.value;
    const cache = displayCache;
    if (
      cache != null &&
      cache.raw === raw &&
      raw.length >= cache.length &&
      (raw.length === 0 || cache.first === raw[0])
    ) {
      for (let i = cache.length; i < raw.length; i++) {
        cache.materialized.push(raw[i]!.map((cell) => cellToText(cell)));
      }
      cache.length = raw.length;
      return cache.materialized;
    }
    const materialized = raw.map((row) => row.map((cell) => cellToText(cell)));
    displayCache = {
      raw,
      materialized,
      length: materialized.length,
      first: raw[0],
    };
    return materialized;
  });

  const totalRowCount = computed(() => displayRows.value.length);
  const isFiltered = computed(() => text.value.trim() !== "");

  function toggleBar() {
    showBar.value = !showBar.value;
  }

  /* -- evaluation ------------------------------------------------------ */

  /** The memo (`_memoFilterText` / `_memoEffectiveRows`) — a slow worker
   * result is dropped when its seq is stale; a new input supersedes it. */
  let seq = 0;
  let debounce: ReturnType<typeof setTimeout> | null = null;

  // #2686 m7 — the pending keystroke's timer leaves with the store scope.
  onScopeDispose(() => {
    if (debounce) clearTimeout(debounce);
    debounce = null;
  });

  function applyIndices(indices: number[], rowsNow: string[][]) {
    const isFilteredResult = indices.length !== rowsNow.length;
    filteredRows.value = isFilteredResult
      ? indices.map((i) => rowsNow[i]!)
      : rowsNow;
    filteredIndices.value = isFilteredResult ? indices : null;
  }

  function recomputeSync() {
    const rowsNow = displayRows.value;
    if (text.value.trim() === "") {
      filteredRows.value = rowsNow;
      filteredIndices.value = null;
      return;
    }
    applyIndices(
      filterRowIndices(text.value, columns.value, rowsNow),
      rowsNow,
    );
  }

  /** Debounced `onFilterChanged` parity (Flutter, 150 ms + seq guard). */
  function setText(next: string) {
    if (text.value === next) return;
    text.value = next;
    if (debounce) clearTimeout(debounce);
    debounce = null;
    const mySeq = ++seq;
    const rowsNow = displayRows.value;
    if (text.value.trim() === "") {
      filteredRows.value = rowsNow;
      filteredIndices.value = null;
      return;
    }
    if (rowsNow.length * columns.value.length < kFilterWorkerCellThreshold) {
      recomputeSync();
      return;
    }
    debounce = setTimeout(() => {
      /* #2779 review: snapshot the inputs WHERE THE REQUEST IS BUILT —
         the catch fallback must evaluate the SAME text/columns the
         worker was sent, not whatever the refs drifted to meanwhile. */
      const sentText = text.value;
      const sentColumns = columns.value;
      void filterRowIndicesAdaptive(sentText, sentColumns, rowsNow)
        .then((indices) => {
          if (mySeq !== seq) return; // a newer keystroke owns the result
          applyIndices(indices, rowsNow);
        })
        // #2779 MIN-3: a worker crash/termination rejects — fall back to
        // the SYNCHRONOUS filter so the match set never silently sticks
        // on the old rows. #2779 review: the rejection is LOGGED, not
        // swallowed (queryResult's historyRecord precedent).
        .catch((err) => {
          if (mySeq !== seq) return;
          console.warn("querya.gridFilter: worker failed, sync fallback", err);
          applyIndices(filterRowIndices(sentText, sentColumns, rowsNow), rowsNow);
        });
    }, FILTER_DEBOUNCE_MS);
  }

  /** Re-evaluates the active filter against the CURRENT rows (the
   * `didUpdateWidget` / staged-edit refresh path) — a stale filter text
   * over replaced rows must not keep showing the old match set. */
  function refresh() {
    const rowsNow = displayRows.value;
    if (text.value.trim() === "") {
      filteredRows.value = rowsNow;
      filteredIndices.value = null;
      return;
    }
    const mySeq = ++seq;
    if (rowsNow.length * columns.value.length < kFilterWorkerCellThreshold) {
      recomputeSync();
      return;
    }
    // #2779 review: the same input snapshot as setText — the catch
    // fallback mirrors the request the worker was sent.
    const sentText = text.value;
    const sentColumns = columns.value;
    void filterRowIndicesAdaptive(sentText, sentColumns, rowsNow)
      .then((indices) => {
        if (mySeq !== seq) return;
        applyIndices(indices, rowsNow);
      })
      // #2779 MIN-3: the worker-crash fallback (see setText).
      .catch((err) => {
        if (mySeq !== seq) return;
        console.warn("querya.gridFilter: worker failed, sync fallback", err);
        applyIndices(filterRowIndices(sentText, sentColumns, rowsNow), rowsNow);
      });
  }

  function clear() {
    if (debounce) clearTimeout(debounce);
    debounce = null;
    seq++;
    text.value = "";
    filteredRows.value = displayRows.value;
    filteredIndices.value = null;
  }

  function closeBar() {
    showBar.value = false;
    clear();
  }

  return {
    text,
    showBar,
    filteredRows,
    filteredIndices,
    displayRows,
    totalRowCount,
    isFiltered,
    toggleBar,
    setText,
    refresh,
    closeBar,
  };
});