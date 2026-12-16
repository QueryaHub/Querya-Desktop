/**
 * The ERD toolbar's actions (#2094): auto-layout re-runs the layered
 * (dagre) layout over the current catalog, and the export flows — the text
 * formats through the save dialog + `write_text_file` (the #2099 wire),
 * PNG/PDF from a canvas snapshot through `write_bytes_file`. The wire
 * details (dialog, IPC, clipboard, status) are injected, so the flows are
 * unit-testable; ErdCanvas provides the real ones.
 */
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { useShellStatusStore } from "../../stores/shellStatus";
import type { ErdSchema } from "../../api/connection";
import type { Edge, Node } from "@vue-flow/core";
import {
  PDF_A3,
  PDF_A4,
  buildJpegPdf,
  jpegBytesFromDataUrl,
  pdfPagePlanFit,
  toDbml,
  toMermaid,
  toSvg,
  type PdfPaper,
} from "./erdExport";
import { schemaToFlow, type ErdTableNodeData } from "./layout";
import type { Pt } from "./erdGeometry";
import type { ErdGroupDoc, ErdNoteDoc } from "./erdModel";

/** The Export menu entries (erd_export_menu.dart parity, minus the theme
 * toggle — the writers resolve the live theme tokens instead). */
export type ErdExportAction =
  | "mermaid"
  | "svg"
  | "png"
  | "pdfA4"
  | "pdfA3"
  | "dbml"
  | "copyMermaid"
  | "copyDbml";

export type ErdActionDeps = {
  /** The loaded catalog; null while loading / on error. */
  getSchema(): ErdSchema | null;
  /** The live card positions (node positions after any drag). */
  getPositions(): Map<string, Pt>;
  /** The user's table groups — DBML `TableGroup` blocks. */
  getGroups(): ErdGroupDoc[];
  /** The frames the canvas draws (the user's + the auto schema groups) —
   * the SVG's `erd-group` frames. */
  getFrameGroups(): ErdGroupDoc[];
  /** The document's sticky notes — DBML `Note` + SVG sticky notes. */
  getNotes(): ErdNoteDoc[];
  /** The header colors picked per table (palette slot names) — the export
   * shows the same tint as the cards (#2703). */
  getHeaderColors(): Record<string, string>;
  /** Fit → snapshot the canvas → restore the viewport (#2094 PNG/PDF). */
  captureCanvas(): Promise<HTMLCanvasElement | null>;
  /** #2704 M2: the schema as DRAWN — hidden tables gone, columns cut to
   * keys / header-only per the detail mode. The SVG writer must see what
   * the canvas renders, not the full catalog, or a collapsed card exports
   * full-height and overlaps its neighbours (PNG/PDF capture the trimmed
   * DOM, so without this the formats disagree). */
  visibleSchema(): ErdSchema | null;
  /** Replace the flow with a fresh layout (the auto-layout re-run). */
  relayout(nodes: Node<ErdTableNodeData>[], edges: Edge[]): void;
  /** Re-fit the view after a relayout. */
  refit(): void;
  /** `<database>-erd` — the save dialog's default name. */
  fileStem(): string;
};

export function createErdActions(deps: ErdActionDeps) {
  /** Auto layout: re-run the layered layout over the current schema —
   * undoes manual moves, like the Flutter toolbar's button. */
  function autoLayout(): void {
    const schema = deps.getSchema();
    if (schema == null) return;
    const mapped = schemaToFlow(schema);
    deps.relayout(mapped.nodes, mapped.edges);
    deps.refit();
  }

  async function saveTextFile(
    name: string,
    filterName: string,
    ext: string,
    text: string,
  ): Promise<boolean> {
    const path = await save({
      defaultPath: name,
      filters: [{ name: filterName, extensions: [ext] }],
    });
    if (path == null) return false; // the save dialog's Cancel
    await invoke("write_text_file", { path, contents: text });
    return true;
  }

  async function saveBytesFile(
    name: string,
    filterName: string,
    ext: string,
    bytes: Uint8Array,
  ): Promise<boolean> {
    const path = await save({
      defaultPath: name,
      filters: [{ name: filterName, extensions: [ext] }],
    });
    if (path == null) return false;
    await invoke("write_bytes_file", { path, contents: bytes });
    return true;
  }

  async function exportPdf(paper: PdfPaper): Promise<void> {
    const canvas = await deps.captureCanvas();
    if (canvas == null) return;
    const plan = pdfPagePlanFit(canvas.width, canvas.height, paper);
    const jpeg = jpegBytesFromDataUrl(
      canvas.toDataURL("image/jpeg", 0.92),
    );
    const saved = await saveBytesFile(
      `${deps.fileStem()}.pdf`,
      "PDF",
      "pdf",
      buildJpegPdf(jpeg, canvas.width, canvas.height, plan),
    );
    if (saved) useShellStatusStore().setDone(`Exported ${deps.fileStem()}.pdf`);
  }

  /** Runs one Export menu / toolbar action. */
  async function run(action: ErdExportAction): Promise<void> {
    const schema = deps.getSchema();
    if (schema == null) return;
    const stem = deps.fileStem();
    try {
      switch (action) {
        case "mermaid": {
          const saved = await saveTextFile(
            `${stem}.mmd`,
            "Mermaid",
            "mmd",
            toMermaid(schema),
          );
          if (saved) useShellStatusStore().setDone(`Exported ${stem}.mmd`);
          return;
        }
        case "dbml": {
          const saved = await saveTextFile(
            `${stem}.dbml`,
            "DBML",
            "dbml",
            toDbml(schema, {
              headerColorsPicked: deps.getHeaderColors(),
              groups: deps.getGroups(),
              notes: deps.getNotes(),
            }),
          );
          if (saved) useShellStatusStore().setDone(`Exported ${stem}.dbml`);
          return;
        }
        case "svg": {
          // #2704 M2: the drawn schema — a hidden/keys/collapsed state on
          // screen must not export as the full catalog.
          const drawn = deps.visibleSchema() ?? schema;
          const saved = await saveTextFile(
            `${stem}.svg`,
            "SVG",
            "svg",
            toSvg(drawn, {
              positions: deps.getPositions(),
              headerColorsPicked: deps.getHeaderColors(),
              groups: deps.getFrameGroups(),
              notes: deps.getNotes(),
            }),
          );
          if (saved) useShellStatusStore().setDone(`Exported ${stem}.svg`);
          return;
        }
        case "png": {
          const canvas = await deps.captureCanvas();
          if (canvas == null) return;
          const blob = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, "image/png"),
          );
          if (blob == null) throw new Error("the canvas could not be rasterized");
          const saved = await saveBytesFile(
            `${stem}.png`,
            "PNG",
            "png",
            new Uint8Array(await blob.arrayBuffer()),
          );
          if (saved) useShellStatusStore().setDone(`Exported ${stem}.png`);
          return;
        }
        case "pdfA4":
          await exportPdf(PDF_A4);
          return;
        case "pdfA3":
          await exportPdf(PDF_A3);
          return;
        case "copyMermaid":
        case "copyDbml": {
          const text =
            action === "copyMermaid"
              ? toMermaid(schema)
              : toDbml(schema, {
                  headerColorsPicked: deps.getHeaderColors(),
                  groups: deps.getGroups(),
                  notes: deps.getNotes(),
                });
          await navigator.clipboard.writeText(text);
          useShellStatusStore().setDone(
            `${action === "copyMermaid" ? "Mermaid" : "DBML"} copied to the clipboard`,
          );
          return;
        }
      }
    } catch (err) {
      useShellStatusStore().setError(
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return { autoLayout, run };
}