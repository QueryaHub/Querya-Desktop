import type { TreeUiNode } from "../stores/objectTree";

/** Total node count (roots + descendants) — the search header's denominator. */
export function countAll(nodes: TreeUiNode[]): number {
  let n = nodes.length;
  for (const node of nodes) {
    if (node.children) n += countAll(node.children);
  }
  return n;
}

/** Nodes whose name contains `q` (case-insensitive) — the numerator. */
export function countMatches(nodes: TreeUiNode[], q: string): number {
  let n = 0;
  for (const node of nodes) {
    if (node.name.toLowerCase().includes(q)) n += 1;
    if (node.children) n += countMatches(node.children, q);
  }
  return n;
}