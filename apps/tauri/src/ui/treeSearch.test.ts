import { describe, expect, it } from "vitest";
import { countAll, countMatches } from "./treeSearch";
import type { TreeUiNode } from "../stores/objectTree";

function node(
  name: string,
  children: TreeUiNode[] | null = null,
): TreeUiNode {
  return {
    id: name,
    name,
    kind: "table",
    expandable: children !== null,
    expanded: false,
    children: children
      ? { s: "loaded", items: children }
      : { s: "idle" },
  };
}

describe("treeSearch counters (#2074)", () => {
  const tree = [
    node("public", [node("users"), node("orders")]),
    node("analytics", [node("daily_stats"), node("UsersArchive")]),
  ];

  it("counts every node in the forest", () => {
    expect(countAll(tree)).toBe(6);
  });

  it("counts name matches case-insensitively", () => {
    expect(countMatches(tree, "users")).toBe(2); // users + UsersArchive
    expect(countMatches(tree, "zzz")).toBe(0);
  });
});