import { defineStore } from "pinia";
import { computed, ref, shallowRef } from "vue";
import {
  dbApplyStaging,
  dbPreviewStaging,
  type StagingApplyRequest,
  type StagingPreview,
} from "../api/staging";
import { plural, str } from "../lib/strings";
import { NULL_SENTINEL, StagingBuffer } from "../staging/buffer";
import { splitScript } from "../staging/script";
import { useConnectionsStore } from "./connections";
import { useDmlPreviewStore } from "./dmlPreview";
import { useQueryResultStore } from "./queryResult";

export type StagingTableTarget = {
  connectionId: string;
  tableName: string;
  schema?: string | null;
  /** #2109: the staged object's tree id — applyChanges forwards it so a
   * sibling PG database's table applies through that database's pool. */
  objectId?: string | null;
  primaryKeys: string[];
};

/**
 * #2550: a tab's frozen staged-edits state. The buffer object is held by
 * reference — after `clear()` nothing mutates the detached buffer (the next
 * attach builds a fresh one), so no copy is needed.
 */
export type StagingSurfaceSnapshot = {
  buffer: StagingBuffer | null;
  target: StagingTableTarget | null;
  selectedRowIndex: number | null;
  applyError: string | null;
};

/**
 * Pinia façade over {@link StagingBuffer} for the result grid.
 * Dirty markers (#1890); apply / discard IPC (#1891).
 */
export const useGridStagingStore = defineStore("gridStaging", () => {
  // Shallow on purpose (#2045): the buffer's Map/Set internals mutate
  // without reassigning `buffer`; deep reactivity proxied every mutation
  // for nothing — the mirrored `revision` is the reactivity signal, and
  // the computeds below read it explicitly.
  const buffer = shallowRef<StagingBuffer | null>(null);
  /** Mirrors buffer revision so Vue / Glide can watch cheaply. */
  const revision = ref(0);
  /** Monotonic token bumped on every SUCCESSFUL apply — the reload signal
   * both apply paths share (toolbar emit removed; #2539: the palette's
   * Ctrl+S previously dropped the result and never reloaded the table). */
  const appliedCount = ref(0);
  const target = ref<StagingTableTarget | null>(null);
  const saving = ref(false);
  const applyError = ref<string | null>(null);
  const selectedRowIndex = ref<number | null>(null);

  const isDirty = computed(() => {
    void revision.value;
    return buffer.value?.isDirty() ?? false;
  });
  const changeCount = computed(() => {
    void revision.value;
    return buffer.value?.changeCount() ?? 0;
  });
  const rowCount = computed(() => {
    void revision.value;
    return buffer.value?.totalRowCount() ?? 0;
  });
  const canApply = computed(
    () =>
      isDirty.value &&
      !!target.value &&
      target.value.primaryKeys.length > 0 &&
      !saving.value,
  );

  function bump() {
    revision.value = buffer.value?.getRevision() ?? 0;
  }

  /* #2577 review: the store's OWN retirement token — every mutator that
     clears applyError goes through retireApplyError(), so the apply
     catch's paint guard compares the store's "an edit retired the
     error" notion (#2471's voice) instead of the buffer revision's
     proxy: attachFromQuery retires the error WITHOUT moving the
     revision, a re-baseline mid-liveness-await must retire the paint. */
  const retireSeq = ref(0);

  function retireApplyError() {
    applyError.value = null;
    retireSeq.value += 1;
  }

  function setTarget(next: StagingTableTarget | null) {
    target.value = next;
    if (next && buffer.value) {
      buffer.value.setPrimaryKeys(next.primaryKeys);
      // #2471: a resolved PK target retires a stale "Primary key
      // required…" apply failure.
      retireApplyError();
      bump();
    }
  }

  function attachFromQuery(columns: string[], rows: unknown[][]) {
    // Lazy baseline (#2045): no String() per cell until the user edits.
    const pks = target.value?.primaryKeys ?? [];
    if (!buffer.value) {
      buffer.value = new StagingBuffer(columns, [], pks);
    }
    buffer.value.setLazyBaseline(columns, rows, pks);
    retireApplyError();
    bump();
  }

  function clear() {
    buffer.value = null;
    revision.value = 0;
    retireApplyError();
    selectedRowIndex.value = null;
  }

  /* #2550: per-tab preservation pair — see QuerySurfaceSnapshot. */
  function takeSurface(): StagingSurfaceSnapshot {
    return {
      buffer: buffer.value,
      target: target.value,
      selectedRowIndex: selectedRowIndex.value,
      applyError: applyError.value,
    };
  }

  function restoreSurface(snap: StagingSurfaceSnapshot | null) {
    buffer.value = snap?.buffer ?? null;
    target.value = snap?.target ?? null;
    selectedRowIndex.value = snap?.selectedRowIndex ?? null;
    applyError.value = snap?.applyError ?? null;
    revision.value = snap?.buffer?.getRevision() ?? 0;
  }

  function setCell(row: number, col: number, value: string) {
    buffer.value?.setCell(row, col, value);
    // #2471: a fresh edit retires the previous apply failure — the stale
    // "Primary key required…" voice must not outlive the state that
    // caused it.
    retireApplyError();
    bump();
  }

  /** #2599: clear a cell to the NULL sentinel (BooleanEmpty edit). */
  function setCellNull(row: number, col: number) {
    setCell(row, col, NULL_SENTINEL);
  }

  function cellStatus(row: number, col: number) {
    return buffer.value?.cellStatus(row, col) ?? "clean";
  }

  function rowStatus(row: number) {
    return buffer.value?.rowStatus(row) ?? "unchanged";
  }

  function getCellValue(row: number, col: number) {
    return buffer.value?.getCellValue(row, col) ?? "";
  }

  function effectiveRows(): string[][] {
    return buffer.value?.effectiveRows() ?? [];
  }

  function addRow() {
    buffer.value?.addRow();
    retireApplyError(); // #2471: an edit retires the stale apply error
    bump();
  }

  function toggleDeleteSelected() {
    const row = selectedRowIndex.value;
    if (row == null) return;
    buffer.value?.toggleDeleteRow(row);
    retireApplyError(); // #2471: an edit retires the stale apply error
    bump();
  }

  function revertAll() {
    buffer.value?.revertAll();
    retireApplyError();
    bump();
  }

  /** The apply wire request for this buffer + target (#2087 — shared by
   * the plan apply and the reviewed apply). */
  function buildApplyRequest(
    t: StagingTableTarget,
    snap: ReturnType<StagingBuffer["toApplySnapshot"]>,
  ): StagingApplyRequest {
    return {
      connectionId: t.connectionId,
      tableName: t.tableName,
      schema: t.schema ?? null,
      objectId: t.objectId ?? null,
      columns: snap.columns,
      primaryKeys: snap.primaryKeys.length ? snap.primaryKeys : t.primaryKeys,
      originalRowCount: snap.originalRowCount,
      originalRowsDelta: snap.originalRowsDelta,
      modifiedCells: snap.modifiedCells,
      insertedRows: snap.insertedRows,
      deletedRowIndices: snap.deletedRowIndices,
    };
  }

  /**
   * Statements applied, or `null` when nothing was applied (not dirty, no
   * primary key, apply failed, or a 0-row match — #2545). The old `>= 0`
   * on a usize was a tautology — callers branch on null-ness, not on a
   * fake boolean (#2127).
   *
   * `script` carries the DML preview dialog's EDITED statements (#2087) —
   * they execute verbatim (one transaction); absent → the backend
   * regenerates the plan from the buffer. A success refreshes the SQL
   * workspace's grid (#2087 — outside a workspace run lastRunSql is null
   * and the table views reload through their own applied handler).
   */
  async function applyChanges(
    script?: string[],
    captured?: StagingApplyRequest,
  ): Promise<number | null> {
    const buf = buffer.value;
    const t = target.value;
    if (!buf || !t || !buf.isDirty()) return null;
    if (t.primaryKeys.length === 0) {
      applyError.value = "Primary key required to save changes";
      return null;
    }
    saving.value = true;
    retireApplyError();
    // #2550 review: the post-await refresh re-runs the SINGLETON's
    // lastRunSql — only while the result store still belongs to this apply's
    // surface. A tab switch mid-apply bumps the generation (#2470/#2550),
    // retiring the refresh instead of resurrecting the new tab's grid.
    const gen = useQueryResultStore().generation;
    /* #2577 review: the retirement token captured BEFORE the try — every
       mutator that clears applyError bumps it (retireApplyError), so an
       edit/re-baseline made while the catch's liveness await is in
       flight retires this run's stale error paint (#2471's voice). */
    const seqAtEntry = retireSeq.value;
    try {
      // `captured` — the reviewed apply's gate/action parity (#2087
      // security review): the statements the user edited were generated
      // from THAT snapshot, so a state change while the dialog is open
      // must not redirect the apply onto a different request.
      const request = captured ?? buildApplyRequest(t, buf.toApplySnapshot());
      const result = await dbApplyStaging(
        script ? { ...request, scriptStatements: script } : request,
      );
      if (result.unmatchedStatements > 0) {
        // #2545 (+review): gate on the PER-STATEMENT count, not the summed
        // rowcount — one concurrent miss among several statements still
        // totals > 0. Honest for both apply paths (generated plan and the
        // dialog's edited script): any 0-row statement keeps the user's
        // edits instead of wiping the buffer silently.
        applyError.value =
          `${result.unmatchedStatements} of ${result.statementsApplied} ${plural(str.statement, result.unmatchedStatements)} matched no rows — your edits are kept.`;
        return null;
      }
      buf.revertAll();
      bump();
      appliedCount.value += 1;
      const qr = useQueryResultStore();
      if (qr.generation === gen) qr.refreshLastRun();
      return result.statementsApplied;
    } catch (err) {
      // #2577: a tunnel that died mid-apply un-marks the row and its
      // error text replaces the opaque driver failure.
      const msg = await useConnectionsStore().surfaceDriverError(
        err,
        t.connectionId,
      );
      // The liveness await can be retired mid-flight — an edit/clear/
      // retarget/re-baseline (#2471/#2550) replaced the state this error
      // belongs to; the stale voice must not paint over it. The identity
      // checks cover a replaced buffer/target; the token covers every
      // store-level retirement.
      if (
        buffer.value === buf &&
        target.value === t &&
        retireSeq.value === seqAtEntry
      ) {
        applyError.value = msg;
      }
      return null;
    } finally {
      saving.value = false;
    }
  }

  /**
   * #2087: the REVIEWED apply — generate the DML plan, let the user edit
   * and confirm the script in the preview dialog, then apply the EDITED
   * statements. Returns statementsApplied, or `null` when nothing was
   * applied (not dirty, no PK, preview failed, cancelled, or a dialog is
   * already open — Ctrl+S inside it must not stack a second preview).
   */
  async function applyChangesReviewed(): Promise<number | null> {
    const buf = buffer.value;
    const t = target.value;
    if (!buf || !t || !buf.isDirty()) return null;
    if (t.primaryKeys.length === 0) {
      applyError.value = "Primary key required to save changes";
      return null;
    }
    const dlg = useDmlPreviewStore();
    if (dlg.request != null) return null;
    const request = buildApplyRequest(t, buf.toApplySnapshot());
    // #2577 review: the same retirement token as applyChanges.
    const seqAtEntry = retireSeq.value;
    let plan: StagingPreview;
    try {
      plan = await dbPreviewStaging(request);
    } catch (err) {
      // #2577: same tunnel-death surfacing as the apply catch below,
      // with the same retirement re-check.
      const msg = await useConnectionsStore().surfaceDriverError(
        err,
        t.connectionId,
      );
      if (
        buffer.value === buf &&
        target.value === t &&
        retireSeq.value === seqAtEntry
      ) {
        applyError.value = msg;
      }
      return null;
    }
    let applied: number | null = null;
    const ok = await dlg.open(plan, async (script: string) => {
      // The splitter must match the plan's string lexer: only MySQL
      // escapes backslashes in literals (#2087 security review).
      const statements = splitScript(script, plan.dialect === "mysql");
      if (statements.length === 0) {
        // An emptied script is an explicit choice, not the plan path.
        return "The script is empty — nothing to apply.";
      }
      applied = await applyChanges(statements, request);
      // The dialog's error copy: applyChanges records a failure in
      // applyError — returning it keeps the dialog open, buffer intact.
      return applied === null ? (applyError.value ?? "Apply failed") : null;
    });
    return ok ? applied : null;
  }

  return {
    revision,
    appliedCount,
    isDirty,
    changeCount,
    rowCount,
    target,
    saving,
    applyError,
    selectedRowIndex,
    canApply,
    setTarget,
    attachFromQuery,
    clear,
    takeSurface,
    restoreSurface,
    setCell,
    setCellNull,
    cellStatus,
    rowStatus,
    getCellValue,
    effectiveRows,
    addRow,
    toggleDeleteSelected,
    revertAll,
    applyChanges,
    applyChangesReviewed,
  };
});
