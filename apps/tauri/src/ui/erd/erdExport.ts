/**
 * The ERD export writers (#2094) — TS ports of the Flutter side:
 * `ErdExport.toMermaid` / `toDbml` / `toSvg` (erd_export.dart) and the
 * one-page PDF of `image_pdf.dart`. Pure text/bytes: the Mermaid writer
 * takes the catalog only, the DBML writer takes the catalog plus the
 * document's groups/notes, the SVG writer takes the LIVE canvas positions
 * (like the screen, drags included) and draws the group frames and sticky
 * notes, and the PDF places a rasterized canvas on an A4/A3 page.
 */
import type { ErdRelation, ErdSchema, ErdTable } from "../../api/connection";
import { chartPalette } from "../../charts/toEchartsOption";
import {
  crowFoot,
  endLabel,
  optionalCircle,
  oneBar,
  roundedPathD,
  type Pt,
} from "./erdGeometry";
import {
  HEADER_SLOTS,
  parseErdNote,
  type ErdGroupDoc,
  type ErdNoteDoc,
} from "./erdModel";
import {
  COLS_PAD_TOP,
  COL_ROW_H,
  HEADER_H,
  columnBadges,
  estimateTableHeight,
  frameOf,
  headerSlotFor,
  tableSizes,
  widthOf,
} from "./layout";
import { glyphUnits, glyphWidth } from "../../lib/textWidth";

/* ── Mermaid ─────────────────────────────────────────────────────────── */

/** Mermaid identifiers: anything but [A-Za-z0-9_] collapses to `_`.
 * #2704 m5: non-ASCII collapses PER CODE POINT, not per code unit — a
 * CJK name's 2-unit surrogate pairs used to become "___" per half, so
 * two different 2-CJK-character names collided on the same id. */
function id(s: string): string {
  const r = [...s].map((ch) => (/^[A-Za-z0-9_]$/.test(ch) ? ch : "_")).join("");
  return r.length === 0 ? "_" : r;
}

/** Mermaid.js `erDiagram` source (ErdExport.toMermaid). */
export function toMermaid(schema: ErdSchema): string {
  const b: string[] = ["erDiagram"];
  for (const t of schema.tables) {
    b.push(`  ${id(t.name)} {`);
    for (const c of t.columns) {
      const keys = [c.isPrimaryKey ? "PK" : "", c.isForeignKey ? "FK" : ""]
        .filter(Boolean)
        .join(",");
      const type =
        c.dataType.trim().length === 0 ? "unknown" : id(c.dataType.trim());
      b.push(`    ${type} ${id(c.name)}${keys ? ` ${keys}` : ""}`);
    }
    b.push("  }");
  }
  // The FK end as on screen: zero or many when the column may be NULL,
  // one or many otherwise.
  for (const r of schema.relations) {
    const many = r.optional ? "o{" : "|{";
    b.push(
      `  ${id(r.toTable)} ||--${many} ${id(r.fromTable)} : "${r.fromColumn.replace(/"/g, "")}"`,
    );
  }
  return `${b.join("\n")}\n`;
}

/* ── DBML ─────────────────────────────────────────────────────────────── */

const DBML_PLAIN_TYPE = /^[A-Za-z_][A-Za-z0-9_]*(\(\s*\d+(\s*,\s*\d+)*\s*\))?(\[\])?$/;
const DBML_NUMBER = /^-?\d+(\.\d+)?$/;
// 'text' with an optional ::cast after it.
const DBML_QUOTED = /^'((?:[^']|'')*)'(?:::[^']*)?$/;

function q(name: string): string {
  return `"${name.replace(/"/g, '\\"')}"`;
}

/** `"schema"."table"` for `schema.table`, else `"table"`. */
function dbmlTable(name: string): string {
  const dot = name.indexOf(".");
  if (dot <= 0 || dot === name.length - 1) return q(name);
  return `${q(name.slice(0, dot))}.${q(name.slice(dot + 1))}`;
}

/** A column's type: bare when DBML reads it as one word, quoted otherwise. */
function dbmlType(type: string): string {
  const t = type.trim();
  if (t.length === 0) return '"unknown"';
  return DBML_PLAIN_TYPE.test(t) ? t : q(t);
}

/** A default as DBML writes it: number/boolean/null as is, a string literal
 * as a string (its `::cast` dropped), anything else as a backtick expression. */
function dbmlDefault(value: string): string {
  const v = value.trim();
  const lower = v.toLowerCase();
  if (DBML_NUMBER.test(v) || lower === "true" || lower === "false" || lower === "null") {
    return lower === "null" || lower === "true" || lower === "false" ? lower : v;
  }
  const m = DBML_QUOTED.exec(v);
  if (m != null) {
    return `'${m[1]!.replace(/''/g, "\\'")}'`;
  }
  return `\`${v.replace(/`/g, "'")}\``;
}

export type DbmlOptions = {
  /** `#rrggbb` header color per table name (the on-screen tint). */
  headerColors?: Record<string, string>;
  /** The header colors the user picked per table (palette slot names) —
   * resolved into `headerColors` when it is not given (#2703). */
  headerColorsPicked?: Record<string, string>;
  /** The user's table groups — `TableGroup` blocks (#2093 parity). */
  groups?: ErdGroupDoc[];
  /** The sticky notes — `Note` blocks (#2093 parity). */
  notes?: ErdNoteDoc[];
};

/** A DBML string literal; one with a line break is a `'''` block. */
function dbmlString(s: string): string {
  const text = s.replace(/\\/g, "\\\\");
  if (text.includes("\n")) {
    return `'''\n${text.replace(/'''/g, "\\'''")}\n'''`;
  }
  return `'${text.replace(/'/g, "\\'")}'`;
}

/** The DBML of the shown tables for dbdiagram/dbdocs (ErdExport.toDbml;
 * the notes/groups the #2093 document carries arrive as
 * `opts.groups`/`opts.notes`): `Enum` blocks for the catalog's enum
 * columns, tables with `pk`, `increment`, `not null`, `unique`, `default`,
 * comments as `note`s, `headercolor`, composite primary keys in an
 * `indexes` block, `Ref`s, `TableGroup` blocks and sticky `Note`s.
 * A foreign key on its own unique column is `-` (one-to-one), else `>`. */
export function toDbml(schema: ErdSchema, opts: DbmlOptions = {}): string {
  const names = new Set(schema.tables.map((t) => t.name));
  const headerColors =
    opts.headerColors ?? dbmlHeaderColors(schema, opts.headerColorsPicked);
  const b: string[] = ["// Exported from Querya"];

  // Enums by the name of their type; a type that is no plain word (MySQL's
  // enum('a','b')) is named after its column (#2488 Flutter parity). The
  // first column of a type wins — the labels are the same for all of them.
  const enums = new Map<string, string[]>();
  const enumOf = new Map<string, string>();
  for (const t of schema.tables) {
    for (const c of t.columns) {
      if (c.enumValues == null || c.enumValues.length === 0) continue;
      const type = c.dataType.trim();
      const name =
        DBML_PLAIN_TYPE.test(type) && !type.includes("(")
          ? type
          : `${t.name.replace(/\./g, "_")}_${c.name}`;
      if (!enums.has(name)) enums.set(name, c.enumValues);
      enumOf.set(`${t.name}\u0000${c.name}`, name);
    }
  }
  for (const [name, values] of enums) {
    b.push("", `Enum ${dbmlTable(name)} {`);
    for (const v of values) b.push(`  ${q(v)}`);
    b.push("}");
  }

  for (const t of schema.tables) {
    const settings: string[] = [];
    const hc = headerColors[t.name];
    if (hc != null) settings.push(`headercolor: ${hc}`);
    if (t.comment != null) settings.push(`note: ${dbmlString(t.comment)}`);
    b.push(
      `\nTable ${dbmlTable(t.name)}${settings.length === 0 ? "" : ` [${settings.join(", ")}]`} {`,
    );
    const pks = t.columns.filter((c) => c.isPrimaryKey);
    for (const c of t.columns) {
      const attrs: string[] = [];
      if (c.isPrimaryKey && pks.length === 1) attrs.push("pk");
      if (c.isIdentity) attrs.push("increment");
      // Spelled out for the columns of a composite key too, which carry
      // no `pk` of their own.
      if (!c.isNullable && !(c.isPrimaryKey && pks.length === 1)) attrs.push("not null");
      if (c.isUnique && !c.isPrimaryKey) attrs.push("unique");
      if (c.defaultValue != null && !c.isIdentity) {
        attrs.push(`default: ${dbmlDefault(c.defaultValue)}`);
      }
      if (c.comment != null) attrs.push(`note: ${dbmlString(c.comment)}`);
      const enumName = enumOf.get(`${t.name}\u0000${c.name}`);
      const type =
        enumName != null ? dbmlTable(enumName) : dbmlType(c.dataType);
      b.push(
        `  ${q(c.name)} ${type}${attrs.length === 0 ? "" : ` [${attrs.join(", ")}]`}`,
      );
    }
    if (pks.length > 1) {
      b.push(
        "",
        "  indexes {",
        `    (${pks.map((c) => q(c.name)).join(", ")}) [pk]`,
        "  }",
      );
    }
    b.push("}");
  }

  let anyRef = false;
  for (const r of schema.relations) {
    if (!names.has(r.fromTable) || !names.has(r.toTable)) continue;
    if (!anyRef) b.push("");
    anyRef = true;
    b.push(
      `Ref: ${dbmlTable(r.fromTable)}.${q(r.fromColumn)} ${r.oneToOne ? "-" : ">"} ${dbmlTable(r.toTable)}.${q(r.toColumn)}`,
    );
  }

  // The #2093 document's groups and notes, after the Refs.
  for (const g of opts.groups ?? []) {
    const members = g.tables.filter((t) => names.has(t));
    if (members.length === 0) continue;
    const settings: string[] = [];
    if (g.note != null) settings.push(`note: ${dbmlString(g.note)}`);
    b.push(
      "",
      `TableGroup ${q(g.name)}${settings.length === 0 ? "" : ` [${settings.join(", ")}]`} {`,
      ...members.map((t) => `  ${dbmlTable(t)}`),
      "}",
    );
  }
  for (const n of opts.notes ?? []) {
    b.push("", `Note ${q(`note_${n.id}`)} {`, `  ${dbmlString(n.text)}`, "}");
  }
  return `${b.join("\n")}\n`;
}

/* ── Colors ──────────────────────────────────────────────────────────── */

/** The SVG export palette — the tokens of the CURRENT theme, so the file
 * looks like the screen; the fallbacks are the light defaults of
 * ErdSvgColors. */
export type ErdSvgColors = {
  background: string;
  card: string;
  border: string;
  /** Card foreground: the table and column names. */
  text: string;
  /** Column types, the column count, the edges and the optional circle. */
  muted: string;
  primaryKey: string;
  foreignKey: string;
};

/** A theme token as `#rrggbb`-ish text, or the fallback when unset. */
export function readToken(name: string, fallback: string): string {
  if (typeof getComputedStyle === "undefined") return fallback;
  const styles = getComputedStyle(document.documentElement);
  return styles.getPropertyValue(name).trim() || fallback;
}

export function svgExportColors(): ErdSvgColors {
  return {
    background: readToken("--q-canvas", "#fafafa"),
    card: readToken("--q-card", "#ffffff"),
    border: readToken("--q-border", "#e4e4e7"),
    text: readToken("--q-card-foreground", "#0f172a"),
    muted: readToken("--q-muted-foreground", "#5d6b82"),
    primaryKey: chartPalette()[0] ?? "#2662d9",
    foreignKey: chartPalette()[1] ?? "#2eb88a",
  };
}

function parseColor(c: string): [number, number, number] | null {
  const s = c.trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m != null) {
    return m[1]!
      .split("")
      .map((h) => parseInt(h + h, 16)) as [number, number, number];
  }
  m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m != null) {
    const hex = m[1]!;
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
  if (m != null) {
    return [
      Math.round(Number(m[1])),
      Math.round(Number(m[2])),
      Math.round(Number(m[3])),
    ];
  }
  return null;
}

function toHex(rgb: [number, number, number]): string {
  return `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** `color-mix(in srgb, a t%, b)` — the header tint blend. Unparseable
 * inputs fall back to `b` (the card), like a missing token would. */
export function mixColor(a: string, b: string, t: number): string {
  const ca = parseColor(a);
  const cb = parseColor(b);
  if (ca == null || cb == null) return b;
  const k = Math.min(1, Math.max(0, t));
  return toHex([
    Math.round(ca[0] * k + cb[0] * (1 - k)),
    Math.round(ca[1] * k + cb[1] * (1 - k)),
    Math.round(ca[2] * k + cb[2] * (1 - k)),
  ]);
}

/** The header tint per table — the on-screen tint (ErdTableNode's
 * headStyle): the picked slot's (or the per-schema one's) palette color
 * @ 0.10 over the card, or the accent @ 0.10 for a table of the current
 * schema — the SVG `fill` and the DBML `headercolor` settings. */
export function headerFills(
  schema: ErdSchema,
  colors: ErdSvgColors,
  picked?: Record<string, string>,
): Record<string, string> {
  const palette = chartPalette();
  const accent = readToken("--q-primary", "#0e7490");
  const out: Record<string, string> = {};
  for (const t of schema.tables) {
    const slot = headerSlotFor(t.name, picked);
    const base = slot == null ? accent : (palette[slot] ?? accent);
    out[t.name] = mixColor(base, colors.card, 0.1);
  }
  return out;
}

/** The DBML `headercolor` per tinted table: the picked slot's (or the
 * per-schema one's) palette color itself (ErdExporter.dbml — tables of
 * the current schema with no picked color keep none). */
export function dbmlHeaderColors(
  schema: ErdSchema,
  picked?: Record<string, string>,
): Record<string, string> {
  const palette = chartPalette();
  const out: Record<string, string> = {};
  for (const t of schema.tables) {
    const slot = headerSlotFor(t.name, picked);
    if (slot != null && palette[slot] != null) out[t.name] = palette[slot]!;
  }
  return out;
}

/* ── SVG ──────────────────────────────────────────────────────────────── */

/** Margin around the content in the SVG (dagre's marginx/marginy). */
const SVG_MARGIN = 24;
/** Card corner radius, as on screen. */
const CARD_RADIUS = 8;
/** Width of one PK / FK pill and the gap after it (ErdExport._pillStep). */
const PILL_STEP = 21;
const NAME_CHAR_PX = 7.5;
const TYPE_CHAR_PX = 6.0;
/** Glyph width of a note's 11 px text (ErdExport._noteCharPx). */
const NOTE_CHAR_PX = 6.2;
/** Neutral note tint over the background (erd_view.dart _noteTint). */
const NOTE_TINT = 0.07;

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const n1 = (v: number): string => v.toFixed(1);

/** #2704 m5: display width in px — glyphUnits (layout.ts) counts CJK /
 * fullwidth / emoji as TWO (a Latin px estimate is ~2× on those scripts);
 * the surrogate-safe iteration never slices a lone surrogate in half. */
function textWidth(s: string, charPx: number): number {
  return glyphUnits(s) * charPx;
}

/** Shortens `s` with an ellipsis so it fits `avail` px at `charPx` per
 * glyph. m5: width is measured in code points (a lone surrogate is never
 * sliced in half — slice() by code unit used to emit one), and CJK /
 * fullwidth glyphs count as two (the 7.5 px estimate is a Latin width;
 * they render at ~15 px). */
function fit(s: string, avail: number, charPx: number): string {
  if (textWidth(s, charPx) <= avail) return s;
  // One glyph of slack for the ellipsis; budget in glyph units.
  const budget = avail / charPx - 1;
  let used = 0;
  let keep = 0;
  for (const ch of s) {
    const w = glyphWidth(ch);
    if (used + w > budget) break;
    used += w;
    keep += 1;
  }
  if (keep < 1) return "…";
  return `${[...s].slice(0, keep).join("")}…`;
}

export type SvgOptions = {
  /** Live card positions (the canvas nodes' top-left corners). */
  positions: Map<string, Pt>;
  colors?: ErdSvgColors;
  /** Pre-resolved header tints; defaults to the current-theme blend. */
  headerFills?: Record<string, string>;
  /** The header colors the user picked per table (palette slot names) —
   * threaded into the default headerFills blend (#2703). */
  headerColorsPicked?: Record<string, string>;
  /** The document's group frames (ErdSvgGroup parity, #1282). */
  groups?: ErdGroupDoc[];
  /** The document's sticky notes (ErdSvgNote parity, #1283). */
  notes?: ErdNoteDoc[];
};

/** The palette colour of a slot name; palette[0] for an unknown one
 * (ErdGroupFrame.vue's slotColor fallback). */
function slotColor(name: string): string {
  const palette = chartPalette();
  const idx = (HEADER_SLOTS as readonly string[]).indexOf(name);
  return (idx >= 0 ? palette[idx] : palette[0]) ?? "#2662d9";
}

/** The y of a column row's handle center — the row ErdTableNode's
 * in-/out-handle sits on (grid rows of COL_ROW_H under the header). */
function rowY(cardTop: number, columnIndex: number): number {
  return (
    cardTop + HEADER_H + COLS_PAD_TOP + columnIndex * COL_ROW_H + COL_ROW_H / 2
  );
}

function columnIndex(table: ErdTable, column: string): number {
  const i = table.columns.findIndex((c) => c.name === column);
  return i < 0 ? Math.floor(table.columns.length / 2) : i;
}

/** PK or FK marker: a small colored pill with its letters (the SVG-export
 * spelling of the card's key icons). */
function pill(x: number, rowTop: number, label: string, fill: string): string {
  return (
    `<rect x="${n1(x)}" y="${n1(rowTop + 3)}" width="18" height="12" rx="3" fill="${fill}"/>` +
    `<text x="${n1(x + 9)}" y="${n1(rowTop + 12)}" text-anchor="middle" font-size="8" font-weight="bold" fill="#ffffff">${label}</text>`
  );
}

/** Route endpoints of a relation: the out-handle of the referenced card
 * (its right edge) and the in-handle of the FK card (its left edge). */
function handlePoints(
  rel: ErdRelation,
  tables: Map<string, ErdTable>,
  positions: Map<string, Pt>,
): { src: Pt; tgt: Pt } | null {
  const srcTable = tables.get(rel.toTable);
  const tgtTable = tables.get(rel.fromTable);
  const srcPos = positions.get(rel.toTable);
  const tgtPos = positions.get(rel.fromTable);
  if (srcTable == null || tgtTable == null || srcPos == null || tgtPos == null) {
    return null;
  }
  return {
    src: {
      x: srcPos.x + widthOf(srcTable),
      y: rowY(srcPos.y, columnIndex(srcTable, rel.toColumn)),
    },
    tgt: {
      x: tgtPos.x,
      y: rowY(tgtPos.y, columnIndex(tgtTable, rel.fromColumn)),
    },
  };
}

/** A sticky note's SVG (ErdSvgNote parity, #1283): a tinted rectangle and
 * its text wrapped to the note's width — the neutral note over muted, a
 * tinted one over its palette slot (ErdExportData.notes). */
function noteSvg(note: ErdNoteDoc, i: number, colors: ErdSvgColors): string[] {
  const r = note;
  const avail = r.width - 16;
  const tinted = r.color != null;
  const stroke = tinted ? slotColor(r.color!) : colors.border;
  const fill = mixColor(
    tinted ? slotColor(r.color!) : colors.muted,
    colors.background,
    tinted ? 0.18 : NOTE_TINT,
  );
  const out: string[] = [
    `<clipPath id="note-${i}"><rect x="${n1(r.x)}" y="${n1(r.y)}" width="${n1(r.width)}" height="${n1(r.height)}"/></clipPath>`,
    `<rect class="erd-note" x="${n1(r.x)}" y="${n1(r.y)}" width="${n1(r.width)}" height="${n1(r.height)}" rx="6" fill="${fill}" stroke="${stroke}"/>`,
    `<g clip-path="url(#note-${i})" font-size="11">`,
  ];
  let y = r.y + 8 + 11;
  for (const line of parseErdNote(r.text)) {
    const prefix = line.bullet ? "•  " : "";
    const body = line.runs.map((run) => run.text).join("");
    if (textWidth(`${prefix}${body}`, NOTE_CHAR_PX) <= avail) {
      const runs = line.runs
        .map((run) =>
          run.bold
            ? `<tspan font-weight="bold">${esc(run.text)}</tspan>`
            : esc(run.text),
        )
        .join("");
      out.push(
        `<text class="erd-note-line" x="${n1(r.x + 8)}" y="${n1(y)}" xml:space="preserve">${esc(prefix)}${runs}</text>`,
      );
      y += 15;
      continue;
    }
    // Too long for one line: wrapped by words, without the bold.
    let current = prefix;
    const flush = () => {
      out.push(
        `<text class="erd-note-line" x="${n1(r.x + 8)}" y="${n1(y)}" xml:space="preserve">${esc(current)}</text>`,
      );
      y += 15;
    };
    for (const word of body.split(" ")) {
      const next =
        current.length === 0 || current === prefix
          ? `${current}${word}`
          : `${current} ${word}`;
      if (
        textWidth(next, NOTE_CHAR_PX) > avail &&
        current.trim().length > 0
      ) {
        flush();
        current = word;
      } else {
        current = next;
      }
    }
    if (current.length > 0) flush();
  }
  out.push("</g>");
  return out;
}

/** A standalone SVG of the diagram at the given positions: cards with a
 * tinted header, PK/FK pills, monospace types and the column count, every
 * relation as a routed edge with its markers and cardinality labels, the
 * group frames under the cards and the sticky notes above them
 * — the screen's drawing, as text (ErdExport.toSvg parity). */
export function toSvg(schema: ErdSchema, opts: SvgOptions): string {
  const colors = opts.colors ?? svgExportColors();
  const fills =
    opts.headerFills ?? headerFills(schema, colors, opts.headerColorsPicked);
  const tables = new Map(schema.tables.map((t) => [t.name, t]));

  // Content bounds → the canvas and viewBox.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const t of schema.tables) {
    const p = opts.positions.get(t.name);
    if (p == null) continue;
    const w = widthOf(t);
    const h = estimateTableHeight(t);
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + w);
    maxY = Math.max(maxY, p.y + h);
  }
  for (const n of opts.notes ?? []) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }
  if (minX === Infinity) {
    minX = minY = 0;
    maxX = maxY = 1;
  }
  const x0 = minX - SVG_MARGIN;
  const y0 = minY - SVG_MARGIN;
  const w = maxX - minX + 2 * SVG_MARGIN;
  const h = maxY - minY + 2 * SVG_MARGIN;

  const b: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n1(w)}" height="${n1(h)}" viewBox="${n1(x0)} ${n1(y0)} ${n1(w)} ${n1(h)}" font-family="sans-serif" font-size="12" fill="${colors.text}">`,
    `<rect x="${n1(x0)}" y="${n1(y0)}" width="${n1(w)}" height="${n1(h)}" fill="${colors.background}"/>`,
  ];

  // Group frames under the edges and cards, as on screen (#1282 parity).
  const groups = opts.groups ?? [];
  if (groups.length > 0) {
    const sizes = tableSizes(schema.tables);
    const posRec: Record<string, Pt> = Object.fromEntries(opts.positions);
    for (const g of groups) {
      const frame = frameOf(g.tables, posRec, sizes);
      if (frame == null) continue;
      const stroke = slotColor(g.color);
      b.push(
        `<rect class="erd-group" x="${n1(frame.x)}" y="${n1(frame.y)}" width="${n1(frame.width)}" height="${n1(frame.height)}" rx="12" fill="${mixColor(stroke, colors.background, 0.06)}" stroke="${stroke}" stroke-width="1.2"/>`,
        `<text class="erd-group-title" x="${n1(frame.x + 12)}" y="${n1(frame.y + 16)}" font-size="12" font-weight="bold" fill="${stroke}">${esc(fit(g.name, frame.width - 24, NAME_CHAR_PX))}</text>`,
      );
    }
  }

  // Edges first — cards paint over their ends, as on screen.
  for (const rel of schema.relations) {
    const pts = handlePoints(rel, tables, opts.positions);
    if (pts == null) continue;
    const mid = (pts.src.x + pts.tgt.x) / 2;
    const route: Pt[] = [
      pts.src,
      { x: mid, y: pts.src.y },
      { x: mid, y: pts.tgt.y },
      pts.tgt,
    ];
    const fkEnd = route[route.length - 1]!;
    const fkNext = route[route.length - 2]!;
    const refEnd = route[0]!;
    const refNext = route[1]!;
    const segs: [Pt, Pt][] = rel.oneToOne
      ? [oneBar(fkEnd, fkNext)]
      : crowFoot(fkEnd, fkNext);
    if (!rel.optional) segs.push(oneBar(fkEnd, fkNext, 17));
    segs.push(oneBar(refEnd, refNext));
    const circle = rel.optional ? optionalCircle(fkEnd, fkNext) : null;
    const fkLabel = endLabel(fkEnd, fkNext);
    const refLabel = endLabel(refEnd, refNext);
    const title = `${esc(rel.fromTable)}.${esc(rel.fromColumn)} → ${esc(rel.toTable)}.${esc(rel.toColumn)}`;
    b.push(
      `<g class="erd-edge" stroke="${colors.muted}" stroke-opacity="0.85" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"><title>${title}</title>`,
      `<path d="${roundedPathD(route)}"/>`,
      ...segs.map(
        (s) =>
          `<line x1="${n1(s[0].x)}" y1="${n1(s[0].y)}" x2="${n1(s[1].x)}" y2="${n1(s[1].y)}"/>`,
      ),
      circle != null
        ? `<circle cx="${n1(circle.c.x)}" cy="${n1(circle.c.y)}" r="${n1(circle.r)}" fill="${colors.background}" stroke="${colors.muted}" stroke-width="1.5"/>`
        : "",
      `<text x="${n1(fkLabel.x)}" y="${n1(fkLabel.y)}" text-anchor="middle" dominant-baseline="middle" stroke="none" fill="${colors.muted}" font-size="10">${rel.oneToOne ? "1" : "*"}</text>`,
      `<text x="${n1(refLabel.x)}" y="${n1(refLabel.y)}" text-anchor="middle" dominant-baseline="middle" stroke="none" fill="${colors.muted}" font-size="10">1</text>`,
      "</g>",
    );
  }

  // Cards.
  for (const t of schema.tables) {
    const p = opts.positions.get(t.name);
    if (p == null) continue;
    const cw = widthOf(t);
    const ch = estimateTableHeight(t);
    const clip = `card-${id(t.name)}`;
    const inner = cw - 20;
    const typeAvail = inner * 0.4;
    // One slot width for every row, so the names of a card line up.
    let pills = 0;
    for (const c of t.columns) {
      const npn = (c.isPrimaryKey ? 1 : 0) + (c.isForeignKey ? 1 : 0);
      if (npn > pills) pills = npn;
    }
    const slot = pills * PILL_STEP;
    const count = `${t.columns.length}`;
    const countWidth = textWidth(count, TYPE_CHAR_PX) + 8;
    b.push(
      `<clipPath id="${clip}"><rect x="${n1(p.x)}" y="${n1(p.y)}" width="${n1(cw)}" height="${n1(ch)}" rx="${CARD_RADIUS}"/></clipPath>`,
      `<rect x="${n1(p.x)}" y="${n1(p.y)}" width="${n1(cw)}" height="${n1(ch)}" rx="${CARD_RADIUS}" fill="${colors.card}" stroke="${colors.border}"/>`,
      `<g clip-path="url(#${clip})">`,
      `<rect x="${n1(p.x)}" y="${n1(p.y)}" width="${n1(cw)}" height="${HEADER_H}" fill="${fills[t.name] ?? colors.card}"/>`,
      `<text x="${n1(p.x + 10)}" y="${n1(p.y + 21)}" font-weight="bold">${esc(fit(t.name, inner - countWidth, NAME_CHAR_PX))}</text>`,
      `<text x="${n1(p.x + cw - 10)}" y="${n1(p.y + 21)}" text-anchor="end" font-size="10" fill="${colors.muted}">${count}</text>`,
    );
    for (let i = 0; i < t.columns.length; i++) {
      const c = t.columns[i]!;
      const rowTop = p.y + HEADER_H + COLS_PAD_TOP + i * COL_ROW_H;
      const baseline = rowTop + 15;
      let x = p.x + 10;
      if (c.isPrimaryKey) {
        b.push(pill(x, rowTop, "PK", colors.primaryKey));
        x += PILL_STEP;
      }
      if (c.isForeignKey) {
        b.push(pill(x, rowTop, "FK", colors.foreignKey));
      }
      const nameX = p.x + 10 + slot;
      // Type, then the UQ / AI / DF markers as on screen (#1277).
      const type = [
        `${c.dataType}${c.isNullable ? "?" : ""}`,
        ...columnBadges(c),
      ].join(" ");
      const typeWidth = Math.min(textWidth(type, TYPE_CHAR_PX), typeAvail);
      const nameAvail = inner - slot - typeWidth - 6;
      b.push(
        `<text x="${n1(nameX)}" y="${n1(baseline)}"${c.isPrimaryKey ? ' font-weight="bold"' : ""}>${esc(fit(c.name, nameAvail, NAME_CHAR_PX))}</text>`,
        `<text x="${n1(p.x + cw - 10)}" y="${n1(baseline)}" text-anchor="end" font-size="10" font-family="monospace" fill="${colors.muted}">${esc(fit(type, typeAvail, TYPE_CHAR_PX))}</text>`,
      );
    }
    b.push("</g>");
  }

  // Sticky notes above the cards, text wrapped to the note's width.
  (opts.notes ?? []).forEach((note, i) => b.push(...noteSvg(note, i, colors)));

  b.push("</svg>");
  return b.join("\n");
}

/* ── PDF ──────────────────────────────────────────────────────────────── */

/** Paper of a PDF export, in points (1/72 in) — image_pdf.dart PdfPaper. */
export type PdfPaper = { width: number; height: number };
export const PDF_A4: PdfPaper = { width: 595.28, height: 841.89 };
export const PDF_A3: PdfPaper = { width: 841.89, height: 1190.55 };
/** The page margin of PdfPagePlan (points). */
export const PDF_MARGIN = 28;

/** Where a picture of `contentW×contentH` goes on a `paper` page: the page
 * (landscape when the picture is wider than tall), the picture fitted
 * inside the margin and centred (PdfPagePlan.fit). */
export type PdfPagePlan = {
  pageWidth: number;
  pageHeight: number;
  x: number;
  y: number;
  drawWidth: number;
  drawHeight: number;
};

export function pdfPagePlanFit(
  contentW: number,
  contentH: number,
  paper: PdfPaper,
): PdfPagePlan {
  const landscape = contentW > contentH;
  const pw = landscape ? paper.height : paper.width;
  const ph = landscape ? paper.width : paper.height;
  const cw = Math.max(1, contentW);
  const ch = Math.max(1, contentH);
  const s = Math.min((pw - 2 * PDF_MARGIN) / cw, (ph - 2 * PDF_MARGIN) / ch);
  const dw = cw * s;
  const dh = ch * s;
  return {
    pageWidth: pw,
    pageHeight: ph,
    x: (pw - dw) / 2,
    y: (ph - dh) / 2,
    drawWidth: dw,
    drawHeight: dh,
  };
}

/** A one-page PDF that shows an RGB JPEG (`width×height`) at the plan —
 * buildImagePdf's hand-written twin with DCTDecode, so the canvas bytes
 * embed as they are (no re-compression). */
export function buildJpegPdf(
  jpeg: Uint8Array,
  width: number,
  height: number,
  plan: PdfPagePlan,
): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const ascii = (s: string) => {
    const bytes = enc.encode(s);
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (dict: string, stream?: Uint8Array) => {
    offsets.push(length);
    ascii(`${offsets.length} 0 obj\n`);
    if (stream == null) {
      ascii(`${dict}\nendobj\n`);
    } else {
      ascii(`${dict.replace(">>", `/Length ${stream.length} >>`)}\nstream\n`);
      parts.push(stream);
      length += stream.length;
      ascii("\nendstream\nendobj\n");
    }
  };
  const n2 = (v: number) => v.toFixed(2);

  ascii("%PDF-1.4\n");
  object("<< /Type /Catalog /Pages 2 0 R >>");
  object("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  object(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n2(plan.pageWidth)} ${n2(plan.pageHeight)}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`,
  );
  object(
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>`,
    jpeg,
  );
  // PDF's origin is the bottom-left corner of the page.
  const bottom = plan.pageHeight - plan.y - plan.drawHeight;
  object(
    "<< >>",
    enc.encode(
      `q ${n2(plan.drawWidth)} 0 0 ${n2(plan.drawHeight)} ${n2(plan.x)} ${n2(bottom)} cm /Im0 Do Q`,
    ),
  );

  const xref = length;
  ascii("xref\n0 6\n0000000000 65535 f \n");
  for (const o of offsets) {
    ascii(`${String(o).padStart(10, "0")} 00000 n \n`);
  }
  ascii(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The bytes of a `data:image/jpeg;base64,…` URL. */
export function jpegBytesFromDataUrl(url: string): Uint8Array {
  const comma = url.indexOf(",");
  const bin = atob(url.slice(comma + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}