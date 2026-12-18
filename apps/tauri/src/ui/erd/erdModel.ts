/**
 * The ER diagram's saved-state model (#2093) — a port of
 * `core/erd/erd_saved_layout.dart`, `erd_group_ops.dart`, `erd_note_ops.dart`
 * and `erd_note_text.dart`: the `v1` document (positions, collapsed/hidden
 * tables, detail, viewport, header colours, groups, notes, saved views),
 * its JSON codec with the same validation, and the pure operations on it.
 *
 * Everything here is immutable data in / immutable data out, so the rules
 * are unit-testable without a canvas (#1362 parity).
 */
import type { ErdSchema, ErdTable } from "../../api/connection";
import { userCollator } from "../../lib/collator";

/** How much of each card the diagram shows (#1278 parity). */
export type ErdDetail = "names" | "keys" | "all";

export const ERD_DETAILS: readonly ErdDetail[] = ["names", "keys", "all"];

/** A table's card position — the canvas writes flow coordinates here. */
export type ErdPoint = { x: number; y: number };

export type ErdGroupDoc = {
  id: string;
  name: string;
  /** A palette slot name ([HEADER_SLOTS]); follows the theme. */
  color: string;
  note?: string | null;
  /** A table is in one group at most. */
  tables: string[];
};

export type ErdNoteDoc = {
  id: string;
  /** Markdown-light text: `**bold**` and `- ` lists. */
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** A palette slot name; null is the neutral note. */
  color?: string | null;
  /** The table this note moves with. */
  attachedTo?: string | null;
};

/** A named view: the tables it shows and how they were arranged. */
export type ErdSavedViewDoc = {
  id: string;
  name: string;
  tables: string[];
  layout: ErdSavedLayoutDoc;
};

/** What the user arranged on a diagram and wants back next time. */
export type ErdSavedLayoutDoc = {
  positions: Record<string, ErdPoint>;
  collapsed: string[];
  hidden: string[];
  detail: ErdDetail;
  /** Zoom and pan of the canvas; null when never saved (the view fits). */
  scale: number | null;
  translation: ErdPoint | null;
  /** Header colour picked per table: a palette slot name. */
  headerColors: Record<string, string>;
  groups: ErdGroupDoc[];
  notes: ErdNoteDoc[];
  views: ErdSavedViewDoc[];
  activeView: string | null;
};

/** Palette slots a card header can take: the theme's five chart colours. */
export const HEADER_SLOTS = ["type1", "type2", "type3", "type4", "type5"] as const;

export type ErdSlot = (typeof HEADER_SLOTS)[number];

export const NOTE_DEFAULT_WIDTH = 200;
export const NOTE_DEFAULT_HEIGHT = 110;
export const NOTE_MIN_WIDTH = 120;
export const NOTE_MIN_HEIGHT = 60;

export function isSlot(v: unknown): v is ErdSlot {
  return typeof v === "string" && (HEADER_SLOTS as readonly string[]).includes(v);
}

/**
 * The palette slot of a schema: the same for every table in it
 * (`erdSchemaSlot`, erd_saved_layout.dart:511-517).
 */
export function erdSchemaSlot(schema: string): ErdSlot {
  let hash = 0;
  for (const unit of schema) {
    hash = (hash * 31 + (unit.codePointAt(0) ?? 0)) & 0x7fffffff;
  }
  return HEADER_SLOTS[hash % HEADER_SLOTS.length]!;
}

/**
 * The header slot of a table: the picked one, else the per-schema one,
 * else null (a table of the current schema keeps the accent).
 */
export function erdHeaderSlot(
  table: string,
  picked: Record<string, string>,
): ErdSlot | null {
  const chosen = picked[table];
  if (isSlot(chosen)) return chosen;
  const dot = table.indexOf(".");
  if (dot <= 0) return null;
  return erdSchemaSlot(table.slice(0, dot));
}

export function emptyLayout(): ErdSavedLayoutDoc {
  return {
    positions: {},
    collapsed: [],
    hidden: [],
    detail: "all",
    scale: null,
    translation: null,
    headerColors: {},
    groups: [],
    notes: [],
    views: [],
    activeView: null,
  };
}

/** This state with no table hidden (*All tables* once hidden went to a view). */
export function showingAll(s: ErdSavedLayoutDoc): ErdSavedLayoutDoc {
  return { ...s, hidden: [] };
}

/** The document to store: the base state with the views as they are now. */
export function withViews(
  s: ErdSavedLayoutDoc,
  views: ErdSavedViewDoc[],
  activeView: string | null,
  headerColors?: Record<string, string>,
): ErdSavedLayoutDoc {
  return {
    ...s,
    views,
    activeView,
    headerColors: headerColors ?? s.headerColors,
  };
}

/** The state to show for a view: everything not in `tables` hidden. */
export function viewAsLayout(
  view: ErdSavedViewDoc,
  allTables: string[],
  headerColors: Record<string, string>,
): ErdSavedLayoutDoc {
  const shown = new Set(view.tables);
  return {
    positions: view.layout.positions,
    collapsed: [...view.layout.collapsed],
    hidden: allTables.filter((t) => !shown.has(t)),
    detail: view.layout.detail,
    scale: view.layout.scale,
    translation: view.layout.translation,
    headerColors,
    groups: view.layout.groups,
    notes: view.layout.notes,
    views: [],
    activeView: null,
  };
}

/** The layout without the tables that no longer exist (keepOnly port). */
export function keepOnly(
  s: ErdSavedLayoutDoc,
  tables: Set<string>,
): ErdSavedLayoutDoc {
  const positions: Record<string, ErdPoint> = {};
  for (const [k, v] of Object.entries(s.positions)) {
    if (tables.has(k)) positions[k] = v;
  }
  const headerColors: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.headerColors)) {
    if (tables.has(k)) headerColors[k] = v;
  }
  return {
    ...s,
    positions,
    collapsed: s.collapsed.filter((t) => tables.has(t)),
    hidden: s.hidden.filter((t) => tables.has(t)),
    headerColors,
    groups: s.groups
      .filter((g) => g.tables.some((t) => tables.has(t)))
      .map((g) => ({
        ...g,
        tables: g.tables.filter((t) => tables.has(t)),
      })),
    // A note of a gone table stays where it was, unattached.
    notes: s.notes.map((n) =>
      n.attachedTo == null || tables.has(n.attachedTo) ? n : { ...n, attachedTo: null },
    ),
    views: s.views.map((v) => keepViewOnly(v, tables)),
  };
}

function keepViewOnly(v: ErdSavedViewDoc, tables: Set<string>): ErdSavedViewDoc {
  return {
    id: v.id,
    name: v.name,
    tables: v.tables.filter((t) => tables.has(t)),
    layout: keepOnly(v.layout, tables),
  };
}

// ---- Serialization (the `v1` document) ------------------------------------

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

export function encodeLayout(s: ErdSavedLayoutDoc): string {
  return JSON.stringify(layoutFromJson(s, true));
}

function groupToJson(g: ErdGroupDoc): Record<string, unknown> {
  return {
    id: g.id,
    name: g.name,
    color: g.color,
    ...(g.note != null ? { note: g.note } : {}),
    tables: g.tables,
  };
}

function noteToJson(n: ErdNoteDoc): Record<string, unknown> {
  return {
    id: n.id,
    text: n.text,
    x: round1(n.x),
    y: round1(n.y),
    w: round1(n.width),
    h: round1(n.height),
    ...(n.color != null ? { color: n.color } : {}),
    ...(n.attachedTo != null ? { table: n.attachedTo } : {}),
  };
}

function viewToJson(v: ErdSavedViewDoc): Record<string, unknown> {
  return {
    id: v.id,
    name: v.name,
    // #2729: the shared collator — these id orders are user-visible
    // (saved-view tables), not engine parity.
    tables: [...v.tables].sort(userCollator.compare),
    layout: layoutFromJson(v.layout, false),
  };
}

function layoutFromJson(
  s: ErdSavedLayoutDoc,
  encodeViews: boolean,
): Record<string, unknown> {
  const json: Record<string, unknown> = {
    v: 1,
    positions: Object.fromEntries(
      Object.entries(s.positions).map(([k, p]) => [k, [round1(p.x), round1(p.y)]]),
    ),
    collapsed: [...s.collapsed].sort(userCollator.compare),
    hidden: [...s.hidden].sort(userCollator.compare),
    detail: s.detail,
  };
  if (s.scale != null) json.scale = s.scale;
  if (s.translation != null)
    json.translation = [round1(s.translation.x), round1(s.translation.y)];
  if (Object.keys(s.headerColors).length > 0) json.headerColors = s.headerColors;
  if (s.groups.length > 0) json.groups = s.groups.map(groupToJson);
  if (s.notes.length > 0) json.notes = s.notes.map(noteToJson);
  if (encodeViews && s.views.length > 0) json.views = s.views.map(viewToJson);
  if (s.activeView != null) json.activeView = s.activeView;
  return json;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function point(v: unknown): ErdPoint | null {
  if (Array.isArray(v) && v.length === 2) {
    const x = num(v[0]);
    const y = num(v[1]);
    if (x != null && y != null) return { x, y };
  }
  return null;
}

function names(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((n): n is string => typeof n === "string") : [];
}

function groupFromJson(v: unknown): ErdGroupDoc | null {
  if (typeof v !== "object" || v === null) return null;
  const j = v as Record<string, unknown>;
  const id = typeof j.id === "string" ? j.id : "";
  const name = typeof j.name === "string" ? j.name.trim() : "";
  const tables = names(j.tables);
  if (id === "" || name === "" || !isSlot(j.color) || tables.length === 0)
    return null;
  const note = typeof j.note === "string" && j.note.trim() !== "" ? j.note : null;
  return { id, name, color: j.color, note, tables: [...new Set(tables)] };
}

function noteFromJson(v: unknown): ErdNoteDoc | null {
  if (typeof v !== "object" || v === null) return null;
  const j = v as Record<string, unknown>;
  const id = typeof j.id === "string" ? j.id : "";
  if (id === "" || typeof j.text !== "string") return null;
  const x = num(j.x);
  const y = num(j.y);
  if (x == null || y == null) return null;
  const w = num(j.w);
  const h = num(j.h);
  return {
    id,
    text: j.text,
    x,
    y,
    width: clamp(w ?? NOTE_DEFAULT_WIDTH, NOTE_MIN_WIDTH, 2000),
    height: clamp(h ?? NOTE_DEFAULT_HEIGHT, NOTE_MIN_HEIGHT, 2000),
    color: isSlot(j.color) ? j.color : null,
    attachedTo:
      typeof j.table === "string" && j.table !== "" ? j.table : null,
  };
}

function viewFromJson(v: unknown): ErdSavedViewDoc | null {
  if (typeof v !== "object" || v === null) return null;
  const j = v as Record<string, unknown>;
  const id = typeof j.id === "string" ? j.id : "";
  const name = typeof j.name === "string" ? j.name.trim() : "";
  if (id === "" || name === "" || !Array.isArray(j.tables)) return null;
  const layout = layoutFromJsonDoc(j.layout);
  if (layout == null) return null;
  return {
    id,
    name,
    tables: names(j.tables),
    // A view's layout carries no views of its own.
    layout: { ...layout, views: [], activeView: null },
  };
}

/** Null when `json` is not a layout this version can read. */
export function layoutFromJsonDoc(json: unknown): ErdSavedLayoutDoc | null {
  if (typeof json !== "object" || json === null || Array.isArray(json))
    return null;
  const j = json as Record<string, unknown>;
  const positions: Record<string, ErdPoint> = {};
  if (typeof j.positions === "object" && j.positions !== null) {
    for (const [k, v] of Object.entries(j.positions as Record<string, unknown>)) {
      const p = point(v);
      if (p != null) positions[k] = p;
    }
  }
  const scale = num(j.scale);
  const headerColors: Record<string, string> = {};
  if (typeof j.headerColors === "object" && j.headerColors !== null) {
    for (const [k, v] of Object.entries(j.headerColors as Record<string, unknown>)) {
      if (isSlot(v)) headerColors[k] = v;
    }
  }
  const detail =
    j.detail === "names" || j.detail === "keys" || j.detail === "all"
      ? j.detail
      : "all";
  const groups: ErdGroupDoc[] = [];
  const grouped = new Set<string>();
  if (Array.isArray(j.groups)) {
    for (const raw of j.groups) {
      const g = groupFromJson(raw);
      if (g == null || groups.some((o) => o.id === g.id)) continue;
      // A table in two groups keeps the first.
      const tables = g.tables.filter((t) => !grouped.has(t));
      for (const t of tables) grouped.add(t);
      if (tables.length > 0) groups.push({ ...g, tables });
    }
  }
  const notes: ErdNoteDoc[] = [];
  if (Array.isArray(j.notes)) {
    for (const raw of j.notes) {
      const n = noteFromJson(raw);
      if (n != null && !notes.some((o) => o.id === n.id)) notes.push(n);
    }
  }
  const views: ErdSavedViewDoc[] = [];
  if (Array.isArray(j.views)) {
    for (const raw of j.views) {
      const v = viewFromJson(raw);
      if (v != null && !views.some((o) => o.id === v.id)) views.push(v);
    }
  }
  const active = j.activeView;
  return {
    positions,
    collapsed: names(j.collapsed),
    hidden: names(j.hidden),
    detail,
    scale: scale != null && scale > 0 ? scale : null,
    translation: point(j.translation),
    headerColors,
    groups,
    notes,
    views,
    activeView:
      typeof active === "string" && views.some((v) => v.id === active)
        ? active
        : null,
  };
}

/** Null on garbage — a broken saved layout must not keep the diagram away. */
export function decodeLayout(text: string): ErdSavedLayoutDoc | null {
  try {
    return layoutFromJsonDoc(JSON.parse(text));
  } catch {
    return null;
  }
}

// ---- Groups (erd_group_ops.dart parity) ------------------------------------

/** The group a table belongs to, if any. */
export function groupOf(
  groups: ErdGroupDoc[],
  table: string,
): ErdGroupDoc | null {
  for (const g of groups) {
    if (g.tables.includes(table)) return g;
  }
  return null;
}

/** `tables` out of every group but `except`; an emptied group goes. */
export function ungroupTables(
  groups: ErdGroupDoc[],
  tables: Set<string>,
  except?: string,
): ErdGroupDoc[] {
  const out = [...groups];
  for (let i = out.length - 1; i >= 0; i--) {
    const g = out[i]!;
    if (g.id === except || !g.tables.some((t) => tables.has(t))) continue;
    const left = g.tables.filter((t) => !tables.has(t));
    if (left.length === 0) {
      out.splice(i, 1);
    } else {
      out[i] = { ...g, tables: left };
    }
  }
  return out;
}

/** The number for the next default group name, `Group <n>`. */
export function nextNameNumber(groups: ErdGroupDoc[]): number {
  let n = groups.length + 1;
  while (groups.some((g) => g.name === `Group ${n}`)) {
    n++;
  }
  return n;
}

/** The number for the next group id, `g<n>`; it also picks the colour. */
export function nextIdNumber(groups: ErdGroupDoc[]): number {
  let id = 1;
  while (groups.some((g) => g.id === `g${id}`)) {
    id++;
  }
  return id;
}

/**
 * `groups` with `tables` taken out of their groups and put in a new group;
 * `tableNames` keeps the diagram order. Returns the new list.
 */
export function withNewGroup(
  groups: ErdGroupDoc[],
  tables: Set<string>,
  tableNames: string[],
  name: string,
  note?: string | null,
): ErdGroupDoc[] {
  const id = nextIdNumber(groups);
  return [
    ...ungroupTables(groups, tables),
    {
      id: `g${id}`,
      name,
      note: note ?? null,
      color: HEADER_SLOTS[(id - 1) % HEADER_SLOTS.length]!,
      tables: tableNames.filter((t) => tables.has(t)),
    },
  ];
}

/** `groups` with `tables` moved (out of the other groups) into the group `id`. */
export function addTablesToGroup(
  groups: ErdGroupDoc[],
  id: string,
  tables: Set<string>,
): ErdGroupDoc[] {
  const out = ungroupTables(groups, tables, id);
  const i = out.findIndex((g) => g.id === id);
  if (i < 0) return out;
  const g = out[i]!;
  out[i] = {
    ...g,
    tables: [...g.tables, ...[...tables].filter((t) => !g.tables.includes(t))],
  };
  return out;
}

/** Groups by schema for the tables of `tables` that no group holds, when
 * they span more than one schema; none otherwise (erdSchemaGroups port).
 * A table of the current schema (no `schema.` prefix) gets no frame. */
export function erdSchemaGroups(
  tables: string[],
  groups: ErdGroupDoc[],
): ErdGroupDoc[] {
  const schemas = new Map<string, string[]>();
  for (const t of tables) {
    const dot = t.indexOf(".");
    const key = dot <= 0 ? "" : t.slice(0, dot);
    const list = schemas.get(key) ?? [];
    list.push(t);
    schemas.set(key, list);
  }
  if (schemas.size < 2) return [];
  const grouped = new Set<string>();
  for (const g of groups) for (const t of g.tables) grouped.add(t);
  const out: ErdGroupDoc[] = [];
  for (const [schema, list] of schemas) {
    if (schema === "") continue;
    const free = list.filter((t) => !grouped.has(t));
    if (free.length > 0) {
      out.push({
        id: `schema:${schema}`,
        name: schema,
        color: erdSchemaSlot(schema),
        note: null,
        tables: free,
      });
    }
  }
  return out;
}

// ---- Notes (erd_note_ops.dart parity) --------------------------------------

/** The id for a new note: the first `n<number>` no note has. */
export function nextNoteId(notes: ErdNoteDoc[]): string {
  let n = 1;
  while (notes.some((o) => o.id === `n${n}`)) {
    n++;
  }
  return `n${n}`;
}

/** A new note holding `text`, centred on `centre` but never closer than
 * 8 px to the canvas origin. */
export function createNote(
  notes: ErdNoteDoc[],
  text: string,
  centre: ErdPoint,
): ErdNoteDoc {
  return {
    id: nextNoteId(notes),
    text,
    x: Math.max(8, centre.x - NOTE_DEFAULT_WIDTH / 2),
    y: Math.max(8, centre.y - NOTE_DEFAULT_HEIGHT / 2),
    width: NOTE_DEFAULT_WIDTH,
    height: NOTE_DEFAULT_HEIGHT,
    color: null,
    attachedTo: null,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** `note` moved by `screenDelta` at zoom `scale`, kept on the canvas. */
export function moveNote(
  note: ErdNoteDoc,
  screenDelta: ErdPoint,
  scale: number,
): ErdNoteDoc {
  const k = scale === 0 ? 1 : scale;
  return {
    ...note,
    x: Math.max(0, note.x + screenDelta.x / k),
    y: Math.max(0, note.y + screenDelta.y / k),
  };
}

/** `note` resized by `screenDelta` at zoom `scale`, not below its minimum. */
export function resizeNote(
  note: ErdNoteDoc,
  screenDelta: ErdPoint,
  scale: number,
): ErdNoteDoc {
  const k = scale === 0 ? 1 : scale;
  return {
    ...note,
    width: Math.max(NOTE_MIN_WIDTH, note.width + screenDelta.x / k),
    height: Math.max(NOTE_MIN_HEIGHT, note.height + screenDelta.y / k),
  };
}

/** The table of `visible` whose card is nearest the middle of `note`. */
export function nearestTable(
  note: ErdNoteDoc,
  positions: Record<string, ErdPoint>,
  sizes: Record<string, ErdPoint>,
  visible: ErdTable[],
): string | null {
  const c = { x: note.x + note.width / 2, y: note.y + note.height / 2 };
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const t of visible) {
    const p = positions[t.name];
    if (p == null) continue;
    const size = sizes[t.name] ?? { x: 220, y: 100 };
    const center = { x: p.x + size.x / 2, y: p.y + size.y / 2 };
    const d = Math.hypot(center.x - c.x, center.y - c.y);
    if (d < bestDistance) {
      bestDistance = d;
      best = t.name;
    }
  }
  return best;
}

// ---- Markdown-light note text (erd_note_text.dart parity) ------------------

export type ErdNoteRun = { text: string; bold: boolean };
export type ErdNoteLine = { runs: ErdNoteRun[]; bullet: boolean };

/** `**bold**` and `- ` lists; everything else is plain. An unclosed `**`
 * is kept as typed. */
export function parseErdNote(text: string): ErdNoteLine[] {
  const lines: ErdNoteLine[] = [];
  for (const raw of text.split("\n")) {
    let line = raw;
    let bullet = false;
    const m = /^\s*[-*] +/.exec(line);
    if (m != null) {
      bullet = true;
      line = line.slice(m[0].length);
    }
    const runs: ErdNoteRun[] = [];
    let bold = false;
    const parts = line.split("**");
    // An odd number of markers leaves the last one unclosed.
    const closed = parts.length % 2 === 1;
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      if (i > 0 && last && !closed && bold) {
        runs.push({ text: `**${parts[i]}`, bold: false });
      } else if (parts[i]!.length > 0) {
        runs.push({ text: parts[i]!, bold });
      }
      bold = !bold;
    }
    lines.push({ runs, bullet });
  }
  return lines;
}

// ---- Search + visibility (ErdLayoutEngine ports) ---------------------------

/* #2723: the search re-lowered every table name per keystroke — names
   recur across keystrokes, so the lowered form is memoised. Bounded by
   distinct names across every schema opened this session (module-level,
   never cleared; #2746 m3). */
const loweredNameCache = new Map<string, string>();

/** The tables whose name contains `query`, at most `limit`, best first. */
export function matchTables(
  schema: ErdSchema,
  query: string,
  limit = 8,
): ErdTable[] {
  const q = query.toLowerCase();
  return schema.tables
    .filter((t) => {
      let lowered = loweredNameCache.get(t.name);
      if (lowered === undefined) {
        lowered = t.name.toLowerCase();
        loweredNameCache.set(t.name, lowered);
      }
      return lowered.includes(q);
    })
    .slice(0, limit);
}

/**
 * The schema as drawn: `hidden` tables gone, columns cut to keys in
 * keys-only mode, and `collapsed` cards without columns (visibleOf port).
 */
export function visibleOf(
  schema: ErdSchema,
  opts: { hidden: Set<string>; collapsed: Set<string>; detail: ErdDetail },
): ErdSchema {
  const tables = schema.tables
    .filter((t) => !opts.hidden.has(t.name))
    .map((t) => ({
      ...t,
      columns:
        opts.collapsed.has(t.name) || opts.detail === "names"
          ? []
          : t.columns.filter(
              (c) =>
                opts.detail === "all" || c.isPrimaryKey || c.isForeignKey,
            ),
    }));
  const present = new Set(tables.map((t) => t.name));
  return {
    ...schema,
    tables,
    relations: schema.relations.filter(
      (r) => present.has(r.fromTable) && present.has(r.toTable),
    ),
  };
}

/**
 * The computed positions with the saved ones merged in (withSaved port):
 * tables the saved layout does not know keep their computed arrangement,
 * moved right of the saved cards so nothing overlap.
 */
export function withSavedPositions(
  computed: Record<string, ErdPoint>,
  sizes: Record<string, ErdPoint>,
  saved: Record<string, ErdPoint> | null,
  layerGap = 110,
): Record<string, ErdPoint> {
  if (saved == null || Object.keys(saved).length === 0) return computed;
  const out: Record<string, ErdPoint> = { ...computed };
  let savedRight = 0;
  let newLeft: number | null = null;
  for (const [name, p] of Object.entries(computed)) {
    const sp = saved[name];
    const w = sizes[name]?.x ?? 220;
    if (sp != null) {
      savedRight = Math.max(savedRight, sp.x + w);
    } else {
      newLeft = newLeft == null ? p.x : Math.min(newLeft, p.x);
    }
  }
  const shift = newLeft == null ? 0 : savedRight + layerGap - newLeft;
  for (const [name, p] of Object.entries(computed)) {
    const sp = saved[name];
    if (sp != null) out[name] = { ...sp };
    else if (shift !== 0) out[name] = { x: p.x + shift, y: p.y };
  }
  return out;
}