import { describe, expect, it } from "vitest";
import { formatResult } from "./exportFormat";

const columns = ["name", "note"];

describe("formatResult (#2099 export parity)", () => {
  it("escapes CSV fields and pads short rows", () => {
    const csv = formatResult(
      columns,
      [
        ['a,b', 'say "hi"'],
        ["plain"],
        [null, 42],
      ],
      "csv",
    );
    expect(csv).toBe(
      ["name,note", '"a,b","say ""hi"""', "plain,", "NULL,42"].join("\n"),
    );
  });

  it("maps NULL cells to JSON null", () => {
    const json = formatResult(columns, [["a", null], ["b", "x"]], "json");
    expect(JSON.parse(json)).toEqual([
      { name: "a", note: null },
      { name: "b", note: "x" },
    ]);
  });

  it("renders a padded markdown table and escapes pipes", () => {
    const md = formatResult(columns, [["a|b", null]], "markdown");
    expect(md).toBe(
      [
        "| name | note |",
        "| --- | --- |",
        "| a\\|b | `NULL` |",
        "",
      ].join("\n"),
    );
  });

  it("returns an empty markdown table for no columns", () => {
    expect(formatResult([], [["x"]], "markdown")).toBe("");
  });

  it("tab-separates TSV and quotes only on quote/CR-LF/tab (#2082)", () => {
    const tsv = formatResult(
      columns,
      [["a\tb", 'say "hi"'], ["plain", null]],
      "tsv",
    );
    expect(tsv).toBe(
      ["name\tnote", '"a\tb"\t"say ""hi"""', "plain\tNULL"].join("\n"),
    );
  });

  it("renders the SQL INSERT dump with quote escaping and NULLs (#2082)", () => {
    const dump = formatResult(
      ["name", "my col"],
      [["O'Brien", null]],
      "sqlDump",
      "users",
    );
    expect(dump).toBe(
      'INSERT INTO users (name, "my col") VALUES (\'O\'\'Brien\', NULL);\n',
    );
  });

  it("falls back to export_table and empty dump for no rows (#2082)", () => {
    expect(formatResult(["a"], [], "sqlDump")).toBe("");
    expect(formatResult(["a"], [["x"]], "sqlDump")).toContain(
      "INSERT INTO export_table (a) VALUES ('x');",
    );
  });
});