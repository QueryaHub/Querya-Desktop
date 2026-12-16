//! #2094: the toolbar actions — auto-layout re-runs the layered layout
//! (a moved node is put back), and every export flow rides the save
//! dialog + the write wire with the right writer's output. The dialog,
//! IPC and clipboard are mocked; the writers are the real thing.
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import type { ErdSchema } from "../../api/connection";
import type { Node } from "@vue-flow/core";
import { chartPalette } from "../../charts/toEchartsOption";
import { createErdActions, type ErdActionDeps } from "./erdActions";
import { mixColor } from "./erdExport";
import { schemaToFlow } from "./layout";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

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

/** The canvas stand-in: a 1000×800 landscape raster (JPEG for the PDF,
 * a Blob for the PNG). */
function fakeCanvas(): HTMLCanvasElement {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3]);
  return {
    width: 1000,
    height: 800,
    toBlob: (cb: (b: Blob | null) => void) =>
      cb(new Blob([bytes], { type: "image/png" })),
    toDataURL: () =>
      `data:image/jpeg;base64,${btoa(String.fromCharCode(...bytes))}`,
  } as unknown as HTMLCanvasElement;
}

function harness(overrides: Partial<ErdActionDeps> = {}) {
  const relayout = vi.fn();
  const refit = vi.fn();
  const captureCanvas = vi.fn(async () => fakeCanvas());
  const deps: ErdActionDeps = {
    getSchema: () => fixture,
    getPositions: () =>
      new Map([
        ["users", { x: 0, y: 0 }],
        ["orders", { x: 600, y: 300 }],
      ]),
    captureCanvas,
    relayout,
    refit,
    fileStem: () => "db-erd",
    getGroups: () => [],
    getFrameGroups: () => [],
    getNotes: () => [],
    getHeaderColors: () => ({}),
    // #2704 M2: the canvas hands the writer the drawn schema; tests use
    // the full catalog unless they override it.
    visibleSchema: () => fixture,
    ...overrides,
  };
  return { ...createErdActions(deps), relayout, refit, captureCanvas, deps };
}

/** The write call's args: ("write_text_file" | "write_bytes_file", {...}). */
function writeCalls(): Array<[string, Record<string, unknown>]> {
  return vi
    .mocked(invoke)
    .mock.calls.map((c) => [c[0] as string, c[1] as Record<string, unknown>]);
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(save).mockReset();
  vi.mocked(save).mockResolvedValue("/tmp/db-erd.out");
  const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
  Object.defineProperty(globalThis.navigator, "clipboard", {
    value: clipboard,
    configurable: true,
  });
});

describe("autoLayout (#2094)", () => {
  it("re-runs the layered layout and re-fits", () => {
    const h = harness();
    h.autoLayout();
    expect(h.relayout).toHaveBeenCalledTimes(1);
    expect(h.refit).toHaveBeenCalledTimes(1);
    // The replaced flow is exactly a fresh schemaToFlow — a dragged node
    // goes back to its layered position, edges included.
    const fresh = schemaToFlow(fixture);
    const [nodes, edges] = vi.mocked(h.relayout).mock.calls[0]!;
    expect(nodes.map((n: Node) => n.id).sort()).toEqual(["orders", "users"]);
    for (const n of nodes as Node[]) {
      const want = fresh.nodes.find((f) => f.id === n.id)!;
      expect(n.position.x).toBe(want.position.x);
      expect(n.position.y).toBe(want.position.y);
    }
    expect(edges).toHaveLength(1);
  });

  it("is inert without a diagram", () => {
    const h = harness({ getSchema: () => null });
    h.autoLayout();
    expect(h.relayout).not.toHaveBeenCalled();
    expect(h.refit).not.toHaveBeenCalled();
  });
});

describe("export flows (#2094)", () => {
  it("Mermaid rides the text writer", async () => {
    await harness().run("mermaid");
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: "db-erd.mmd" }),
    );
    const [cmd, args] = writeCalls()[0]!;
    expect(cmd).toBe("write_text_file");
    expect(args.path).toBe("/tmp/db-erd.out");
    expect(String(args.contents).startsWith("erDiagram\n")).toBe(true);
  });

  it("SVG is the purpose-built writer at the live positions", async () => {
    await harness().run("svg");
    const [, args] = writeCalls()[0]!;
    const svg = String(args.contents);
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain(">users</text>");
    expect(svg).toContain('class="erd-edge"');
  });

  it("SVG exports the DRAWN schema, not the full catalog (#2704 M2)", async () => {
    // names detail: every card is header-only on screen — the export must
    // agree (no column rows, no edge for a hidden table).
    const drawn: ErdSchema = {
      tables: [
        { name: "users", columns: [] },
        { name: "orders", columns: [] },
      ],
      relations: [],
    };
    const h = harness({ visibleSchema: () => drawn });
    await h.run("svg");
    const svg = String(writeCalls()[0]![1].contents);
    expect(svg).toContain(">users</text>");
    expect(svg).not.toContain(">PK</text>");
    expect(svg).not.toContain("erd-edge");
  });

  it("DBML carries the refs", async () => {
    await harness().run("dbml");
    const [, args] = writeCalls()[0]!;
    expect(String(args.contents)).toContain(
      'Ref: "orders"."user_id" > "users"."id"',
    );
  });

  it("DBML and SVG carry the document's groups and notes (#2481)", async () => {
    const groups = [
      { id: "g1", name: "Core", color: "type1", tables: ["users"] },
    ];
    const notes = [
      { id: "n1", text: "check the FK", x: 0, y: 0, width: 120, height: 60 },
    ];
    const h = harness({
      getGroups: () => groups,
      getFrameGroups: () => groups,
      getNotes: () => notes,
    });
    await h.run("dbml");
    const dbml = String(writeCalls()[0]![1].contents);
    expect(dbml).toContain('TableGroup "Core" {\n  "users"\n}');
    expect(dbml).toContain(`Note "note_n1" {\n  'check the FK'\n}`);

    vi.mocked(invoke).mockClear();
    await h.run("svg");
    const svg = String(writeCalls()[0]![1].contents);
    expect(svg).toContain('class="erd-group"');
    expect(svg).toContain(">Core</text>");
    expect(svg).toContain('class="erd-note"');
    expect(svg).toContain("check the FK");
  });

  it("the picked header color rides SVG and DBML (#2703)", async () => {
    const palette = chartPalette();
    const h = harness({ getHeaderColors: () => ({ orders: "type3" }) });
    await h.run("dbml");
    expect(String(writeCalls()[0]![1].contents)).toContain(
      `headercolor: ${palette[2]}`,
    );

    vi.mocked(invoke).mockClear();
    await h.run("svg");
    const svg = String(writeCalls()[0]![1].contents);
    // The orders card's header blends the picked slot over the card —
    // the tint an unthreaded export (accent default) never contained.
    const pickedTint = mixColor(palette[2]!, "#ffffff", 0.1);
    expect(svg).toContain(pickedTint);

    vi.mocked(invoke).mockClear();
    const plain = harness();
    await plain.run("svg");
    expect(String(writeCalls()[0]![1].contents)).not.toContain(pickedTint);
  });

  it("PNG snapshots the canvas into bytes", async () => {
    const h = harness();
    await h.run("png");
    expect(h.captureCanvas).toHaveBeenCalledTimes(1);
    const [cmd, args] = writeCalls()[0]!;
    expect(cmd).toBe("write_bytes_file");
    expect(args.path).toBe("/tmp/db-erd.out");
    expect(args.contents).toBeInstanceOf(Uint8Array);
  });

  it("PDF (A4/A3) places the snapshot on the fitted page", async () => {
    for (const action of ["pdfA4", "pdfA3"] as const) {
      vi.mocked(invoke).mockClear();
      const h = harness();
      await h.run(action);
      const [cmd, args] = writeCalls()[0]!;
      expect(cmd).toBe("write_bytes_file");
      const pdf = new TextDecoder().decode(
        args.contents as Uint8Array,
      );
      expect(pdf.startsWith("%PDF-1.4\n")).toBe(true);
      // 1000×800 is landscape → the sheet is rotated (A4: 841.89×595.28).
      const expected =
        action === "pdfA4" ? "841.89 595.28" : "1190.55 841.89";
      expect(pdf).toContain(`/MediaBox [0 0 ${expected}]`);
      expect(pdf).toContain("/Im0 Do Q");
    }
  });

  it("Copy writes the writer's text to the clipboard", async () => {
    const h = harness();
    await h.run("copyMermaid");
    await h.run("copyDbml");
    const clipboard = globalThis.navigator.clipboard as unknown as {
      writeText: ReturnType<typeof vi.fn>;
    };
    expect(clipboard.writeText).toHaveBeenCalledTimes(2);
    expect(String(clipboard.writeText.mock.calls[0]![0]).startsWith("erDiagram")).toBe(true);
    expect(String(clipboard.writeText.mock.calls[1]![0])).toContain("// Exported from Querya");
  });

  it("the save dialog's Cancel writes nothing", async () => {
    vi.mocked(save).mockResolvedValue(null);
    const h = harness();
    await h.run("mermaid");
    await h.run("png");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("is inert without a diagram", async () => {
    const h = harness({ getSchema: () => null });
    await h.run("svg");
    expect(save).not.toHaveBeenCalled();
    expect(h.captureCanvas).not.toHaveBeenCalled();
  });
});