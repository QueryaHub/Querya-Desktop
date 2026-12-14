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
});