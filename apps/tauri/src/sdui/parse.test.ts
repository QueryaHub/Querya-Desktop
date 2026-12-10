import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseSduiPanel,
  parseSduiPanelWithDiagnostics,
  SduiParseError,
} from "./parse";
import { SAMPLE_HELLO_PANEL_DESCRIPTOR } from "./sampleHelloPanel";

describe("parseSduiPanel", () => {
  it("accepts the sample hello-panel descriptor", () => {
    const panel = parseSduiPanel(
      JSON.parse(JSON.stringify(SAMPLE_HELLO_PANEL_DESCRIPTOR)),
    );
    expect(panel.type).toBe("panel");
    expect(panel.id).toBe("querya.hello-panel");
    expect(panel.title).toBe("Hello panel");
    expect(panel.children.length).toBeGreaterThanOrEqual(4);
    const stack = panel.children.find((n) => n.type === "stack");
    expect(stack?.type).toBe("stack");
    if (stack?.type === "stack") {
      expect(stack.children.some((c) => c.type === "button")).toBe(true);
    }
  });

  it("rejects non-panel roots", () => {
    expect(() => parseSduiPanel({ type: "text", text: "x" })).toThrow(
      SduiParseError,
    );
  });

  it("skips unknown node types with a diagnostic (#2303)", () => {
    // The liberal policy: a broken node never takes the descriptor down.
    const { panel, diagnostics } = parseSduiPanelWithDiagnostics({
      type: "panel",
      children: [
        { type: "text", text: "kept" },
        { type: "wizard", steps: [] },
      ],
    });
    expect(panel.children).toHaveLength(1);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.path).toBe("$.children[1].type");
    expect(diagnostics[0]?.message).toContain('unknown "wizard"');
  });

  it("reports enum typos with the fallback chosen (#2303)", () => {
    const { panel, diagnostics } = parseSduiPanelWithDiagnostics({
      type: "panel",
      children: [
        { type: "button", id: "b", label: "B", variant: "primarry" },
        { type: "text", text: "t", role: "bold" },
      ],
    });
    const button = panel.children.find((n) => n.type === "button");
    expect(button?.type === "button" && button.variant).toBe("secondary");
    expect(diagnostics.map((d) => d.path)).toEqual([
      "$.children[0].variant",
      "$.children[1].role",
    ]);
    expect(diagnostics[0]?.message).toContain('falling back to "secondary"');
  });

  it("depth guard: a nested descriptor throws typed, never RangeError (#2303)", () => {
    // Build 100 nested stacks — beyond any sane descriptor.
    let node: unknown = { type: "text", text: "bottom" };
    for (let i = 0; i < 100; i++) {
      node = { type: "stack", children: [node] };
    }
    let caught: unknown;
    try {
      parseSduiPanelWithDiagnostics({ type: "panel", children: [node] });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SduiParseError);
    expect(String(caught)).toMatch(/too deep/);
  });

  it("a broken child is skipped, siblings render (#2303)", () => {
    const { panel, diagnostics } = parseSduiPanelWithDiagnostics({
      type: "panel",
      children: [
        { type: "text" }, // no text — skipped
        { type: "text", text: "kept" },
        42, // not an object — skipped
      ],
    });
    expect(panel.children).toHaveLength(1);
    expect(diagnostics).toHaveLength(2);
  });

  it("non-array children degrade to [] with a diagnostic (#2303)", () => {
    const { panel, diagnostics } = parseSduiPanelWithDiagnostics({
      type: "panel",
      children: { not: "an array" },
    });
    expect(panel.children).toEqual([]);
    expect(diagnostics[0]?.path).toBe("$.children");
    expect(diagnostics[0]?.message).toContain("using []");
  });

  it("pins the product defaults with tests (#2310 E8)", () => {
    // The fallbacks are decisions, not accidents: a missing variant is
    // "secondary", a missing role is "body", a missing direction/gap is
    // column/md — all silent (only TYPOS get diagnostics).
    const { panel, diagnostics } = parseSduiPanelWithDiagnostics({
      type: "panel",
      children: [
        { type: "button", id: "b", label: "B" },
        { type: "text", text: "t" },
        { type: "stack", children: [{ type: "text", text: "x" }] },
      ],
    });
    const button = panel.children.find((n) => n.type === "button");
    expect(button?.type === "button" && button.variant).toBe("secondary");
    const text = panel.children.find((n) => n.type === "text");
    expect(text?.type === "text" && text.role).toBe("body");
    const stack = panel.children.find((n) => n.type === "stack");
    expect(stack?.type === "stack" && stack.direction).toBe("column");
    expect(stack?.type === "stack" && stack.gap).toBe("md");
    expect(diagnostics).toHaveLength(0);
  });

  it("rejects an empty button id and a missing label (#2310 E8)", () => {
    const { panel, diagnostics } = parseSduiPanelWithDiagnostics({
      type: "panel",
      children: [
        { type: "button", id: "", label: "B" },
        { type: "button", id: "b2" },
      ],
    });
    expect(panel.children).toHaveLength(0);
    expect(diagnostics.map((d) => d.message)).toEqual([
      "id: required non-empty string — node skipped",
      "label: required string — node skipped",
    ]);
  });

  it("nested defects carry the full JSON path (#2310 E8)", () => {
    const { diagnostics } = parseSduiPanelWithDiagnostics({
      type: "panel",
      children: [{ type: "stack", children: [{ type: "text" }] }],
    });
    expect(diagnostics[0]?.path).toBe("$.children[0].children[0]");
    expect(diagnostics[0]?.message).toContain("required string");
  });

  it("children:null is a defect, children missing is not (#2303)", () => {
    const { panel, diagnostics } = parseSduiPanelWithDiagnostics({
      type: "panel",
      children: null,
    });
    expect(panel.children).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("null");
    // Missing entirely: silent, legitimately empty.
    const silent = parseSduiPanelWithDiagnostics({ type: "panel" });
    expect(silent.panel.children).toEqual([]);
    expect(silent.diagnostics).toHaveLength(0);
  });
});

describe("sample ↔ live binary (#2310 U12)", () => {
  it("the preview and the binary serve the same muted line", () => {
    // The two "canonical" hello-panels drifted apart (the preview said
    // "Extensions will mount…", the binary "Served live by…"). One
    // string, one check: the binary's source IS the gate.
    // vitest runs from apps/tauri; jsdom gives no file:// URL for
    // import.meta, so the path is resolved from the process cwd.
    const binSrc = readFileSync(
      `${process.cwd()}/src-tauri/src/bin/querya_ext_hello_panel.rs`,
      "utf8",
    );
    const muted = SAMPLE_HELLO_PANEL_DESCRIPTOR.children.find(
      (c) => c.type === "text" && c.role === "muted",
    );
    const line = muted && "text" in muted ? muted.text : null;
    expect(line).toBeTruthy();
    expect(binSrc).toContain(line as string);
  });
});
