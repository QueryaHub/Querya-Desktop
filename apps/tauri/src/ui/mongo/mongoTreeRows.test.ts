//! #2753 test-coverage: the Tree view's flattened row model had zero tests.
//! Pins the fold contract (a folded doc is ONE root row) and the row-id
//! escape — a key carrying `/` or `\` must not collide with a sibling's
//! path segment.
import { describe, expect, it } from "vitest";
import { mongoTreeRows } from "./mongoTreeRows";

describe("mongoTreeRows", () => {
  it("a folded document is a single root row", () => {
    const rows = mongoTreeRows([{ a: 1, b: { c: 2 } }], new Set());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "doc_0",
      depth: 0,
      label: "Document 1",
      branch: true,
      docIndex: 0,
    });
  });

  it("an expanded document walks its leaves with depth and chips", () => {
    const rows = mongoTreeRows(
      [{ a: 1, tags: ["x"] }],
      new Set(["doc_0"]),
    );
    expect(rows.map((r) => r.id)).toEqual(["doc_0", "doc_0/a", "doc_0/tags", "doc_0/tags/0"]);
    expect(rows[1]).toMatchObject({ depth: 1, label: "a", branch: false, chip: "int" });
    expect(rows[3]).toMatchObject({ depth: 2, label: "0", docIndex: 0 });
  });

  it("expanded ids carry the doc index (second doc opens independently)", () => {
    const rows = mongoTreeRows(
      [{ a: 1 }, { b: 2 }],
      new Set(["doc_1"]),
    );
    expect(rows.map((r) => r.id)).toEqual(["doc_0", "doc_1", "doc_1/b"]);
    expect(rows[2].docIndex).toBe(1);
  });

  it("a key containing the / separator does not collide with a sibling path", () => {
    // `a/b` (one key) and `a` → `b` (nested) must produce distinct ids.
    const nested = mongoTreeRows([{ a: { b: 1 } }], new Set(["doc_0"]));
    const flat = mongoTreeRows([{ "a/b": 2 }], new Set(["doc_0"]));
    const nestedIds = nested.map((r) => r.id);
    const flatIds = flat.map((r) => r.id);
    expect(flatIds).toEqual(["doc_0", "doc_0/a\\/b"]);
    expect(nestedIds).not.toContain(flatIds[1]);
    expect(flat.find((r) => r.id === "doc_0/a\\/b")?.label).toBe("a/b");
  });

  it("a backslash in a key survives the escape round-trip", () => {
    const rows = mongoTreeRows([{ "x\\y": 1 }], new Set(["doc_0"]));
    const leaf = rows.find((r) => r.label === "x\\y");
    expect(leaf?.id).toBe("doc_0/x\\\\y");
    // The escaped id is still unique per key — no two rows share it.
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });
});
