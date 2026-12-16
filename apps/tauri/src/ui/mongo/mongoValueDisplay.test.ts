//! #2090: typed rendering of a find result — the Tauri twin of Flutter
//! `mongo_value_display.dart` (#1826). The fixture is the seeded
//! `types_showcase` document as relaxed Extended JSON crosses the wire.
import { describe, expect, it } from "vitest";
import {
  mongoCellText,
  mongoColumnTypeName,
  mongoColumns,
  mongoIsBranch,
  mongoValueText,
  mongoValueTypeChip,
} from "./mongoValueDisplay";

const OBJECT_ID = { $oid: "507f1f77bcf86cd799439011" };

describe("mongoValueText (#2090)", () => {
  it("renders an ObjectId as its hex, not as a tagged object", () => {
    expect(mongoValueText(OBJECT_ID)).toBe("507f1f77bcf86cd799439011");
  });

  it("renders Binary as its hex payload", () => {
    expect(
      mongoValueText({ $binary: { base64: "3q2+7w==", subType: "00" } }),
    ).toBe("Binary(0xdeadbeef)");
  });

  it("renders a regex the way the mongo shell writes it", () => {
    expect(
      mongoValueText({
        $regularExpression: { pattern: "^querya", options: "i" },
      }),
    ).toBe("/^querya/i");
    expect(
      mongoValueText({ $regularExpression: { pattern: "x", options: "" } }),
    ).toBe("/x/");
  });

  it("keeps a Decimal's exact digits instead of a JS float", () => {
    expect(mongoValueText({ $numberDecimal: "12345678901234.5678" })).toBe(
      "12345678901234.5678",
    );
  });

  it("renders a Date as its RFC-3339 string, and a legacy millis date too", () => {
    expect(mongoValueText({ $date: "2026-08-26T10:30:00Z" })).toBe(
      "2026-08-26T10:30:00Z",
    );
    expect(mongoValueText({ $date: { $numberLong: "0" } })).toBe(
      "1970-01-01T00:00:00.000Z",
    );
  });

  it("renders the remaining BSON scalars", () => {
    expect(mongoValueText({ $timestamp: { t: 7, i: 1 } })).toBe(
      "Timestamp(7, 1)",
    );
    expect(mongoValueText(null)).toBe("null");
    expect(mongoValueText("plain")).toBe("plain");
    expect(mongoValueText(42)).toBe("42");
  });
});

describe("mongoValueTypeChip (#2090)", () => {
  it("names every BSON type the explorer renders", () => {
    expect(mongoValueTypeChip(OBJECT_ID)).toBe("oid");
    expect(mongoValueTypeChip({ $binary: { base64: "", subType: "00" } })).toBe(
      "bin",
    );
    expect(
      mongoValueTypeChip({ $regularExpression: { pattern: "", options: "" } }),
    ).toBe("regex");
    expect(mongoValueTypeChip({ $numberDecimal: "1.5" })).toBe("dec");
    expect(mongoValueTypeChip({ $date: "2026-08-26T10:30:00Z" })).toBe("date");
    expect(mongoValueTypeChip(null)).toBe("null");
    expect(mongoValueTypeChip("s")).toBe("str");
    expect(mongoValueTypeChip(true)).toBe("bool");
    expect(mongoValueTypeChip(1)).toBe("int");
    expect(mongoValueTypeChip(1.5)).toBe("dbl");
    expect(mongoValueTypeChip([1])).toBe("arr");
    expect(mongoValueTypeChip({ a: 1 })).toBe("doc");
  });
});

describe("mongoCellText (#2090)", () => {
  const documents = [
    {
      _id: OBJECT_ID,
      col_string: "MongoDB BSON String",
      col_int32: 2147483647,
      col_double: 3.14159,
      col_decimal: { $numberDecimal: "12345678901234.5678" },
      col_boolean: true,
      col_date: { $date: "2026-08-26T10:30:00Z" },
      col_array: [1, 2, 3],
      col_object: { nested_key: "nested_value", level_2: { deep: true } },
      col_binary: { $binary: { base64: "3q2+7w==", subType: "00" } },
      col_regex: { $regularExpression: { pattern: "^querya", options: "i" } },
      col_null: null,
    },
  ];

  it("puts _id first and sorts the rest, like the Flutter grid", () => {
    expect(mongoColumns(documents)).toEqual([
      "_id",
      "col_array",
      "col_binary",
      "col_boolean",
      "col_date",
      "col_decimal",
      "col_double",
      "col_int32",
      "col_null",
      "col_object",
      "col_regex",
      "col_string",
    ]);
  });

  it("formats one cell per BSON type", () => {
    const doc = documents[0];
    expect(mongoCellText(doc._id)).toBe("507f1f77bcf86cd799439011");
    expect(mongoCellText(doc.col_string)).toBe("MongoDB BSON String");
    expect(mongoCellText(doc.col_int32)).toBe("2147483647");
    expect(mongoCellText(doc.col_double)).toBe("3.14159");
    expect(mongoCellText(doc.col_decimal)).toBe("12345678901234.5678");
    expect(mongoCellText(doc.col_boolean)).toBe("true");
    expect(mongoCellText(doc.col_date)).toBe("2026-08-26T10:30:00Z");
    expect(mongoCellText(doc.col_binary)).toBe("Binary(0xdeadbeef)");
    expect(mongoCellText(doc.col_regex)).toBe("/^querya/i");
    expect(mongoCellText(doc.col_null)).toBe("NULL");
  });

  it("collapses a nested document or array to its shape", () => {
    const doc = documents[0];
    expect(mongoCellText(doc.col_object)).toBe("{ 2 fields }");
    expect(mongoCellText(doc.col_array)).toBe("[ 3 items ]");
    expect(mongoCellText([{ only: 1 }])).toBe("[ 1 item ]");
  });

  it("marks an absent field empty and a null one NULL", () => {
    expect(mongoCellText(undefined, false)).toBe("");
    expect(mongoCellText(undefined, true)).toBe("NULL");
  });
});

describe("mongoColumnTypeName (#2090)", () => {
  it("names the column after the first document that holds the key", () => {
    expect(mongoColumnTypeName([OBJECT_ID])).toBe("ObjectId");
    expect(mongoColumnTypeName([{ $date: "2026-08-26T10:30:00Z" }])).toBe(
      "Date",
    );
    expect(mongoColumnTypeName([{ $binary: { base64: "", subType: "00" } }])).toBe(
      "Binary",
    );
    expect(
      mongoColumnTypeName([
        { $regularExpression: { pattern: "a", options: "" } },
      ]),
    ).toBe("Regex");
    expect(mongoColumnTypeName([{ $numberDecimal: "1" }])).toBe("Decimal128");
    expect(mongoColumnTypeName(["s"])).toBe("String");
    expect(mongoColumnTypeName([1])).toBe("Int32");
    expect(mongoColumnTypeName([1.5])).toBe("Double");
    expect(mongoColumnTypeName([true])).toBe("Boolean");
    expect(mongoColumnTypeName([[1]])).toBe("Array");
    expect(mongoColumnTypeName([{ a: 1 }])).toBe("Object");
    // A null-holding column skips to the first real value.
    expect(mongoColumnTypeName([null, undefined, 7])).toBe("Int32");
    expect(mongoColumnTypeName([null])).toBe("");
  });
});

describe("mongoIsBranch (#2090)", () => {
  it("opens a branch on documents and arrays only", () => {
    expect(mongoIsBranch({ a: 1 })).toBe(true);
    expect(mongoIsBranch([1])).toBe(true);
    expect(mongoIsBranch(OBJECT_ID)).toBe(false);
    expect(mongoIsBranch("s")).toBe(false);
    expect(mongoIsBranch(null)).toBe(false);
    // A document that merely starts a key with `$` is still a document.
    expect(mongoIsBranch({ $oid: "x", other: 1 })).toBe(true);
  });
});