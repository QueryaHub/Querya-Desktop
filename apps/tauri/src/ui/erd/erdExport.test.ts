//! #2094: the export writers — the Mermaid/DBML ports against the Flutter
//! fixtures' shape, the SVG writer's structure, the color blend and the
//! hand-written PDF (plan fit + byte layout).
import { describe, expect, it } from "vitest";
import type { ErdSchema } from "../../api/connection";
import { chartPalette } from "../../charts/toEchartsOption";
import { HEADER_SLOTS, erdSchemaSlot } from "./erdModel";
import type { ErdGroupDoc, ErdNoteDoc } from "./erdModel";
import {
  PDF_A4,
  PDF_A3,
  buildJpegPdf,
  dbmlHeaderColors,
  headerFills,
  jpegBytesFromDataUrl,
  mixColor,
  pdfPagePlanFit,
  toDbml,
  toMermaid,
  toSvg,
  type ErdSvgColors,
} from "./erdExport";

const fixture: ErdSchema = {
  tables: [
    {
      name: "users",
      columns: [
        {
          name: "id",
          dataType: "INTEGER",
          isPrimaryKey: true,
          isForeignKey: false,
          isNullable: false,
        },
      ],
    },
    {
      name: "orders",
      columns: [
        {
          name: "id",
          dataType: "INTEGER",
          isPrimaryKey: true,
          isForeignKey: false,
          isNullable: false,
        },
        {
          name: "user_id",
          dataType: "INTEGER",
          isPrimaryKey: false,
          isForeignKey: true,
          isNullable: false,
        },
      ],
    },
  ],
  relations: [
    {
      fromTable: "orders",
      fromColumn: "user_id",
      toTable: "users",
      toColumn: "id",
    },
  ],
};

const POSITIONS = new Map([
  ["users", { x: 0, y: 0 }],
  ["orders", { x: 600, y: 300 }],
]);

describe("toMermaid", () => {
  it("writes the erDiagram with PK/FK keys and the cardinality relation", () => {
    const out = toMermaid(fixture);
    expect(out.startsWith("erDiagram\n")).toBe(true);
    expect(out).toContain("  users {\n    INTEGER id PK\n  }");
    expect(out).toContain("  orders {\n    INTEGER id PK\n    INTEGER user_id FK\n  }");
    // A nullable FK column is zero-or-many; the label is the FK column.
    const nullable: ErdSchema = {
      ...fixture,
      relations: [
        { ...fixture.relations[0]!, optional: true },
      ],
    };
    expect(toMermaid(nullable)).toContain('  users ||--o{ orders : "user_id"');
  });

  it("uses one-or-many when the FK column is not nullable", () => {
    expect(toMermaid(fixture)).toContain("  users ||--|{ orders : \"user_id\"");
  });

  it("falls back to `unknown` for an empty type and `_` for an empty name", () => {
    const odd: ErdSchema = {
      tables: [
        {
          name: "",
          columns: [
            { name: "c", dataType: "  ", isPrimaryKey: false, isForeignKey: false, isNullable: true },
          ],
        },
      ],
      relations: [],
    };
    const out = toMermaid(odd);
    expect(out).toContain("  _ {");
    expect(out).toContain("    unknown c");
  });
});

describe("toDbml", () => {
  it("writes tables with pk/not-null/increment/unique/default attrs", () => {
    const out = toDbml(fixture);
    expect(out.startsWith("// Exported from Querya\n")).toBe(true);
    expect(out).toContain('Table "users" {\n  "id" INTEGER [pk]\n}');
    expect(out).toContain('"user_id" INTEGER [not null]');

    const rich: ErdSchema = {
      tables: [
        {
          name: "t",
          columns: [
            { name: "id", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: false, isNullable: false, isIdentity: true },
            { name: "code", dataType: "VARCHAR(8)", isPrimaryKey: false, isForeignKey: false, isNullable: false, isUnique: true, defaultValue: "'A'::bpchar" },
          ],
        },
      ],
      relations: [],
    };
    const richOut = toDbml(rich);
    expect(richOut).toContain('"id" INTEGER [pk, increment]');
    expect(richOut).toContain('"code" VARCHAR(8) [not null, unique, default: \'A\']');
  });

  it("writes Enum blocks with the Flutter naming and the comments (#2488)", () => {
    const out = toDbml({
      tables: [
        {
          name: "orders",
          comment: "sales orders",
          columns: [
            {
              name: "id",
              dataType: "INTEGER",
              isPrimaryKey: true,
              isForeignKey: false,
              isNullable: false,
            },
            // A PG enum type: the Enum block is named after the plain type.
            {
              name: "state",
              dataType: "order_state",
              isPrimaryKey: false,
              isForeignKey: false,
              isNullable: false,
              enumValues: ["new", "paid'due"],
              comment: "order state",
            },
            // A MySQL inline enum: the type is no plain word — the column
            // names the block.
            {
              name: "grade",
              dataType: "enum('a','b')",
              isPrimaryKey: false,
              isForeignKey: false,
              isNullable: false,
              enumValues: ["a", "b"],
            },
          ],
        },
      ],
      relations: [],
    });
    expect(out).toContain(`Enum "order_state" {\n  "new"\n  "paid'due"\n}`);
    expect(out).toContain(`Enum "orders_grade" {\n  "a"\n  "b"\n}`);
    // The enum column references its block instead of the type text.
    expect(out).toContain(`"state" "order_state" [not null, note: 'order state']`);
    expect(out).toContain('"grade" "orders_grade" [not null]');
    // The table comment is a DBML note setting; the enums come first.
    expect(out).toContain(`Table "orders" [note: 'sales orders'] {`);
    expect(out.indexOf("Enum")).toBeLessThan(out.indexOf("Table"));
  });

  it("quotes multi-word types, splits schema.table and writes Refs", () => {
    const out = toDbml({
      tables: [
        {
          name: "sales.orders",
          columns: [
            { name: "id", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: false, isNullable: false },
            { name: "at", dataType: "timestamp with time zone", isPrimaryKey: false, isForeignKey: false, isNullable: true },
          ],
        },
        {
          name: "sales.users",
          columns: [
            { name: "id", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: false, isNullable: false },
          ],
        },
      ],
      relations: [
        { fromTable: "sales.orders", fromColumn: "id", toTable: "sales.users", toColumn: "id", oneToOne: true },
      ],
    });
    // A schema-qualified table keeps its schema slot's headercolor even
    // with no picked map (#2703 — the on-screen tint).
    const slotColor =
      chartPalette()[
        HEADER_SLOTS.indexOf(erdSchemaSlot("sales"))
      ];
    expect(out).toContain(`Table "sales"."orders" [headercolor: ${slotColor}] {`);
    expect(out).toContain('"at" "timestamp with time zone"');
    expect(out).toContain('Ref: "sales"."orders"."id" - "sales"."users"."id"');
  });

  it("puts a composite primary key in an indexes block", () => {
    const out = toDbml({
      tables: [
        {
          name: "pair",
          columns: [
            { name: "a", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: false, isNullable: false },
            { name: "b", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: false, isNullable: false },
          ],
        },
      ],
      relations: [],
    });
    expect(out).toContain('indexes {\n    ("a", "b") [pk]\n  }');
    expect(out).not.toContain("[pk, not null]");
    expect(out).toContain('"a" INTEGER [not null]');
  });

  it("carries the header colors as settings", () => {
    const out = toDbml(fixture, { headerColors: { orders: "#2eb88a" } });
    expect(out).toContain('Table "orders" [headercolor: #2eb88a] {');
    expect(out).toContain('Table "users" {');
  });

  it("writes TableGroup and Note blocks for the document's groups/notes", () => {
    const groups: ErdGroupDoc[] = [
      {
        id: "g1",
        name: "Core",
        color: "type1",
        note: "shared",
        tables: ["orders", "users", "gone"],
      },
      { id: "g2", name: "Empty", color: "type2", tables: ["gone"] },
    ];
    const notes: ErdNoteDoc[] = [
      { id: "n1", text: "check the FK", x: 0, y: 0, width: 200, height: 100 },
      { id: "n2", text: "line one\nline two", x: 0, y: 0, width: 200, height: 100 },
    ];
    const out = toDbml(fixture, { groups, notes });
    // Only the shown members, in the group's own order.
    expect(out).toContain(
      `TableGroup "Core" [note: 'shared'] {\n  "orders"\n  "users"\n}`,
    );
    // A group with no shown member is skipped.
    expect(out).not.toContain('TableGroup "Empty"');
    expect(out).toContain(`Note "note_n1" {\n  'check the FK'\n}`);
    // A line break makes the literal a ''' block.
    expect(out).toContain(`Note "note_n2" {\n  '''\nline one\nline two\n'''\n}`);
    // The blocks come after the Refs, the notes after the groups.
    expect(out.indexOf("Ref:")).toBeLessThan(out.indexOf("TableGroup"));
    expect(out.indexOf('Note "note_n1"')).toBeGreaterThan(
      out.indexOf("TableGroup"),
    );
  });
});

describe("toSvg", () => {
  it("draws a card per table at the given positions", () => {
    const svg = toSvg(fixture, { positions: POSITIONS });
    expect(svg.startsWith("<svg")).toBe(true);
    // Content bounds + the 24px margin: orders sits at (600, 300).
    expect(svg).toContain('viewBox="-24.0 -24.0');
    expect(svg).toContain(">users</text>");
    expect(svg).toContain(">orders</text>");
    // The card rect of users starts at its position.
    expect(svg).toContain(`<rect x="0.0" y="0.0"`);
    // PK pill on the key row.
    expect(svg).toContain(">PK</text>");
  });

  it("routes one edge per relation with crow's feet and labels", () => {
    const svg = toSvg(fixture, { positions: POSITIONS });
    expect(svg).toContain('class="erd-edge"');
    expect(svg).toContain("<title>orders.user_id → users.id</title>");
    // crow's foot (3 prongs) + the non-optional bar + the referenced bar.
    const lines = svg.match(/<line /g) ?? [];
    expect(lines).toHaveLength(5);
    expect(svg).toContain(">*</text>");
    expect(svg).toContain(">1</text>");
  });

  it("marks the optional end with the circle and a one-to-one with a bar", () => {
    const opt = toSvg(
      {
        ...fixture,
        relations: [{ ...fixture.relations[0]!, optional: true }],
      },
      { positions: POSITIONS },
    );
    expect(opt).toContain("<circle");
    const oneToOne = toSvg(
      {
        ...fixture,
        relations: [
          { fromTable: "orders", fromColumn: "user_id", toTable: "users", toColumn: "id", oneToOne: true, optional: false },
        ],
      },
      { positions: POSITIONS },
    );
    expect(oneToOne).not.toContain("<circle");
    // one-to-one: bar at the FK end instead of the foot — 2 bars + 1 bar.
    expect((oneToOne.match(/<line /g) ?? []).length).toBe(3);
  });

  it("skips relations whose cards have no position and ellipsizes long names", () => {
    const svg = toSvg(fixture, { positions: new Map([["users", { x: 0, y: 0 }]]) });
    expect(svg).not.toContain("erd-edge");
    const longName = "x".repeat(80);
    const out = toSvg(
      {
        tables: [
          {
            name: longName,
            columns: [
              { name: "id", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: false, isNullable: false },
            ],
          },
        ],
        relations: [],
      },
      { positions: new Map([[longName, { x: 0, y: 0 }]]) },
    );
    expect(out).toContain("…</text>");
  });

  // #2704 m5: the id collapse is per code point — two different CJK
  // names no longer collide on the same id; a lone surrogate is never
  // emitted by fit().
  it("m5: CJK names keep distinct ids and fit never slices a surrogate", () => {
    const a = toSvg(
      {
        tables: [
          {
            name: "таблица",
            columns: [
              { name: "id", dataType: "INT", isPrimaryKey: true, isForeignKey: false, isNullable: false },
            ],
          },
          {
            name: "таблицы",
            columns: [
              { name: "id", dataType: "INT", isPrimaryKey: true, isForeignKey: false, isNullable: false },
            ],
          },
        ],
        relations: [],
      },
      { positions: new Map([["таблица", { x: 0, y: 0 }], ["таблицы", { x: 400, y: 0 }]]) },
    );
    // Both cards drew — the old per-code-unit collapse made them one id.
    expect(a).toContain(">таблица</text>");
    expect(a).toContain(">таблицы</text>");
    expect(a.match(/clipPath id="card-/g)).toHaveLength(2);
  });

  it("draws the group frames under the edges and cards (#1282 parity)", () => {
    const svg = toSvg(fixture, {
      positions: POSITIONS,
      groups: [
        { id: "g1", name: "Core", color: "type1", tables: ["users", "orders"] },
      ],
    });
    expect(svg).toContain('class="erd-group"');
    expect(svg).toContain('class="erd-group-title"');
    expect(svg).toContain(">Core</text>");
    // Frames paint first — under the edges, which are under the cards.
    expect(svg.indexOf('class="erd-group"')).toBeLessThan(
      svg.indexOf('class="erd-edge"'),
    );
    expect(svg.indexOf('class="erd-edge"')).toBeLessThan(
      svg.indexOf('clipPath id="card-users"'),
    );
  });

  it("skips a group frame whose members have no position", () => {
    const svg = toSvg(fixture, {
      positions: POSITIONS,
      groups: [{ id: "g2", name: "Gone", color: "type2", tables: ["gone"] }],
    });
    expect(svg).not.toContain("erd-group");
  });

  it("draws sticky notes above the cards, wrapped and bolded (#1283 parity)", () => {
    const note: ErdNoteDoc = {
      id: "n1",
      text: "**bold** tail\n- list item",
      x: 0,
      y: 900,
      width: 200,
      height: 100,
    };
    const svg = toSvg(fixture, { positions: POSITIONS, notes: [note] });
    expect(svg).toContain('class="erd-note"');
    // The bold run survives as a tspan; the bullet keeps its marker.
    expect(svg).toContain('<tspan font-weight="bold">bold</tspan>');
    expect(svg).toContain("•  list item");
    // Notes paint above the cards, so after them.
    expect(svg.indexOf('class="erd-note"')).toBeGreaterThan(
      svg.indexOf('clipPath id="card-users"'),
    );
    // The bounds include the note: its bottom (1000) + the 24px margin.
    expect(svg).toContain("1048.0");
  });
});

describe("picked header colors (#2703)", () => {
  const colors: ErdSvgColors = {
    background: "#f6f6f6",
    card: "#ffffff",
    border: "#e4e4e7",
    text: "#0f172a",
    muted: "#5d6b82",
    primaryKey: "#2662d9",
    foreignKey: "#2eb88a",
  };

  it("dbmlHeaderColors resolves the picked slot, skipping untinted tables", () => {
    const palette = chartPalette();
    expect(dbmlHeaderColors(fixture, { orders: "type3" })).toEqual({
      orders: palette[2],
    });
    // Without a picked map the fixture's dotless tables stay untinted.
    expect(dbmlHeaderColors(fixture)).toEqual({});
  });

  it("headerFills blends the picked slot over the card", () => {
    const palette = chartPalette();
    const fills = headerFills(fixture, colors, { orders: "type2" });
    expect(fills.orders).toBe(mixColor(palette[1]!, colors.card, 0.1));
    // The accent fallback only for tables no picked map colors.
    expect(fills.users).toBe(mixColor("#0e7490", colors.card, 0.1));
  });

  it("toDbml carries headerColorsPicked as headercolor settings", () => {
    const palette = chartPalette();
    const out = toDbml(fixture, { headerColorsPicked: { orders: "type3" } });
    expect(out).toContain(`Table "orders" [headercolor: ${palette[2]}] {`);
    expect(out).toContain('Table "users" {');
  });

  it("toSvg tints the picked card's header with the picked slot", () => {
    const palette = chartPalette();
    const out = toSvg(fixture, {
      positions: POSITIONS,
      colors,
      headerColorsPicked: { orders: "type3" },
    });
    expect(out).toContain(mixColor(palette[2]!, colors.card, 0.1));
    // An unthreaded export (no picked map) never contains that tint.
    const plain = toSvg(fixture, { positions: POSITIONS, colors });
    expect(plain).not.toContain(mixColor(palette[2]!, colors.card, 0.1));
  });
});

describe("mixColor", () => {
  it("blends hex, short hex and rgb() inputs", () => {
    expect(mixColor("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(mixColor("#fff", "#000", 0)).toBe("#000000");
    expect(mixColor("rgb(255, 0, 0)", "#0000ff", 0.25)).toBe("#4000bf");
  });

  it("falls back to the second color when a side does not parse", () => {
    expect(mixColor("oklch(0.5 0.1 200)", "#123456", 0.5)).toBe("#123456");
  });
});

describe("pdfPagePlanFit", () => {
  it("keeps portrait content on the portrait page, fitted and centred", () => {
    const plan = pdfPagePlanFit(400, 800, PDF_A4);
    expect(plan.pageWidth).toBeCloseTo(595.28);
    expect(plan.pageHeight).toBeCloseTo(841.89);
    const s = (841.89 - 56) / 800;
    expect(plan.drawWidth).toBeCloseTo(400 * s);
    expect(plan.drawHeight).toBeCloseTo(800 * s);
    expect(plan.x).toBeCloseTo((595.28 - plan.drawWidth) / 2);
    expect(plan.y).toBeCloseTo((841.89 - plan.drawHeight) / 2);
  });

  it("rotates the page for landscape content", () => {
    const plan = pdfPagePlanFit(800, 400, PDF_A4);
    expect(plan.pageWidth).toBeCloseTo(841.89);
    expect(plan.pageHeight).toBeCloseTo(595.28);
  });

  it("uses the A3 sheet when asked", () => {
    const plan = pdfPagePlanFit(600, 800, PDF_A3);
    expect(plan.pageWidth).toBeCloseTo(841.89);
    expect(plan.pageHeight).toBeCloseTo(1190.55);
  });
});

describe("buildJpegPdf", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3]);
  const plan = pdfPagePlanFit(1000, 800, PDF_A4);
  const bytes = buildJpegPdf(jpeg, 1000, 800, plan);
  const text = new TextDecoder().decode(bytes);

  it("writes a parseable one-page PDF", () => {
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(text).toContain("/MediaBox [0 0 841.89 595.28]");
    // The JPEG stream embeds verbatim under DCTDecode with its own length.
    expect(text).toContain("/Filter /DCTDecode");
    expect(text).toContain(`/Length ${jpeg.length} >>`);
    expect(text).toContain("/Im0 Do Q");
  });

  it("points the xref at every object header", () => {
    const offsets = [...text.matchAll(/(\d{10}) 00000 n /g)].map((m) =>
      Number(m[1]),
    );
    expect(offsets).toHaveLength(5);
    for (const o of offsets) {
      expect(text.slice(o)).toMatch(/^\d+ 0 obj\n/);
    }
    const startxref = Number(/startxref\n(\d+)/.exec(text)![1]);
    expect(text.slice(startxref)).toMatch(/^xref\n0 6\n/);
  });

  it("round-trips a data URL", () => {
    const b64 = "AAECAwQF";
    const back = jpegBytesFromDataUrl(`data:image/jpeg;base64,${b64}`);
    expect([...back]).toEqual([0, 1, 2, 3, 4, 5]);
  });
});