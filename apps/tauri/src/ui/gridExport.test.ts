//! #2082: the grid's copy/export actions — one wire behind the palette
//! commands and the context menu. The dialog, IPC and clipboard are
//! mocked; the formatters and the staging-aware row selection are real.
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { useGridExport } from "./gridExport";
import { useQueryResultStore } from "../stores/queryResult";
import { useGridStagingStore } from "../stores/gridStaging";
import { useShellStatusStore } from "../stores/shellStatus";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };

beforeEach(() => {
  setActivePinia(createPinia());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(save).mockReset();
  vi.mocked(save).mockResolvedValue("/tmp/export.csv");
  clipboard.writeText.mockClear();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    value: clipboard,
    configurable: true,
  });
  useQueryResultStore().setSnapshot({
    columns: ["id", "name"],
    rows: [
      [1, "Alice"],
      [2, "Bob"],
    ],
  });
});

describe("useGridExport (#2082)", () => {
  it("copyAs writes the formatted grid to the clipboard", async () => {
    const { copyAs } = useGridExport();
    await copyAs("tsv");
    expect(clipboard.writeText).toHaveBeenCalledWith("id\tname\n1\tAlice\n2\tBob");
    expect(useShellStatusStore().statusMessage).toBe("Copied 2 rows as TSV");
  });

  it("copyAs markdown goes through the markdown formatter", async () => {
    const { copyAs } = useGridExport();
    await copyAs("markdown");
    expect(clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining("| id | name |"),
    );
  });

  it("saveAs runs the dialog + write wire with the format's extension", async () => {
    vi.mocked(save).mockResolvedValue("/tmp/export.sql");
    const { saveAs } = useGridExport();
    await saveAs("sqlDump");
    expect(vi.mocked(save).mock.calls[0]![0]).toMatchObject({
      defaultPath: expect.stringMatching(/^export_\d{4}-\d{2}-\d{2}.*\.sql$/),
      filters: [{ name: "SQL INSERT Dump", extensions: ["sql"] }],
    });
    expect(invoke).toHaveBeenCalledWith("write_text_file", {
      path: "/tmp/export.sql",
      // No staging target — the Flutter default table name; every non-NULL
      // value is a quoted literal (Flutter parity).
      contents:
        "INSERT INTO export_table (id, name) VALUES ('1', 'Alice');\n" +
        "INSERT INTO export_table (id, name) VALUES ('2', 'Bob');\n",
    });
    expect(useShellStatusStore().statusMessage).toBe("Exported 2 rows");
  });

  it("saveAs exports the STAGED rows, not the raw query buffer", async () => {
    const staging = useGridStagingStore();
    staging.setTarget({
      connectionId: "c1",
      tableName: "users",
      primaryKeys: ["id"],
    });
    staging.setCell(0, 1, "Ada");
    const { saveAs } = useGridExport();
    await saveAs("csv");
    expect(invoke).toHaveBeenCalledWith("write_text_file", {
      path: "/tmp/export.csv",
      // #2731: the UTF-8 BOM rides the FILE (Windows Excel probes it);
      // the clipboard path stays BOM-free.
      contents: "\uFEFFid,name\n1,Ada\n2,Bob",
    });
  });

  it("saveAs prefixes csv/tsv with the BOM, other formats stay bare (#2731)", async () => {
    const { saveAs } = useGridExport();
    await saveAs("tsv");
    expect(vi.mocked(invoke).mock.calls[0]![1]).toMatchObject({
      contents: "\uFEFFid\tname\n1\tAlice\n2\tBob",
    });
    vi.mocked(invoke).mockClear();
    await saveAs("json");
    const json = vi.mocked(invoke).mock.calls[0]![1] as { contents: string };
    expect(json.contents.startsWith("\uFEFF")).toBe(false);
    expect(json.contents).toContain('"id"');
  });

  it("a cancelled dialog writes nothing", async () => {
    vi.mocked(save).mockResolvedValue(null);
    const { saveAs } = useGridExport();
    await saveAs("csv");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("a clipboard failure surfaces in the status bar", async () => {
    clipboard.writeText.mockRejectedValueOnce(new Error("nope"));
    const { copyAs } = useGridExport();
    await copyAs("csv");
    expect(useShellStatusStore().statusMessage).toBe("Clipboard unavailable");
  });
});