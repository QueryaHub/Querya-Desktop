import { describe, expect, it } from "vitest";
import {
  crowFoot,
  endLabel,
  oneBar,
  optionalCircle,
  roundedPathD,
} from "./erdGeometry";

describe("erdGeometry (#2070)", () => {
  it("puts the crow's-foot tip 12px out and spreads prongs ±6", () => {
    const segs = crowFoot({ x: 0, y: 0 }, { x: 10, y: 0 });
    expect(segs).toHaveLength(3);
    const tips = segs.map(([a]) => a);
    for (const tip of tips) expect(tip).toEqual({ x: 12, y: 0 });
    expect(segs[0]![1]).toEqual({ x: 0, y: 6 });
    expect(segs[1]![1]).toEqual({ x: 0, y: -6 });
  });

  it("puts the one-bar 8px out across the line", () => {
    const [a, b] = oneBar({ x: 0, y: 0 }, { x: 10, y: 0 });
    expect(a).toEqual({ x: 8, y: 6 });
    expect(b).toEqual({ x: 8, y: -6 });
  });

  it("puts the optional circle 17px out with r4", () => {
    const { c, r } = optionalCircle({ x: 0, y: 0 }, { x: 10, y: 0 });
    expect(c).toEqual({ x: 17, y: 0 });
    expect(r).toBe(4);
  });

  it("offsets end labels 14px along and 9px to the side", () => {
    expect(endLabel({ x: 0, y: 0 }, { x: 10, y: 0 })).toEqual({ x: 14, y: 9 });
  });

  it("rounds interior corners with quadratic segments", () => {
    const d = roundedPathD([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 10 },
    ]);
    // Legs are 10px, so the radius shrinks to half the leg (r = 5).
    expect(d.startsWith("M 0 0")).toBe(true);
    expect(d).toContain("Q 10 0 10 5");
    expect(d).toContain("Q 10 10 15 10");
    expect(d.endsWith("L 20 10")).toBe(true);
  });
});