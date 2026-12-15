//! #2079: Open/Save .sql — the dialog, IPC read/write and the confirm
//! dialog are mocked; the workspace store's dirty registry is real. The
//! close guard itself is covered in stores/workspace.test.ts (#2076) —
//! the tests here only prove a FILE-BACKED tab routes through it.
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open as pickOpen, save as pickSave } from "@tauri-apps/plugin-dialog";
import { useSqlFileActions } from "./sqlFile";
import { useConfirmStore } from "../stores/confirm";
import { useWorkspaceStore } from "../stores/workspace";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  setActivePinia(createPinia());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(pickOpen).mockReset();
  vi.mocked(pickSave).mockReset();
});

describe("useSqlFileActions (#2079)", () => {
  it("open loads the picked file into a fresh, clean, named tab", async () => {
    vi.mocked(pickOpen).mockResolvedValue("/tmp/queries/schema.sql");
    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === "read_text_file" ? "SELECT 1;\n" : undefined,
    );
    const ws = useWorkspaceStore();
    const before = ws.tabs.length;
    await useSqlFileActions().open();

    const tab = ws.tabs[ws.tabs.length - 1];
    expect(ws.tabs.length).toBe(before + 1);
    expect(tab.title).toBe("schema");
    expect(tab.kind).toBe("sql");
    expect(tab.filePath).toBe("/tmp/queries/schema.sql");
    expect(ws.sqlFor(tab.id)).toBe("SELECT 1;\n");
    expect(ws.isDirty(tab.id)).toBe(false); // opened clean
    expect(ws.activeId).toBe(tab.id);
    expect(invoke).toHaveBeenCalledWith("read_text_file", {
      path: "/tmp/queries/schema.sql",
    });
  });

  it("a cancelled open picks nothing and adds no tab", async () => {
    vi.mocked(pickOpen).mockResolvedValue(null);
    const ws = useWorkspaceStore();
    await useSqlFileActions().open();
    expect(ws.tabs.length).toBe(1);
  });

  it("save writes back to the tab's file and clears the dirty flag", async () => {
    const ws = useWorkspaceStore();
    ws.addTab({ title: "report", filePath: "/tmp/report.sql" });
    ws.setSql(ws.activeId, "SELECT 2;\n");
    expect(ws.isDirty(ws.activeId)).toBe(true);

    await useSqlFileActions().save();

    expect(invoke).toHaveBeenCalledWith("write_text_file", {
      path: "/tmp/report.sql",
      contents: "SELECT 2;\n",
    });
    expect(ws.isDirty(ws.activeId)).toBe(false);
  });

  it("save without a file falls through to the save dialog and rebinds", async () => {
    const ws = useWorkspaceStore();
    ws.addTab({ title: "Untitled-2" });
    ws.setSql(ws.activeId, "SELECT 3;\n");
    vi.mocked(pickSave).mockResolvedValue("/tmp/out/report.sql");

    await useSqlFileActions().saveAs();

    expect(pickSave).toHaveBeenCalled();
    const tab = ws.tabs.find((t) => t.id === ws.activeId)!;
    expect(tab.filePath).toBe("/tmp/out/report.sql");
    expect(tab.title).toBe("report"); // renamed to the file's name
    expect(ws.isDirty(tab.id)).toBe(false);
    expect(invoke).toHaveBeenCalledWith("write_text_file", {
      path: "/tmp/out/report.sql",
      contents: "SELECT 3;\n",
    });
  });

  it("a cancelled save dialog writes nothing", async () => {
    const ws = useWorkspaceStore();
    ws.addTab({ title: "x" });
    ws.setSql(ws.activeId, "SELECT 4;\n");
    vi.mocked(pickSave).mockResolvedValue(null);

    await useSqlFileActions().saveAs();

    expect(invoke).not.toHaveBeenCalled();
    expect(ws.isDirty(ws.activeId)).toBe(true); // still dirty
  });

  it("save snapshots what was written — an edit during the await stays dirty", async () => {
    const ws = useWorkspaceStore();
    ws.addTab({ title: "race", filePath: "/tmp/race.sql" });
    ws.setSql(ws.activeId, "SELECT 1;\n");
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "write_text_file") ws.setSql(ws.activeId, "SELECT 2;\n");
      return undefined;
    });

    await useSqlFileActions().save();

    // The disk got "SELECT 1;" — only THAT is the saved snapshot.
    expect(ws.isDirty(ws.activeId)).toBe(true);
  });

  it("save is a no-op on an untouched Welcome tab", async () => {
    const ws = useWorkspaceStore();
    await useSqlFileActions().save();
    expect(invoke).not.toHaveBeenCalled();
    expect(pickSave).not.toHaveBeenCalled();
    expect(ws.tabs[0].title).toBe("Welcome");
  });

  it("a dirty Welcome buffer is saveable — the close guard's promise", async () => {
    const ws = useWorkspaceStore();
    ws.setSql(ws.activeId, "SELECT 9;\n"); // the welcome editor's buffer
    vi.mocked(pickSave).mockResolvedValue("/tmp/note.sql");

    await useSqlFileActions().save(); // no file → falls through to Save As

    expect(pickSave).toHaveBeenCalled();
    expect(ws.tabs[0].filePath).toBe("/tmp/note.sql");
    expect(ws.isDirty(ws.activeId)).toBe(false);
  });

  it("a tab closed during the save dialog writes nothing", async () => {
    const ws = useWorkspaceStore();
    const tab = ws.addTab({ title: "doomed" });
    ws.setSql(tab.id, "SELECT 6;\n");
    let settleDialog: (p: string | null) => void = () => {};
    vi.mocked(pickSave).mockReturnValue(
      new Promise<string | null>((resolve) => {
        settleDialog = resolve;
      }),
    );

    const pending = useSqlFileActions().saveAs();
    ws.closeTab(tab.id); // the tab dies while the dialog is open
    settleDialog("/tmp/doomed.sql");
    await pending;

    expect(invoke).not.toHaveBeenCalled();
  });

  it("a dirty file-backed tab goes through the shared close guard", async () => {
    const ws = useWorkspaceStore();
    ws.addTab({ title: "guard", filePath: "/tmp/guard.sql" });
    ws.setSql(ws.activeId, "SELECT 5;\n");
    const dlg = useConfirmStore();

    ws.requestClose(ws.activeId);
    expect(dlg.request?.confirmLabel).toBe("Discard & close");
    dlg.settle(true);
    await settle();
    expect(ws.tabs.some((t) => t.filePath === "/tmp/guard.sql")).toBe(false);
  });
});