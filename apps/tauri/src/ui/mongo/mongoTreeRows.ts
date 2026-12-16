//! The flattened row model of the Tree view — one component renders the
//! whole outline, so folding is a `Set` of row ids and nothing else
//! (Flutter `mongo_document_tree_view.dart` parity, #2090).

import {
  mongoIsBranch,
  mongoValueText,
  mongoValueTypeChip,
} from "./mongoValueDisplay";

export type MongoTreeRow = {
  /** Stable identity for the folded state — `doc_0`, `doc_0/tags/0`. */
  id: string;
  depth: number;
  label: string;
  /** A branch row carries no value text; a leaf does. */
  branch: boolean;
  /** The leaf's short type chip (`oid`, `str`, …). */
  chip?: string;
  text?: string;
  /** The document index this row belongs to (edit/delete target). */
  docIndex: number;
};

/**
 * `documents` folded to visible rows: `expanded` holds the ids of the open
 * branches. A root document is open by default (Flutter expands `doc_$i`).
 */
export function mongoTreeRows(
  documents: Record<string, unknown>[],
  expanded: Set<string>,
): MongoTreeRow[] {
  const rows: MongoTreeRow[] = [];
  documents.forEach((document, docIndex) => {
    const rootId = `doc_${docIndex}`;
    rows.push({
      id: rootId,
      depth: 0,
      label: `Document ${docIndex + 1}`,
      branch: true,
      docIndex,
    });
    if (!expanded.has(rootId)) return;
    walk(document, rootId, 1, docIndex, rows);
  });
  return rows;
}

/**
 * A row id must identify ONE row: a key containing the `/` separator (or a
 * backslash) would otherwise collide with a sibling's path.
 */
function escapeSegment(label: string): string {
  return label.split("\\").join("\\\\").split("/").join("\\/");
}

function walk(
  value: unknown,
  parentId: string,
  depth: number,
  docIndex: number,
  rows: MongoTreeRow[],
): void {
  const entries: [label: string, value: unknown][] = Array.isArray(value)
    ? value.map((item, i) => [String(i), item])
    : Object.entries(value as Record<string, unknown>);
  for (const [label, child] of entries) {
    const id = `${parentId}/${escapeSegment(label)}`;
    const branch = mongoIsBranch(child);
    rows.push({
      id,
      depth,
      label,
      branch,
      chip: branch ? undefined : mongoValueTypeChip(child),
      text: branch ? undefined : mongoValueText(child),
      docIndex,
    });
    if (branch) walk(child, id, depth + 1, docIndex, rows);
  }
}