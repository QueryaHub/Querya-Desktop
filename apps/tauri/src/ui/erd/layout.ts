import dagre from "@dagrejs/dagre";
import { markRaw } from "vue";
import type { Edge, Node } from "@vue-flow/core";
import type { ErdColumn, ErdSchema, ErdTable } from "../../api/connection";
import {
  erdHeaderSlot,
  HEADER_SLOTS,
  withSavedPositions,
  type ErdGroupDoc,
  type ErdNoteDoc,
  type ErdPoint,
} from "./erdModel";

export type ErdTableNodeData = {
  table: ErdTable;
  /**
   * Index into the chart palette for the card header tint, or null when the
   * table belongs to the current schema (accent) — erdHeaderSlot in
   * erd_saved_layout.dart:499-517. A picked colour wins over the schema's.
   */
  headerSlot: number | null;
  /** The card is collapsed to its header (#1278). */
  collapsed: boolean;
};

/** A group's frame node: the tinted box behind its cards, positioned in
 * canvas space (ErdGroupFrame.vue draws it). The callbacks carry the title's
 * gestures to the canvas — screen-pixel deltas it converts by the zoom. */
export type ErdGroupNodeData = {
  group: ErdGroupDoc;
  /** A schema group (`schema:` prefix): title only, no menu, not saved. */
  isSchema: boolean;
  onTitleDragStart?: () => void;
  onTitleDrag?: (dx: number, dy: number) => void;
  onTitleDragEnd?: () => void;
  onTitleMenu?: (clientX: number, clientY: number) => void;
};

/** A sticky note node (ErdNoteNode.vue draws it). The resize deltas are
 * screen pixels; the canvas divides by the zoom. */
export type ErdNoteNodeData = {
  note: ErdNoteDoc;
  onResizeStart?: () => void;
  onResize?: (dx: number, dy: number) => void;
  onResizeEnd?: () => void;
  onMenu?: (clientX: number, clientY: number) => void;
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

/** #2704 m5: display width of one character in glyphs — CJK / fullwidth /
 * emoji count as TWO (the px estimates above are Latin widths; they
 * render at ~2× on those scripts). Surrogate-safe: iterates code points,
 * so a lone surrogate is never sliced in half. */
export function glyphWidth(ch: string): number {
  const cp = ch.codePointAt(0)!;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff)
  ) {
    return 2;
  }
  return 1;
}

/** m5: the width of `s` in glyph units (sum of glyphWidth over its code
 * points) — shared by the card sizing and the export's fit(). */
export function glyphUnits(s: string): number {
  let units = 0;
  for (const ch of s) units += glyphWidth(ch);
  return units;
}

/* #2705: the tip string and badge array are pure functions of the column
   — cache them on the column's identity so a card re-render (selection /
   drag class flips) reuses them instead of rebuilding 5-10 element arrays
   and joining a string per column. WeakMap: a rebuilt schema drops its
   columns' entries with the old objects. */
const badgeCache = new WeakMap<ErdColumn, string[]>();
const tipCache = new WeakMap<ErdColumn, string>();

/** Short markers after the type — ErdColumn.badges (erd_model.dart:48-53). */
export function columnBadges(c: ErdColumn): string[] {
  const hit = badgeCache.get(c);
  if (hit !== undefined) return hit;
  const badges = [
    ...(c.enumValues && c.enumValues.length > 0 ? ["EN"] : []),
    ...(c.isUnique && !c.isPrimaryKey ? ["UQ"] : []),
    ...(c.isIdentity ? ["AI"] : []),
    ...(c.defaultValue != null && !c.isIdentity ? ["DF"] : []),
  ];
  badgeCache.set(c, badges);
  return badges;
}

/** At most [cap] enum labels, then how many more — ErdTableCard._enumList,
 * erd_table_card.dart:82-86. */
function enumList(values: string[], cap = 12): string {
  return values.length <= cap
    ? values.join(", ")
    : `${values.slice(0, cap).join(", ")} (+${values.length - cap} more)`;
}

/** Everything a column row knows, one fact a line — the card's tooltip
 * (ErdTableCard._columnTip, erd_table_card.dart:64-75). */
export function columnTip(c: ErdColumn): string {
  const hit = tipCache.get(c);
  if (hit !== undefined) return hit;
  const tip = [
    `${c.name}  ${c.dataType}`,
    ...(c.isPrimaryKey ? ["Primary key"] : []),
    ...(c.isForeignKey ? ["Foreign key"] : []),
    c.isNullable ? "Nullable" : "Not null",
    ...(c.isUnique && !c.isPrimaryKey ? ["Unique"] : []),
    ...(c.isIdentity ? ["Generated (identity / auto increment)"] : []),
    ...(c.defaultValue != null ? [`Default: ${c.defaultValue}`] : []),
    ...(c.domainBase != null ? [`Domain over ${c.domainBase}`] : []),
    ...(c.enumValues && c.enumValues.length > 0
      ? [`Values: ${enumList(c.enumValues)}`]
      : []),
    ...(c.comment != null && c.comment !== "" ? [`Note: ${c.comment}`] : []),
  ].join("\n");
  tipCache.set(c, tip);
  return tip;
}

/** Width that shows the table name and every `column  type` row without
 * cutting them, between minCardWidth and maxCardWidth (ErdLayout.widthOf,
 * erd_layout.dart:43-58 — #1276). */
export function widthOf(table: ErdTable): number {
  // Padding 10 + icon 14 + gap 6, name, gap 6, column count, padding 10.
  // m5: glyph units, not code units — a CJK name needs the double width.
  let w =
    46 +
    glyphUnits(table.name) * HEADER_CHAR_PX +
    String(table.columns.length).length * TYPE_CHAR_PX;
  for (const c of table.columns) {
    const type = c.isNullable ? `${c.dataType}?` : c.dataType;
    // Padding 10 + marker slot 26, name, gap 8, type, padding 10.
    const row =
      54 +
      glyphUnits(c.name) * NAME_CHAR_PX +
      glyphUnits(type) * TYPE_CHAR_PX +
      columnBadges(c).length * 18;
    if (row > w) w = row;
  }
  return Math.min(MAX_CARD_W, Math.max(MIN_CARD_W, Math.ceil(w)));
}

export function estimateTableHeight(table: ErdTable): number {
  return HEADER_H + table.columns.length * COL_ROW_H + CARD_PAD_H;
}

/** erdHeaderSlot in erd_saved_layout.dart:499-517 — the picked colour wins,
 * else one palette slot per schema (shared by its tables); a table of the
 * current schema keeps the accent (null slot). Returns the palette index. */
export function headerSlotFor(
  table: string,
  picked?: Record<string, string>,
): number | null {
  const slot = erdHeaderSlot(table, picked ?? {});
  if (slot == null) return null;
  return HEADER_SLOTS.indexOf(slot);
}

/** The card sizes of `tables`, for the frames, the gather and the save. */
export function tableSizes(tables: ErdTable[]): Record<string, ErdPoint> {
  const out: Record<string, ErdPoint> = {};
  for (const t of tables) {
    out[t.name] = { x: widthOf(t), y: estimateTableHeight(t) };
  }
  return out;
}

export type SchemaToFlowOpts = {
  /** The saved positions to merge over the computed layout (#2093). */
  saved?: Record<string, ErdPoint> | null;
  /** The header colours picked per table (slot names). */
  headerColors?: Record<string, string>;
  /** Tables collapsed to their header (#1278). */
  collapsed?: Set<string>;
  /** Tables marked for a group (Shift/Ctrl/Cmd + click). */
  marked?: Set<string>;
};

/** Map catalog → Vue Flow nodes/edges with dagre layout (LR), the saved
 * positions merged over it (withSaved port). The third return value carries
 * every card's size — the frames, the gather and the note attach read it. */
export function schemaToFlow(
  schema: ErdSchema,
  opts: SchemaToFlowOpts = {},
): {
  nodes: Node<ErdTableNodeData>[];
  edges: Edge[];
  sizes: Record<string, ErdPoint>;
} {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({ rankdir: "LR", nodesep: 40, ranksep: 80, marginx: 24, marginy: 24 });

  const sizes = tableSizes(schema.tables);
  for (const table of schema.tables) {
    const size = sizes[table.name]!;
    g.setNode(table.name, { width: size.x, height: size.y });
  }
  for (const rel of schema.relations) {
    if (!g.hasNode(rel.fromTable) || !g.hasNode(rel.toTable)) continue;
    // Edge direction: referenced ← referencing for left-to-right parents→children feel.
    g.setEdge(rel.toTable, rel.fromTable);
  }
  dagre.layout(g);

  const computed: Record<string, ErdPoint> = {};
  for (const table of schema.tables) {
    const pos = g.node(table.name);
    const size = sizes[table.name]!;
    computed[table.name] = {
      x: (pos?.x ?? 0) - size.x / 2,
      y: (pos?.y ?? 0) - size.y / 2,
    };
  }
  const positions = withSavedPositions(computed, sizes, opts.saved ?? null);

  const nodes: Node<ErdTableNodeData>[] = schema.tables.map((table) => ({
    id: table.name,
    type: "erdTable",
    position: positions[table.name] ?? computed[table.name]!,
    // #2287 G6: the live ErdTable (columns array and all) goes into the
    // flow data marked raw — a deep-reactive proxy over the whole
    // catalog re-proxied every column read per drag frame.
    data: {
      table: markRaw(table),
      headerSlot: headerSlotFor(table.name, opts.headerColors),
      collapsed: opts.collapsed?.has(table.name) ?? false,
    },
    class: opts.marked?.has(table.name) ? "marked" : undefined,
    draggable: true,
    style: { width: `${sizes[table.name]!.x}px`, zIndex: "1" },
  }));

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

  return { nodes, edges, sizes };
}

// ---- Group frames and notes (#2093) -----------------------------------------

/** Space between a group's frame and its cards, and the frame's title band
 * above them (ErdLayout.framePadding / frameTitleHeight). */
export const FRAME_PADDING = 12;
export const FRAME_TITLE_HEIGHT = 24;

export type ErdFrame = { x: number; y: number; width: number; height: number };

function overlaps(a: ErdFrame, b: ErdFrame): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/** The frame around `tables` (those in `positions`): their cards' bounds
 * with the padding and the title band on top; null when none is here. */
export function frameOf(
  tables: Iterable<string>,
  positions: Record<string, ErdPoint>,
  sizes: Record<string, ErdPoint>,
): ErdFrame | null {
  let box: { l: number; t: number; r: number; b: number } | null = null;
  for (const name of tables) {
    const p = positions[name];
    if (p == null) continue;
    const size = sizes[name] ?? { x: CARD_W, y: HEADER_H };
    box =
      box == null
        ? { l: p.x, t: p.y, r: p.x + size.x, b: p.y + size.y }
        : {
            l: Math.min(box.l, p.x),
            t: Math.min(box.t, p.y),
            r: Math.max(box.r, p.x + size.x),
            b: Math.max(box.b, p.y + size.y),
          };
  }
  if (box == null) return null;
  return {
    x: box.l - FRAME_PADDING,
    y: box.t - FRAME_PADDING - FRAME_TITLE_HEIGHT,
    width: box.r - box.l + 2 * FRAME_PADDING,
    height: box.b - box.t + 2 * FRAME_PADDING + FRAME_TITLE_HEIGHT,
  };
}

/** Whether the frame of `members` covers a card that is not one of them. */
export function frameCoversOthers(
  members: Iterable<string>,
  positions: Record<string, ErdPoint>,
  sizes: Record<string, ErdPoint>,
): boolean {
  const set = new Set(members);
  const frame = frameOf(set, positions, sizes);
  if (frame == null) return false;
  for (const [name, p] of Object.entries(positions)) {
    if (set.has(name)) continue;
    const size = sizes[name] ?? { x: CARD_W, y: HEADER_H };
    if (overlaps(frame, { x: p.x, y: p.y, width: size.x, height: size.y }))
      return true;
  }
  return false;
}

/** Gap between the cards of a gathered group (ErdLayout.gatherGapX). */
const GATHER_GAP_X = 60;
/** Vertical gap between cards of one layer (ErdLayout.cardGap). */
const CARD_GAP = 44;
/** Horizontal gap between layers (ErdLayout.layerGap). */
const LAYER_GAP = 110;

/**
 * The members packed into one near-square block in reading order, so their
 * frame covers no other card (ErdLayout.gather port). The block goes where
 * the first free member position was, else right of every other card.
 * Returns the new positions of the members, or null when nothing moves.
 */
export function gather(
  members: string[],
  positions: Record<string, ErdPoint>,
  sizes: Record<string, ErdPoint>,
): Record<string, ErdPoint> | null {
  const names = members
    .filter((m) => positions[m] != null)
    .sort((a, b) => {
      const pa = positions[a]!;
      const pb = positions[b]!;
      return pa.y !== pb.y ? pa.y - pb.y : pa.x - pb.x;
    });
  if (names.length < 2) return null;
  const set = new Set(names);
  const cols = Math.ceil(Math.sqrt(names.length));
  const rows = Math.ceil(names.length / cols);
  const colWidth = new Array<number>(cols).fill(0);
  const rowHeight = new Array<number>(rows).fill(0);
  for (let i = 0; i < names.length; i++) {
    const size = sizes[names[i]!] ?? { x: CARD_W, y: HEADER_H };
    colWidth[i % cols] = Math.max(colWidth[i % cols]!, size.x);
    rowHeight[Math.floor(i / cols)] = Math.max(rowHeight[Math.floor(i / cols)]!, size.y);
  }
  const colX = [0];
  for (let c = 0; c < cols - 1; c++) {
    colX.push(colX[c]! + colWidth[c]! + GATHER_GAP_X);
  }
  const rowY = [0];
  for (let r = 0; r < rows - 1; r++) {
    rowY.push(rowY[r]! + rowHeight[r]! + CARD_GAP);
  }
  const blockW = colX[cols - 1]! + colWidth[cols - 1]!;
  const blockH = rowY[rows - 1]! + rowHeight[rows - 1]!;

  const others = Object.entries(positions)
    .filter(([name]) => !set.has(name))
    .map(([name, p]) => {
      const size = sizes[name] ?? { x: CARD_W, y: HEADER_H };
      return {
        x: p.x - 8,
        y: p.y - 8,
        width: size.x + 16,
        height: size.y + 16,
      };
    });
  const frameAt = (o: ErdPoint): ErdFrame => ({
    x: o.x - FRAME_PADDING,
    y: o.y - FRAME_PADDING - FRAME_TITLE_HEIGHT,
    width: blockW + 2 * FRAME_PADDING,
    height: blockH + 2 * FRAME_PADDING + FRAME_TITLE_HEIGHT,
  });
  const free = (o: ErdPoint) =>
    !others.some((r) => overlaps(frameAt(o), r));

  const minX = FRAME_PADDING + 8;
  const minY = FRAME_TITLE_HEIGHT + FRAME_PADDING + 8;
  const clamp = (o: ErdPoint): ErdPoint => ({
    x: Math.max(minX, o.x),
    y: Math.max(minY, o.y),
  });
  let origin = clamp({ ...positions[names[0]!]! });
  let placed = false;
  for (const n of names) {
    const o = clamp({ ...positions[n]! });
    if (free(o)) {
      origin = o;
      placed = true;
      break;
    }
  }
  if (!placed) {
    let right = 0;
    for (const [name, p] of Object.entries(positions)) {
      if (set.has(name)) continue;
      const size = sizes[name] ?? { x: CARD_W, y: HEADER_H };
      right = Math.max(right, p.x + size.x);
    }
    origin = clamp({ x: right + LAYER_GAP, y: positions[names[0]!]!.y });
  }
  const out: Record<string, ErdPoint> = {};
  for (let i = 0; i < names.length; i++) {
    out[names[i]!] = {
      x: origin.x + colX[i % cols]!,
      y: origin.y + rowY[Math.floor(i / cols)]!,
    };
  }
  return out;
}

/** The Vue Flow node of a group's frame; null when no member is placed. */
export function groupFrameNode(
  group: ErdGroupDoc,
  positions: Record<string, ErdPoint>,
  sizes: Record<string, ErdPoint>,
  handlers: Partial<ErdGroupNodeData> = {},
): Node<ErdGroupNodeData> | null {
  const frame = frameOf(group.tables, positions, sizes);
  if (frame == null) return null;
  return {
    id: `frame-${group.id}`,
    type: "erdGroupFrame",
    position: { x: frame.x, y: frame.y },
    data: { group, isSchema: group.id.startsWith("schema:"), ...handlers },
    draggable: false,
    selectable: false,
    focusable: false,
    // Behind the cards, above the pane (#2287's render-order note).
    style: {
      width: `${frame.width}px`,
      height: `${frame.height}px`,
      zIndex: "0",
    },
  };
}

/** The Vue Flow node of a sticky note; drag and resize are the node's own. */
export function noteNode(
  note: ErdNoteDoc,
  handlers: Partial<ErdNoteNodeData> = {},
): Node<ErdNoteNodeData> {
  return {
    // Prefixed: a table may be named like a note id (`n1`).
    id: `note-${note.id}`,
    type: "erdNote",
    position: { x: note.x, y: note.y },
    data: { note, ...handlers },
    draggable: true,
    selectable: false,
    focusable: false,
    style: {
      width: `${note.width}px`,
      height: `${note.height}px`,
      zIndex: "2",
    },
  };
}