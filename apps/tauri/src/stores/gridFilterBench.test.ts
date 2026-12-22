//! #2705 throwaway bench — streams 5k rows in 256-row batches through the
//! queryResult store and times displayRows materialization per batch.
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it } from "vitest";
import { useGridFilterStore } from "./gridFilter";
import { useQueryResultStore } from "./queryResult";

describe("displayRows stream bench (#2705 #1)", () => {
  it("times 20 streamed batches over a 5k-row grid", () => {
    setActivePinia(createPinia());
    const query = useQueryResultStore();
    const filter = useGridFilterStore();
    const columns = Array.from({ length: 20 }, (_, i) => `c${i}`);
    const row = (base: number) =>
      Array.from({ length: 20 }, (_, c) => (c % 7 === 0 ? null : `${base}-${c}`));
    query.feedEvent({ type: "columns", names: columns });

    const t0 = performance.now();
    for (let b = 0; b < 20; b++) {
      const batch = Array.from({ length: 256 }, (_, i) => row(b * 256 + i));
      query.feedEvent({ type: "rows", rows: batch, offset: b * 256 });
      // One read per batch = what the grid's render does per streamed chunk.
      expect(filter.displayRows.length).toBe((b + 1) * 256);
    }
    const ms = performance.now() - t0;
    console.log(`[bench #2705] displayRows 5k stream: ${ms.toFixed(1)} ms total, ${(ms / 20).toFixed(2)} ms/batch`);
  });
});