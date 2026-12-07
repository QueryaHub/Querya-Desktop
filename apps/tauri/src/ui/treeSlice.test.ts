import { describe, expect, it } from "vitest";
import { capNodes, TREE_ROW_CAP } from "./treeSlice";

describe("capNodes (#2046)", () => {
  const nodes = Array.from({ length: 1000 }, (_, i) => i);

  it("caps a long list and reports the hidden tail", () => {
    const { visible, hidden } = capNodes(nodes, false);
    expect(visible).toHaveLength(TREE_ROW_CAP);
    expect(hidden).toBe(1000 - TREE_ROW_CAP);
    expect(visible[0]).toBe(0);
    expect(visible[visible.length - 1]).toBe(TREE_ROW_CAP - 1);
  });

  it("passes short lists through untouched", () => {
    const short = nodes.slice(0, TREE_ROW_CAP);
    const { visible, hidden } = capNodes(short, false);
    expect(visible).toBe(short); // identity preserved — no clone churn
    expect(hidden).toBe(0);
  });

  it("showAll lifts the cap", () => {
    const { visible, hidden } = capNodes(nodes, true);
    expect(visible).toHaveLength(1000);
    expect(hidden).toBe(0);
  });
});