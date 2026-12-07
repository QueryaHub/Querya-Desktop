/**
 * Mount cap for the recursive object tree (#2046).
 *
 * Expanding a schema with 1000 tables used to mount every row (each with a
 * QueryaIcon and a kind span). The cap keeps the mounted DOM bounded per
 * tree level; "Show N more…" lifts it on demand. A flat virtualizer would
 * need its own scroll viewport — the panel's single-scroll UX is worth
 * more than perfect windowing here (the issue allows an equivalent cap).
 */
export const TREE_ROW_CAP = 300;

export function capNodes<T>(
  nodes: T[],
  showAll: boolean,
): { visible: T[]; hidden: number } {
  if (showAll || nodes.length <= TREE_ROW_CAP) {
    return { visible: nodes, hidden: 0 };
  }
  return { visible: nodes.slice(0, TREE_ROW_CAP), hidden: nodes.length - TREE_ROW_CAP };
}