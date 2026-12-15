//! #2086: the cell inspector's formatting helpers — kind detection per cell
//! type, JSON pretty/minify, XML indentation, binary hex byte preview.
import { describe, expect, it } from "vitest";
import {
  byteLength,
  detectCellKind,
  formatXml,
  hexBytePreview,
  minifyJson,
  prettyJson,
} from "./cellInspector";

describe("detectCellKind (#2086)", () => {
  it("classifies JSON objects and arrays", () => {
    expect(detectCellKind('{"a":1}')).toBe("json");
    expect(detectCellKind('[1,2,3]')).toBe("json");
    expect(detectCellKind('  {"a": [1]}  ')).toBe("json");
  });

  it("classifies XML", () => {
    expect(detectCellKind("<a><b/></a>")).toBe("xml");
    expect(detectCellKind('<?xml version="1.0"?><a/>')).toBe("xml");
  });

  it("classifies binary hex (bytea text forms)", () => {
    expect(detectCellKind("\\x89504e47")).toBe("binary");
    expect(detectCellKind("0xDEADBEEF")).toBe("binary");
    expect(detectCellKind("de ad be ef")).toBe("binary");
  });

  it("falls back to text", () => {
    expect(detectCellKind("hello")).toBe("text");
    // Braced but not valid JSON.
    expect(detectCellKind("{a: 1}")).toBe("text");
    // Odd-length hex is not a byte string.
    expect(detectCellKind("abc")).toBe("text");
    // All-digit hex without a prefix stays text (a plain number cell).
    expect(detectCellKind("12345678")).toBe("text");
    // Short word-shaped hex without a prefix stays text.
    expect(detectCellKind("cafe")).toBe("text");
    expect(detectCellKind("deadbeef")).toBe("binary");
  });
});

describe("prettyJson / minifyJson (#2086)", () => {
  it("pretty-prints with two-space indent", () => {
    expect(prettyJson('{"a":1,"b":[2,3]}')).toBe(
      JSON.stringify({ a: 1, b: [2, 3] }, null, 2),
    );
  });

  it("minifies back to a single line", () => {
    expect(minifyJson('{\n  "a": 1,\n  "b": 2\n}')).toBe('{"a":1,"b":2}');
  });

  it("passes unparseable text through unchanged", () => {
    expect(prettyJson("{a: 1}")).toBe("{a: 1}");
    expect(minifyJson("{a: 1}")).toBe("{a: 1}");
  });
});

describe("formatXml (#2086)", () => {
  it("indents nested elements, keeps attributes and text", () => {
    expect(formatXml('<r x="1"><a>text</a><b/></r>')).toBe(
      ['<r x="1">', '  <a>text</a>', '  <b/>', "</r>"].join("\n"),
    );
  });

  it("keeps declarations and comments at depth zero", () => {
    const out = formatXml(
      '<?xml version="1.0"?><!-- c --><a><b/></a>',
    );
    expect(out.split("\n")[0]).toBe('<?xml version="1.0"?>');
    expect(out.split("\n")[1]).toBe("<!-- c -->");
    expect(out.split("\n")[2]).toBe("<a>");
    expect(out.split("\n")[3]).toBe("  <b/>");
    expect(out.split("\n")[4]).toBe("</a>");
  });

  it("leaves already-flat single elements as they are", () => {
    expect(formatXml("<a/>")).toBe("<a/>");
  });

  it("keeps depth correct when a comment precedes the closing tag", () => {
    expect(formatXml('<r><a><!-- c -->t</a><b/></r>')).toBe(
      ['<r>', '  <a>', '    <!-- c -->', '    t', '  </a>', '  <b/>', "</r>"]
        .join("\n"),
    );
  });
});

describe("hexBytePreview (#2086)", () => {
  it("groups byte pairs, uppercases, keeps the \\x prefix", () => {
    expect(hexBytePreview("\\x89504e47")).toBe("\\x 89 50 4E 47");
  });

  it("groups bare and 0x-prefixed hex", () => {
    expect(hexBytePreview("deadbeef")).toBe("DE AD BE EF");
    expect(hexBytePreview("0xdeadbeef")).toBe("0x DE AD BE EF");
  });

  it("collapses existing whitespace separators", () => {
    expect(hexBytePreview("de ad be ef")).toBe("DE AD BE EF");
  });
});

describe("byteLength (#2086)", () => {
  it("counts UTF-8 bytes, not code units", () => {
    expect(byteLength("abc")).toBe(3);
    expect(byteLength("ä€")).toBe(5); // 2 + 3 bytes
  });
});