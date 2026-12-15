// #2599: boolean columns (is_*/has_*/can_* heuristic) render read-only
// checkboxes; every other column keeps its raw text cell.
import { GridCellKind, type BooleanCell } from "@glideapps/glide-data-grid";
import { describe, expect, it } from "vitest";

import {
  BOOLEAN_MAX_SIZE,
  booleanCellFor,
  isBooleanColumn,
  pasteBooleanValue,
} from "./booleanCells";

describe("isBooleanColumn", () => {
  it("matches the is_/has_/can_ prefixes, case-insensitively", () => {
    for (const name of ["is_active", "has_docs", "can_edit", "IS_ACTIVE"]) {
      expect(isBooleanColumn(name)).toBe(true);
    }
  });

  it("does not capture other integers (counters, flags with other names)", () => {
    for (const name of [
      "active",
      "users_count",
      "visible",
      "quantity",
      "disabled_flag",
      "is",
      "issues",
    ]) {
      expect(isBooleanColumn(name)).toBe(false);
    }
  });
});

describe("booleanCellFor", () => {
  const checkbox = (checked: boolean): BooleanCell => ({
    kind: GridCellKind.Boolean,
    data: checked,
    readonly: true,
    allowOverlay: false,
    maxSize: BOOLEAN_MAX_SIZE,
  });

  it("renders 0/1 INTEGER cells as read-only checkboxes", () => {
    expect(booleanCellFor("is_active", 1)).toEqual(checkbox(true));
    expect(booleanCellFor("is_active", 0)).toEqual(checkbox(false));
    // sqlite may surface them as strings
    expect(booleanCellFor("is_active", "1")).toEqual(checkbox(true));
    expect(booleanCellFor("is_active", "0")).toEqual(checkbox(false));
  });

  it("renders native booleans as checked/unchecked checkboxes", () => {
    // mysql BOOLEAN / postgres bool arrive as JSON booleans (#2455 mapping)
    expect(booleanCellFor("has_docs", true)).toEqual(checkbox(true));
    expect(booleanCellFor("can_edit", false)).toEqual(checkbox(false));
  });

  it("renders true/false string raws too (shared paste vocabulary)", () => {
    expect(booleanCellFor("is_active", "true")).toEqual(checkbox(true));
    expect(booleanCellFor("is_active", "False")).toEqual(checkbox(false));
    expect(booleanCellFor("is_active", " 1 ")).toEqual(checkbox(true));
  });

  it("is editable when the grid is editable (staging parity)", () => {
    expect(
      booleanCellFor("is_active", 1, true),
    ).toEqual({
      kind: GridCellKind.Boolean,
      data: true,
      readonly: false,
      allowOverlay: false,
      maxSize: BOOLEAN_MAX_SIZE,
    });
  });

  it("renders an unset empty value as a clickable BooleanEmpty (editable only)", () => {
    // editable → BooleanEmpty checkbox; readonly would draw nothing, so it
    // stays a text cell instead.
    expect(
      booleanCellFor("is_active", "", true),
    ).toEqual({
      kind: GridCellKind.Boolean,
      data: null,
      readonly: false,
      allowOverlay: false,
      maxSize: BOOLEAN_MAX_SIZE,
    });
    expect(booleanCellFor("is_active", "", false)).toBeNull();
  });

  it("returns null so non-boolean columns keep the raw text cell", () => {
    expect(booleanCellFor("users_count", 1)).toBeNull();
    expect(booleanCellFor("quantity", 0)).toBeNull();
  });

  it("falls back to text for NULL and unexpected values", () => {
    expect(booleanCellFor("is_active", null)).toBeNull();
    expect(booleanCellFor("is_active", undefined)).toBeNull();
    expect(booleanCellFor("is_active", 2)).toBeNull();
    expect(booleanCellFor("is_active", "yes")).toBeNull();
  });
});

describe("pasteBooleanValue", () => {
  it("accepts both vocabularies (raw 0/1 and true/false)", () => {
    expect(pasteBooleanValue("1")).toBe(true);
    expect(pasteBooleanValue("0")).toBe(false);
    expect(pasteBooleanValue("true")).toBe(true);
    expect(pasteBooleanValue("FALSE")).toBe(false);
    expect(pasteBooleanValue(" true ")).toBe(true);
  });

  it("maps empty to BooleanEmpty (null) and junk to undefined", () => {
    expect(pasteBooleanValue("")).toBeNull();
    expect(pasteBooleanValue("   ")).toBeNull();
    expect(pasteBooleanValue("yes")).toBeUndefined();
  });
});