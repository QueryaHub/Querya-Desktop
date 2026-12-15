/**
 * The result grid's copy/export actions (#2082) — ONE implementation
 * behind the palette commands (#2099) and the grid's context menu.
 * The rows are staging-aware (Flutter `_exportRows` parity: staged edits
 * export, not the raw query buffer) and the save flow is the #2099 wire:
 * the native save dialog + `write_text_file`.
 */
import { invoke } from "@tauri-apps/api/core";
import { save as pickSavePath } from "@tauri-apps/plugin-dialog";
import {
  formatResult,
  type ResultExportFormat,
} from "../commands/exportFormat";
import { useGridStagingStore } from "../stores/gridStaging";
import { useQueryResultStore } from "../stores/queryResult";
import { useShellStatusStore } from "../stores/shellStatus";

/** Save-dialog extension per format — Flutter's menu labels carry them
 * (`CSV (.csv)`, `Markdown Table (.md)`, `SQL INSERT Dump (.sql)`). */
const EXT: Record<ResultExportFormat, string> = {
  csv: "csv",
  json: "json",
  markdown: "md",
  tsv: "tsv",
  sqlDump: "sql",
};

const FILTER: Record<ResultExportFormat, string> = {
  csv: "CSV",
  json: "JSON",
  markdown: "Markdown Table",
  tsv: "TSV",
  sqlDump: "SQL INSERT Dump",
};

export function useGridExport() {
  const query = useQueryResultStore();
  const staging = useGridStagingStore();
  const status = useShellStatusStore();

  /** The grid's export rows — staging-aware, the Flutter `_exportRows`. */
  function exportData(): { columns: string[]; rows: unknown[][] } {
    return {
      columns: query.columns,
      rows:
        staging.isDirty && staging.rowCount > 0
          ? staging.effectiveRows()
          : query.rows,
    };
  }

  async function copyAs(format: ResultExportFormat): Promise<void> {
    const { columns, rows } = exportData();
    try {
      await navigator.clipboard.writeText(
        formatResult(columns, rows, format),
      );
      status.setDone(`Copied ${rows.length} rows as ${format.toUpperCase()}`);
    } catch {
      status.setError("Clipboard unavailable");
    }
  }

  async function saveAs(format: ResultExportFormat): Promise<void> {
    const { columns, rows } = exportData();
    const stamp = new Date().toISOString().replace(/:/g, "-").split(".")[0];
    const ext = EXT[format];
    const path = await pickSavePath({
      defaultPath: `export_${stamp}.${ext}`,
      filters: [{ name: FILTER[format], extensions: [ext] }],
    });
    if (!path) return; // cancelled — no status write (Flutter parity)
    try {
      await invoke("write_text_file", {
        path,
        contents: formatResult(
          columns,
          rows,
          format,
          staging.target?.tableName ?? "export_table",
        ),
      });
      status.setDone(`Exported ${rows.length} rows`);
    } catch (err) {
      status.setError(err instanceof Error ? err.message : String(err));
    }
  }

  return { copyAs, saveAs };
}