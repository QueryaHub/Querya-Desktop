//! #2538: Cancel during Apply — a superseded dialog's late apply must not
//! settle the request a NEW dialog replaced it with.
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import type { StagingPreview } from "../api/staging";
import { useDmlPreviewStore } from "./dmlPreview";

const plan = (table: string): StagingPreview => ({
  dialect: "postgres",
  tableName: table,
  schema: null,
  statements: [],
  hasPrimaryKey: true,
  transactionSql: `UPDATE ${table} SET x = 1;`,
});

describe("dml preview store (#2538)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("a superseded dialog's late apply does not settle the new request", async () => {
    const store = useDmlPreviewStore();
    let resolveApplyA: (err: string | null) => void = () => {};
    const a = store.open(plan("a"), () => new Promise((r) => (resolveApplyA = r)));
    const confirmA = store.confirm("UPDATE a SET x = 1;");

    // Cancel during A's apply — A settles as cancelled, request clears.
    store.settle(false);
    expect(await a).toBe(false);

    // Ctrl+S opens dialog B; THEN A's slow apply resolves.
    const b = store.open(plan("b"), async () => null);
    resolveApplyA(null);
    await confirmA;

    // B must still be open — the stale continuation must not settle it.
    expect(store.request?.plan.tableName).toBe("b");
    store.settle(true);
    expect(await b).toBe(true);
  });
});