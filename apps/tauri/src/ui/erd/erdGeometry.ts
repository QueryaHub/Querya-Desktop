/**
 * Edge geometry ported from erd_geometry.dart (#2070): the shared math the
 * Flutter relation painter and the SVG export read — rounded corners, crow's
 * feet, bars and the cardinality-label offsets. Pure so the painter-side
 * tests pin it.
 */

export type Pt = { x: number; y: number };

/** Corner rounding in logical px (ErdGeometry.cornerRadius). */
export const CORNER_RADIUS = 8;

export function dir(a: Pt, b: Pt): Pt {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const len = Math.hypot(vx, vy);
  return len === 0 ? { x: 1, y: 0 } : { x: vx / len, y: vy / len };
}

function add(p: Pt, v: Pt, k = 1): Pt {
  return { x: p.x + v.x * k, y: p.y + v.y * k };
}

function perp(d: Pt): Pt {
  return { x: -d.y, y: d.x };
}

/** Interior corners as (before, corner, after); r shrinks to half the legs. */
export function corners(
  pts: Pt[],
  radius = CORNER_RADIUS,
): { before: Pt; corner: Pt; after: Pt }[] {
  const out: { before: Pt; corner: Pt; after: Pt }[] = [];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const c = pts[i + 1]!;
    const legIn = Math.hypot(b.x - a.x, b.y - a.y);
    const legOut = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(radius, legIn / 2, legOut / 2);
    const inDir = dir(a, b);
    const outDir = dir(b, c);
    out.push({
      before: { x: b.x - inDir.x * r, y: b.y - inDir.y * r },
      corner: b,
      after: { x: b.x + outDir.x * r, y: b.y + outDir.y * r },
    });
  }
  return out;
}

/** roundedPath in the painter: quadratic corners, round joins (erd_geometry
 * roundedPath + QuadraticBezier on the corner points). */
export function roundedPathD(pts: Pt[], radius = CORNER_RADIUS): string {
  if (pts.length < 2) return "";
  let d = `M ${pts[0]!.x} ${pts[0]!.y}`;
  for (const { before, corner, after } of corners(pts, radius)) {
    d += ` L ${before.x} ${before.y} Q ${corner.x} ${corner.y} ${after.x} ${after.y}`;
  }
  const last = pts[pts.length - 1]!;
  return `${d} L ${last.x} ${last.y}`;
}

/** "Many" end at the FK card: three prongs meeting 12 px out from [edge]. */
export function crowFoot(edge: Pt, next: Pt): [Pt, Pt][] {
  const d = dir(edge, next);
  const n = perp(d);
  const tip = add(edge, d, 12);
  return [
    [tip, add(edge, n, 6)],
    [tip, add(edge, n, -6)],
    [tip, edge],
  ];
}

/** A bar across the line [distance] px out from [edge]: the "one" end. */
export function oneBar(edge: Pt, prev: Pt, distance = 8): [Pt, Pt] {
  const d = dir(edge, prev);
  const n = perp(d);
  const at = add(edge, d, distance);
  return [add(at, n, 6), add(at, n, -6)];
}

/** Circle marking the optional side ("zero") beyond the crow's-foot prongs. */
export function optionalCircle(edge: Pt, next: Pt): { c: Pt; r: number } {
  const d = dir(edge, next);
  return { c: add(edge, d, 17), r: 4 };
}

/** Where a cardinality label goes: 14 px along the edge, 9 px to its side. */
export function endLabel(edge: Pt, next: Pt): Pt {
  const d = dir(edge, next);
  const n = perp(d);
  return {
    x: edge.x + d.x * 14 + n.x * 9,
    y: edge.y + d.y * 14 + n.y * 9,
  };
}