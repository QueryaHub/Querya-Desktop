import { defineStore } from "pinia";
import { ref, shallowRef } from "vue";
import {
  dbCancelQuery,
  dbExecuteQuery,
  type QueryEvent,
  type QueryEventHandler,
} from "../api/query";
import {
  applyQueryEvent,
  emptyAccumulatedQuery,
  type AccumulatedQuery,
} from "../api/queryAccumulate";
import {
  asConnectionError,
  dbGridSchema,
  formatConnectionError,
} from "../api/connection";
import {
  extractTableTarget,
  sqlResultGridSaveEnabled,
} from "../staging/sqlTableTarget";
import { historyRecord } from "../api/queryHistory";
import { useConnectionsStore } from "./connections";
import { useConfirmStore } from "./confirm";
import { useGridStagingStore } from "./gridStaging";
import { usePreferencesStore } from "./preferences";
import { useShellNavStore } from "./shellNav";
import { useShellStatusStore } from "./shellStatus";

/**
 * #2550: a tab's frozen result state. `acc` and `lastRunSql` are only ever
 * REPLACED once a run's generation dies (reset / setSnapshot / a newer run),
 * never mutated after the tab leaves — so the snapshot holds them by
 * reference instead of copying the row buffer per tab.
 */
export type QuerySurfaceSnapshot = {
  acc: AccumulatedQuery;
  lastRunSql: string | null;
};

/** Last streamed / browsed result — Glide grid binds here. */
export const useQueryResultStore = defineStore("queryResult", () => {
  let acc = emptyAccumulatedQuery();

  /**
   * #2087: the SQL the last `run()` executed — the workspace re-runs it
   * after a staged apply so the committed rows land in the grid. Null
   * outside workspace runs: the table views reload through their own
   * applied handler, and `reset()` (their load path) clears it.
   */
  let lastRunSql: string | null = null;

  function refreshLastRun() {
    const sql = lastRunSql;
    if (sql != null) void run(sql);
  }

  const columns = shallowRef<string[]>(acc.columns);
  /** Durable row buffer — mutated in place across batches. */
  const rows = shallowRef<unknown[][]>(acc.rows);
  /** Bumps on any result change so grids can shallow-watch without deep scan. */
  const revision = ref(0);
  const running = ref(false);
  const truncated = ref(false);
  const rowCount = ref(0);
  const elapsedMs = ref<number | null>(null);
  const affectedRows = ref<number | null>(null);
  const error = ref<string | null>(null);
  /** #2036: a cancel was requested for the running query — `run`'s catch
   * turns the driver's interruption error into "Cancelled". Cleared by
   * every `reset()` (a new run owns the store). */
  const cancelRequested = ref(false);

  /**
   * Run token: bumped by every `reset()` / `setSnapshot()` — i.e. whenever a
   * new result source takes over the store. Stream callbacks and post-await
   * writes capture `generation` and drop themselves when it no longer matches,
   * so a stale channel (or a slow `resolvePrimaryKeys`) cannot feed a newer
   * run's rows under its own columns. (#2033)
   */
  const generation = ref(0);

  function bump() {
    revision.value += 1;
  }

  function isCurrent(gen: number) {
    return gen === generation.value;
  }

  /** Wraps `feedEvent` for one run: stale-run events are dropped. (#2033) */
  function guardFeed(gen: number): QueryEventHandler {
    return (ev) => {
      if (isCurrent(gen)) feedEvent(ev);
    };
  }

  function bindBuffers() {
    columns.value = acc.columns;
    rows.value = acc.rows;
  }

  function syncScalars() {
    truncated.value = acc.truncated;
    rowCount.value = acc.rowCount || acc.rows.length;
    elapsedMs.value = acc.elapsedMs;
    affectedRows.value = acc.affectedRows;
    // acc.error is typed (#2116); rendering goes through the shared
    // formatter so the status bar shows the same text as a rejected invoke.
    error.value = acc.error ? formatConnectionError(acc.error) : null;
  }

  function syncStagingBaseline() {
    const staging = useGridStagingStore();
    if (acc.columns.length === 0) {
      staging.clear();
      return;
    }
    staging.attachFromQuery(acc.columns, acc.rows);
  }

  function reset() {
    generation.value += 1; // invalidates every in-flight run (#2033)
    // Release the flag with the token: a superseding source (e.g. a mock
    // table load that never sets `running`) starts from a clean idle state,
    // and the stale run's gated `finally` below no longer owns it.
    running.value = false;
    // #2036: a new run owns the store — the previous run's cancel is gone.
    cancelRequested.value = false;
    // #2087: a non-run source (a table load, a mock snapshot) owns the
    // store now — the workspace's post-apply re-run must not resurrect.
    lastRunSql = null;
    acc = emptyAccumulatedQuery();
    bindBuffers();
    syncScalars();
    const staging = useGridStagingStore();
    staging.clear();
    staging.setTarget(null);
    bump();
  }

  /**
   * #2087: wire the staging target for a workspace result — the Flutter
   * SqlTableTargetExtractor + sqlResultGridSaveEnabled parity. A simple
   * single-table SELECT whose PKs survive in the result set stages against
   * its target table (Save Changes enables); anything else — JOIN, an
   * aliased key, a failed describe — leaves the target null.
   */
  async function wireStagingTarget(
    connId: string,
    sql: string,
    gen: number,
  ) {
    const target = extractTableTarget(sql);
    if (!target) return;
    let pks: string[];
    try {
      const schema = await dbGridSchema(connId, target.schema, target.tableName);
      pks = schema.primary_keys ?? [];
    } catch {
      return; // describe failed — Save stays disabled (#2403's non-blocking pattern)
    }
    // A newer run owns the store now — its wiring lands after its own await.
    if (!isCurrent(gen)) return;
    if (!sqlResultGridSaveEnabled(sql, columns.value, pks)) return;
    useGridStagingStore().setTarget({
      connectionId: connId,
      tableName: target.tableName,
      schema: target.schema,
      // A workspace query has no tree selection — the connection's main
      // pool routes the apply (#2109's objectId stays null).
      objectId: null,
      primaryKeys: pks,
    });
  }

  /* #2550: per-tab preservation pair — `takeSurface` freezes the leaving
     tab's state, `restoreSurface` re-binds a frozen surface to the stores. */
  function takeSurface(): QuerySurfaceSnapshot {
    return { acc, lastRunSql };
  }

  function restoreSurface(snap: QuerySurfaceSnapshot) {
    generation.value += 1; // retires any run still in flight from the leave
    running.value = false;
    cancelRequested.value = false;
    acc = snap.acc;
    lastRunSql = snap.lastRunSql;
    bindBuffers();
    syncScalars();
    bump();
  }

  function feedEvent(ev: QueryEvent) {
    applyQueryEvent(acc, ev);
    if (ev.type === "columns") {
      bindBuffers();
    } else if (rows.value !== acc.rows) {
      rows.value = acc.rows;
    }
    if (ev.type === "rows") {
      // Interim count while streaming; `done` sets authoritative row_count.
      rowCount.value = acc.rows.length;
    } else {
      syncScalars();
    }
    if (ev.type === "error") {
      error.value = acc.error ? formatConnectionError(acc.error) : null;
      useGridStagingStore().clear();
    } else if (ev.type === "done") {
      syncStagingBaseline();
    }
    bump();
  }

  function setSnapshot(opts: {
    columns: string[];
    rows: unknown[][];
    message?: string;
  }) {
    generation.value += 1; // a snapshot is a fresh result source (#2033)
    acc = emptyAccumulatedQuery();
    acc.columns = opts.columns;
    acc.rows = opts.rows;
    acc.rowCount = opts.rows.length;
    acc.elapsedMs = 0;
    bindBuffers();
    syncScalars();
    syncStagingBaseline();
    bump();
    if (opts.message) {
      useShellStatusStore().setDone(opts.message, {
        rows: opts.rows.length,
        cols: opts.columns.length,
        durationMs: 0,
      });
    }
  }

  /** #2040: trim the accumulated buffer to a preview cap — the table
   * views fetch `limit + 1` to learn the result is capped, and the extra
   * row must not render. The staging baseline re-syncs with the trimmed
   * rows so Save Changes compares against what the grid shows. */
  function trimRows(max: number) {
    if (acc.rows.length <= max) return;
    acc.rows.splice(max);
    acc.rowCount = acc.rows.length;
    bindBuffers();
    syncScalars();
    syncStagingBaseline();
    bump();
  }

  async function run(sql: string) {
    const connections = useConnectionsStore();
    const nav = useShellNavStore();
    const status = useShellStatusStore();
    const id = nav.selectedConnectionId;
    const conn = id ? connections.byId.get(id) : null;
    if (!id || !conn) {
      error.value = "No active connection";
      status.setError(error.value);
      return;
    }
    if (conn.mock) {
      error.value = "Demo connection — open a table from the sidebar for Data";
      status.setDone(error.value);
      return;
    }
    // #2462: a disconnected row stays selected — every run caller (the
    // button, Ctrl/Cmd+Enter, refreshLastRun) says so instead of the
    // backend answering not_found over a dead session.
    if (!conn.connected) {
      error.value = "Disconnected — reconnect to run";
      status.setError(error.value);
      return;
    }
    const trimmed = sql.trim();
    if (!trimmed) {
      error.value = "SQL is empty";
      status.setError(error.value);
      return;
    }

    reset();
    // #2087: remember the SQL — a staged apply re-runs it so the grid
    // shows the committed rows (reset() cleared it for other sources).
    lastRunSql = trimmed;
    // This run's token — everything after the awaits below checks it, so a
    // newer run() that reset the store first owns the status bar (#2033).
    let gen = generation.value;
    running.value = true;
    status.setBusy("Running…");
    try {
      const prefs = usePreferencesStore();
      // Pref off → skip dialog and send confirmed on the first attempt.
      let confirmed = !prefs.state.confirmDestructive;
      // #2039: `maxResultRows` caps the stream (the backend's DEFAULT_LIMIT
      // was the only bound), and the per-driver statement timeout comes
      // from the prefs — `null` ("No limit") maps to `0` = unlimited.
      const timeoutKey =
        conn.driver === "postgres"
          ? "pgTimeoutSec"
          : conn.driver === "mysql"
            ? "mysqlTimeoutSec"
            : conn.driver === "sqlite"
              ? "sqliteTimeoutSec"
              : null;
      const queryOpts = {
        confirmed,
        limit: prefs.state.maxResultRows,
        timeoutSecs: timeoutKey ? (prefs.state[timeoutKey] ?? 0) : undefined,
      };
      try {
        await dbExecuteQuery(id, trimmed, guardFeed(gen), queryOpts);
      } catch (err) {
        const needs = asConnectionError(err);
        if (needs?.kind !== "needs_confirmation" || confirmed) throw err;
        // A run already superseded must not pop a dialog or write "Cancelled"
        // over the newer run's state.
        if (!isCurrent(gen)) return;
        // #2104: the proper dialog (Flutter destructive_query_dialog parity)
        // replaces window.confirm — the statement previews inside it. Unlike
        // the blocking confirm this await is interruptible: a newer run may
        // have started while the dialog was open (its own confirm() settles
        // this request false) — the stale continuation must not paint.
        const ok = await useConfirmStore().confirm({
          title: "Destructive statement",
          message: needs.message,
          preview: trimmed,
          confirmLabel: "Run anyway",
        });
        if (!isCurrent(gen)) return;
        if (!ok) {
          error.value = "Cancelled";
          status.setDone(error.value);
          return;
        }
        confirmed = true;
        reset();
        gen = generation.value; // the retry is a fresh run (#2033)
        lastRunSql = trimmed; // the retry re-runs the same SQL (#2087)
        // reset() releases `running` with the generation — re-arm it, the
        // retry is this run's stream now (security review on #2033).
        running.value = true;
        await dbExecuteQuery(id, trimmed, guardFeed(gen), {
          ...queryOpts,
          confirmed,
        });
      }
      if (!isCurrent(gen)) return; // a newer run owns the store now (#2033)
      // #2081: one history entry per run WITHOUT a surfaced error, with
      // the text that ran — Flutter generic_sql_workspace's
      // recordSqlQueryHistory parity. #2779 MIN-7: the chosen rule is
      // "history = runs that finished clean", NOT "runs that resolved" —
      // a mid-stream `error` event (the promise RESOLVES, error.value is
      // set) is skipped just like a rejected run, so a half-streamed
      // result never lands in the history picker as if it succeeded.
      // Fire-and-forget: a failed persist must not fail the run.
      if (!error.value) {
        // #2039: the `historyMax` preference rides the record as the prune
        // cap; the backend falls back to its default when null.
        historyRecord(id, trimmed, prefs.state.historyMax).catch((err) =>
          console.warn("querya.history: record failed", err),
        );
      }
      if (error.value) {
        // #2540: a mid-stream `error` event lands here (the promise
        // resolves) — surface the tunnel death the same way the reject
        // path does, so the row un-marks on either failure channel.
        const death = await connections.surfaceTunnelDeath(id);
        // The liveness await can be superseded — a newer run owns the
        // store now (the #2033 generation rule, review round).
        if (!isCurrent(gen)) return;
        if (death) error.value = death;
        status.setError(error.value);
      } else if (affectedRows.value != null && columns.value.length === 0) {
        status.setDone(
          `${affectedRows.value} rows affected · ${elapsedMs.value ?? 0} ms`,
          { rows: affectedRows.value, cols: 0, durationMs: elapsedMs.value },
        );
      } else {
        const trunc = truncated.value ? " (truncated)" : "";
        status.setDone(
          `${rowCount.value} rows · ${columns.value.length} cols · ${elapsedMs.value ?? 0} ms${trunc}`,
          { rows: rowCount.value, cols: columns.value.length, durationMs: elapsedMs.value },
        );
      }
      // #2087: wire the staging target once the result is final — the
      // toolbar's Save Changes enables for a simple single-table SELECT
      // whose PKs are result columns (sqlResultGridSaveEnabled parity).
      if (!error.value && columns.value.length > 0) {
        await wireStagingTarget(id, trimmed, gen);
      }
    } catch (err) {
      if (!isCurrent(gen)) return; // stale failure, newer run is live (#2033)
      // #2036: the cancel arrives as the driver's interruption error
      // (pg 57014 / mysql 1317 / sqlite Interrupted) — report it as
      // Cancelled, not as a failure. The `finally` releases `running`.
      if (cancelRequested.value) {
        error.value = "Cancelled";
        status.setDone("Cancelled");
        return;
      }
      const msg = formatConnectionError(err);
      // #2540: a tunnel that died mid-session un-marks the row and its
      // relay/session error replaces the opaque driver failure.
      const death = await connections.surfaceTunnelDeath(id);
      // The liveness await can be superseded — a newer run owns the
      // store now (the #2033 generation rule; the finally's isCurrent
      // guard tolerates this early return).
      if (!isCurrent(gen)) return;
      error.value = error.value ?? (death ?? msg);
      status.setError(error.value);
    } finally {
      if (isCurrent(gen)) running.value = false;
    }
  }

  /* #2077: drop the current statement's result to make room for the next
     one's stream events — no generation bump: the script run owns the
     store until its last statement lands. */
  function clearAcc() {
    acc = emptyAccumulatedQuery();
    bindBuffers();
    syncScalars();
    const staging = useGridStagingStore();
    staging.clear();
    staging.setTarget(null);
    bump();
  }

  /**
   * #2077: script execute mode — the Flutter generic_sql_workspace loop
   * parity. Statements run one at a time (the splitter in the host splits
   * them; each goes to the driver on its own, like Flutter's per-statement
   * `delegate.executeQuery`), and the run stops at the first error with the
   * Flutter-parity surface «Statement k of n failed (line L): msg». The grid
   * shows the last statement that returned columns — else the last
   * statement — and the status bar carries the script summary.
   *
   * #2078: resolves with the FAILED statement's document offset (or null on
   * success/cancel/no-run) so the host can collapse the caret onto it —
   * the Flutter workspace's `selection = collapsed(offset: at)` parity.
   */
  async function runScript(
    statements: { sql: string; line: number; offset?: number }[],
    scriptSql: string,
  ): Promise<number | null> {
    const connections = useConnectionsStore();
    const nav = useShellNavStore();
    const status = useShellStatusStore();
    const id = nav.selectedConnectionId;
    const conn = id ? connections.byId.get(id) : null;
    if (!id || !conn) {
      error.value = "No active connection";
      status.setError(error.value);
      return null;
    }
    if (conn.mock) {
      error.value = "Demo connection — open a table from the sidebar for Data";
      status.setDone(error.value);
      return null;
    }
    if (!conn.connected) {
      error.value = "Disconnected — reconnect to run";
      status.setError(error.value);
      return null;
    }
    if (statements.length === 0) {
      error.value = "Nothing to run";
      status.setError(error.value);
      return null;
    }

    reset();
    // #2087: the whole script is the re-runnable text — Flutter records
    // `runSql` (the full scope), not the per-statement texts.
    lastRunSql = scriptSql.trim();
    let gen = generation.value;
    running.value = true;
    status.setBusy("Running…");
    const prefs = usePreferencesStore();
    const timeoutKey =
      conn.driver === "postgres"
        ? "pgTimeoutSec"
        : conn.driver === "mysql"
          ? "mysqlTimeoutSec"
          : conn.driver === "sqlite"
            ? "sqliteTimeoutSec"
            : null;
    const queryOpts = {
      limit: prefs.state.maxResultRows,
      timeoutSecs: timeoutKey ? (prefs.state[timeoutKey] ?? 0) : undefined,
    };
    const startedAt = Date.now();
    let affectedTotal = 0;
    let affectedKnown = false;
    // Flutter's `shown` rule: the LAST result with columns wins (each
    // column-bearing result replaces the shown one); until one lands, the
    // last column-less result stands in.
    let shown: {
      columns: string[];
      rows: unknown[][];
      affectedRows: number | null;
      sql: string;
    } | null = null;
    /* Security review (round 3): the success tail AND both cancel branches
       keep the shown result — a mid-script cancel still shows the completed
       statements' result alongside «Cancelled» — and they go through ONE
       finish step, so staging wiring and the re-runnable text cannot drift
       apart again. Returns the elapsed ms (null when nothing was shown). */
    const finishShown = async (gen0: number): Promise<number | null> => {
      if (shown == null) return null;
      const elapsed = Date.now() - startedAt;
      acc = emptyAccumulatedQuery();
      acc.columns = shown.columns;
      acc.rows = shown.rows;
      acc.rowCount = shown.rows.length;
      acc.elapsedMs = elapsed;
      acc.affectedRows = shown.affectedRows;
      bindBuffers();
      syncScalars();
      syncStagingBaseline();
      bump();
      // Flutter `lastExecutedSql` parity: the staged-apply re-run (#2087)
      // replays the SHOWN statement — a multi-statement text cannot be
      // prepared by the PG driver.
      lastRunSql = shown.sql;
      // #2087: stage the shown result — the target rides ITS statement.
      if (shown.columns.length > 0) {
        await wireStagingTarget(id, shown.sql, gen0);
      }
      return elapsed;
    };
    try {
      for (let i = 0; i < statements.length; i++) {
        // #2036 security review: a cancel that landed on a catch-up
        // statement (#2535 — the DML ran to completion) must still end the
        // script HERE: the flag would otherwise relabel a later statement's
        // genuine error as "Cancelled".
        if (cancelRequested.value) {
          await finishShown(gen);
          // #2033: finishShown awaits (staging describe) — a run superseded
          // during that await must not paint its «Cancelled».
          if (!isCurrent(gen)) return null;
          error.value = "Cancelled";
          status.setDone(error.value);
          return null;
        }
        const stmt = statements[i];
        const text = stmt.sql.trim();
        let confirmed = !prefs.state.confirmDestructive;
        let failure: string | null = null;
        // #2104/#2033: needs_confirmation opens the dialog for THIS
        // statement; a run superseded while it is open yields the loop.
        for (;;) {
          try {
            await dbExecuteQuery(id, text, guardFeed(gen), {
              ...queryOpts,
              confirmed,
            });
            break;
          } catch (err) {
            const needs = asConnectionError(err);
            if (needs?.kind !== "needs_confirmation" || confirmed) {
              failure = formatConnectionError(err);
              break;
            }
            if (!isCurrent(gen)) return null;
            const ok = await useConfirmStore().confirm({
              title: "Destructive statement",
              message: needs.message,
              preview: text,
              confirmLabel: "Run anyway",
            });
            if (!isCurrent(gen)) return null;
            if (!ok) {
              error.value = "Cancelled";
              status.setDone(error.value);
              return null;
            }
            confirmed = true;
            reset();
            gen = generation.value;
            running.value = true;
            lastRunSql = scriptSql.trim();
          }
        }
        if (!isCurrent(gen)) return null;
        // #2036: the cancel arrives as the driver's interruption error —
        // report Cancelled, not a k-of-n failure.
        if (failure != null && cancelRequested.value) {
          await finishShown(gen);
          // #2033: finishShown awaits (staging describe) — a run superseded
          // during that await must not paint its «Cancelled».
          if (!isCurrent(gen)) return null;
          error.value = "Cancelled";
          status.setDone(error.value);
          return null;
        }
        if (failure != null) {
          error.value =
            `Statement ${i + 1} of ${statements.length} failed` +
            ` (line ${stmt.line}): ${failure}`;
          // #2540: a dead tunnel replaces the opaque statement error.
          const death = await connections.surfaceTunnelDeath(id);
          if (isCurrent(gen) && death) error.value = death;
          status.setError(error.value);
          // #2078: the host collapses the caret onto the failed statement —
          // but a run superseded during the tunnel-death await must not
          // drive the editor.
          if (!isCurrent(gen)) return null;
          return stmt.offset ?? null;
        }
        // A mid-stream error event (#2116/#2540) resolves the promise —
        // the script stops at the statement that produced it.
        if (error.value != null) {
          const death = await connections.surfaceTunnelDeath(id);
          if (isCurrent(gen) && death) error.value = death;
          status.setError(error.value);
          if (!isCurrent(gen)) return null;
          return stmt.offset ?? null;
        }
        if (affectedRows.value != null) {
          affectedTotal += affectedRows.value;
          affectedKnown = true;
        }
        if (
          shown == null ||
          columns.value.length > 0 ||
          shown.columns.length === 0
        ) {
          shown = {
            columns: columns.value.slice(),
            rows: rows.value.slice(),
            affectedRows: affectedRows.value,
            sql: text,
          };
        }
        if (i < statements.length - 1) clearAcc();
      }
      if (!isCurrent(gen)) return null;
      // Flutter: a multi-statement run's elapsed time is the WHOLE loop;
      // the apply of the shown result (lastRunSql + staging wiring) lives
      // in finishShown, shared with the cancel branches.
      const elapsed = await finishShown(gen);
      // #2033: the staging-await inside finishShown can be superseded —
      // the history/status tail paints only while this run still owns the
      // store.
      if (!isCurrent(gen)) return null;
      if (elapsed != null) {
        // #2081: one history entry per run, with the text that ran.
        historyRecord(id, scriptSql.trim(), prefs.state.historyMax).catch(
          (err) => console.warn("querya.history: record failed", err),
        );
        const summary =
          `${statements.length} statements` +
          (affectedKnown ? ` · ${affectedTotal} rows affected` : "");
        status.setDone(`${summary} · ${elapsed} ms`, {
          rows: rowCount.value,
          cols: columns.value.length,
          durationMs: elapsed,
        });
      }
      return null;
    } finally {
      if (isCurrent(gen)) running.value = false;
    }
  }

  /* #2535: the leading-keyword DML test for the cancel hint.
     shortcut: a comment/CTE-led DML misses the match, upgrade to a lexical
     check if that ever matters. */
  function isCatchUpDml(sql: string): boolean {
    return /^(insert|update|delete)\b/i.test(sql);
  }

  /**
   * #2036: cancels the running query — sets the backend's cancel flag
   * (the driver cancels: pg cancel key / mysql KILL QUERY / sqlite
   * interrupt) and the stream ends. The catch in `run` maps the driver's
   * interruption error to "Cancelled".
   *
   * #2535: on pg/mysql a DML is a single execute — the cancel flag has no
   * stream loop to race, so the statement catches up to completion (the
   * sqlite progress handler is the only DML that interrupts). The status
   * bar says so instead of the UI going silent after Cancel.
   */
  function cancel() {
    cancelRequested.value = true;
    const id = useShellNavStore().selectedConnectionId;
    if (id == null) return;
    dbCancelQuery(id).catch((err) => {
      console.warn("querya.cancel: the cancel request failed", err);
    });
    const conn = useConnectionsStore().byId.get(id);
    const sql = lastRunSql;
    if (
      conn != null &&
      (conn.driver === "postgres" || conn.driver === "mysql") &&
      sql != null &&
      isCatchUpDml(sql)
    ) {
      useShellStatusStore().setBusy(
        "Cancelling… DML will still run to completion",
      );
    }
  }

  return {
    columns,
    rows,
    revision,
    running,
    truncated,
    rowCount,
    elapsedMs,
    affectedRows,
    error,
    generation,
    isCurrent,
    guardFeed,
    reset,
    takeSurface,
    restoreSurface,
    feedEvent,
    setSnapshot,
    trimRows,
    run,
    runScript,
    refreshLastRun,
    cancel,
  };
});
