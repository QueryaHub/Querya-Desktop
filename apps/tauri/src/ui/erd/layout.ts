import dagre from "@dagrejs/dagre";
import { markRaw } from "vue";
import type { Edge, Node } from "@vue-flow/core";
import type { ErdColumn, ErdSchema, ErdTable } from "../../api/connection";

export type ErdTableNodeData = {
  table: ErdTable;
  /**
   * Index into the chart palette for the card header tint, or null when the
   * table belongs to the current schema (accent) — erdHeaderSlot in
   * erd_saved_layout.dart:499-517.
   */
  headerSlot: number | null;
};

/* ErdLayout in erd_layout.dart:14-18 — auto-sized cards between 160 and
   360, a 34px header and 22px column rows. */
const CARD_W = 220;
const MIN_CARD_W = 160;
const MAX_CARD_W = 360;
export const HEADER_H = 34;
export const COL_ROW_H = 22;
/** Top padding of the column list (`.cols { padding: 3px 0 }`) — the SVG
 * export places column handles/rows from it (erdExport.ts). */
export const COLS_PAD_TOP = 3;
const CARD_PAD_H = 6;

/* Glyph widths the card's text needs (erd_layout.dart:36-38). */
const HEADER_CHAR_PX = 8.0;
const NAME_CHAR_PX = 7.0;
const TYPE_CHAR_PX = 6.3;

/** Short markers after the type — ErdColumn.badges (erd_model.dart:48-53).
 * EN needs enum values, which the Tauri catalog does not carry. */
export function columnBadges(c: ErdColumn): string[] {
  return [
    ...(c.isUnique && !c.isPrimaryKey ? ["UQ"] : []),
    ...(c.isIdentity ? ["AI"] : []),
    ...(c.defaultValue != null && !c.isIdentity ? ["DF"] : []),
  ];
}

/** Width that shows the table name and every `column  type` row without
 * cutting them, between minCardWidth and maxCardWidth (ErdLayout.widthOf,
 * erd_layout.dart:43-58 — #1276). */
export function widthOf(table: ErdTable): number {
  // Padding 10 + icon 14 + gap 6, name, gap 6, column count, padding 10.
  let w =
    46 +
    table.name.length * HEADER_CHAR_PX +
    String(table.columns.length).length * TYPE_CHAR_PX;
  for (const c of table.columns) {
    const type = c.isNullable ? `${c.dataType}?` : c.dataType;
    // Padding 10 + marker slot 26, name, gap 8, type, padding 10.
    const row =
      54 +
      c.name.length * NAME_CHAR_PX +
      type.length * TYPE_CHAR_PX +
      columnBadges(c).length * 18;
    if (row > w) w = row;
  }
  return Math.min(MAX_CARD_W, Math.max(MIN_CARD_W, Math.ceil(w)));
}

export function estimateTableHeight(table: ErdTable): number {
  return HEADER_H + Math.max(1, table.columns.length) * COL_ROW_H + CARD_PAD_H;
}

/** erdSchemaSlot in erd_saved_layout.dart:510-517 — one palette slot per
 * schema, shared by its tables; a table of the current schema keeps the
 * accent (null slot). */
export function headerSlotFor(table: string): number | null {
  const dot = table.indexOf(".");
  if (dot <= 0) return null;
  const schema = table.slice(0, dot);
  let hash = 0;
  for (const unit of schema) {
    hash = (hash * 31 + (unit.codePointAt(0) ?? 0)) & 0x7fffffff;
  }
  return hash % 5;
}

/** Map catalog → Vue Flow nodes/edges with dagre layout (LR). */
export function schemaToFlow(schema: ErdSchema): {
  nodes: Node<ErdTableNodeData>[];
  edges: Edge[];
} {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({ rankdir: "LR", nodesep: 40, ranksep: 80, marginx: 24, marginy: 24 });

  const widths = new Map<string, number>();
  for (const table of schema.tables) {
    const w = widthOf(table);
    widths.set(table.name, w);
    g.setNode(table.name, {
      width: w,
      height: estimateTableHeight(table),
    });
  }
  for (const rel of schema.relations) {
    if (!g.hasNode(rel.fromTable) || !g.hasNode(rel.toTable)) continue;
    // Edge direction: referenced ← referencing for left-to-right parents→children feel.
    g.setEdge(rel.toTable, rel.fromTable);
  }
  dagre.layout(g);

  const nodes: Node<ErdTableNodeData>[] = schema.tables.map((table) => {
    const pos = g.node(table.name);
    const h = estimateTableHeight(table);
    const w = widths.get(table.name) ?? CARD_W;
    return {
      id: table.name,
      type: "erdTable",
      position: {
        x: (pos?.x ?? 0) - w / 2,
        y: (pos?.y ?? 0) - h / 2,
      },
      // #2287 G6: the live ErdTable (columns array and all) goes into the
      // flow data marked raw — a deep-reactive proxy over the whole
      // catalog re-proxied every column read per drag frame.
      data: {
        table: markRaw(table),
        headerSlot: headerSlotFor(table.name),
      },
      draggable: true,
      style: { width: `${w}px` },
    };
  });

  /* The custom edge draws its own route, markers and cardinality labels
     (ErdEdge.vue), so the edge carries only the relation flags. */
  const edges: Edge[] = schema.relations.map((rel, i) => ({
    id: `fk-${i}-${rel.fromTable}.${rel.fromColumn}->${rel.toTable}.${rel.toColumn}`,
    source: rel.toTable,
    target: rel.fromTable,
    sourceHandle: `out-${rel.toColumn}`,
    targetHandle: `in-${rel.fromColumn}`,
    type: "erdEdge",
    animated: false,
    data: { oneToOne: rel.oneToOne ?? false, optional: rel.optional ?? false },
  }));

  return { nodes, edges };
}