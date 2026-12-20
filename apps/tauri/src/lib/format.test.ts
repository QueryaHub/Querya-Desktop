//! #2805 — formatPagesValue: the «N pages · X page size» port of
//! sqlite_overview_tab.dart's formatPagesValue (#2769/#2782).
import { describe, expect, it } from "vitest";
import { formatPagesValue } from "./format";

describe("formatPagesValue (#2805)", () => {
  it("keeps a unit on each value — never a broken fraction", () => {
    expect(formatPagesValue(0, 0)).toBe("0 pages · 0 B page size");
    expect(formatPagesValue(3, 4096)).toBe("3 pages · 4.0 KB page size");
  });

  it("pluralizes the page count like the flutter copy", () => {
    expect(formatPagesValue(1, 512)).toBe("1 page · 512 B page size");
    expect(formatPagesValue(2, 512)).toBe("2 pages · 512 B page size");
  });
});