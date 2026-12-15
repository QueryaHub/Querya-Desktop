//! #2081: the query history dialog — the Flutter
//! `sql_query_history_dialog` parity: rows list the connection's SQL (row
//! click inserts into the editor), the pin star is the favorites stretch,
//! and Clear goes through the shared confirm store (#2104).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SqlQueryHistoryDialog from "./SqlQueryHistoryDialog.vue";
import { useConfirmStore } from "../stores/confirm";
import { useShellStatusStore } from "../stores/shellStatus";
import {
  historyClear,
  historyList,
  historySetPinned,
  type SqlHistoryEntry,
} from "../api/queryHistory";

vi.mock("../api/queryHistory", () => ({
  historyList: vi.fn(),
  historyClear: vi.fn(),
  historySetPinned: vi.fn(),
  historyRecord: vi.fn(),
  SQL_HISTORY_LIMIT: 100,
}));

// #2039: the dialog reads the `historyMax` preference, whose store
// touches localStorage at load — stub it like the other component tests.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};

const ENTRIES: SqlHistoryEntry[] = [
  {
    id: 2,
    connection_id: "conn1",
    sql_text: "SELECT 2",
    recorded_at: "2026-12-15T10:00:00.000000Z",
    pinned: true,
  },
  {
    id: 1,
    connection_id: "conn1",
    sql_text: "SELECT 1\n  FROM t",
    recorded_at: "2026-12-14T09:30:00.000000Z",
    pinned: false,
  },
];

function mountDialog(currentSql = "") {
  return mount(SqlQueryHistoryDialog, {
    props: { open: true, connectionId: "conn1", currentSql },
    attachTo: document.body,
  });
}

function mockClipboard() {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  return writeText;
}

describe("SqlQueryHistoryDialog (#2081)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(historyList).mockResolvedValue(ENTRIES.map((e) => ({ ...e })));
    vi.mocked(historySetPinned).mockResolvedValue(undefined);
    vi.mocked(historyClear).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads the connection's rows — favorites section first", async () => {
    const w = mountDialog();
    await flushPromises();
    // #2039: the `historyMax` preference (default 200) bounds the list.
    expect(historyList).toHaveBeenCalledWith("conn1", 200);
    expect(w.get("[data-testid='history-favorites']").text()).toContain(
      "SELECT 2",
    );
    expect(w.get("[data-testid='history-recent']").text()).toContain(
      "SELECT 1",
    );
    // One-line preview (the Flutter `previewSqlOneLine` parity): the
    // newline collapses in the rendered row.
    expect(w.get("[data-testid='history-recent']").text()).toContain(
      "SELECT 1 FROM t",
    );
  });

  it("a row click emits select with the entry's SQL", async () => {
    const w = mountDialog();
    await flushPromises();
    await w.findAll("[data-testid='history-row']")[1]!.trigger("click");
    expect(w.emitted("select")?.[0]).toEqual(["SELECT 1\n  FROM t"]);
  });

  it("the pin star toggles the entry and reloads", async () => {
    const w = mountDialog();
    await flushPromises();
    await w.findAll("[data-testid='history-pin']")[1]!.trigger("click");
    expect(historySetPinned).toHaveBeenCalledWith(1, true);
    expect(historyList).toHaveBeenCalledTimes(2);
  });

  it("Clear asks the shared confirm and wipes the bucket", async () => {
    // First load shows rows; the post-clear reload reads empty.
    vi.mocked(historyList)
      .mockResolvedValueOnce(ENTRIES.map((e) => ({ ...e })))
      .mockResolvedValue([]);
    const w = mountDialog();
    await flushPromises();
    const confirmSpy = vi
      .spyOn(useConfirmStore(), "confirm")
      .mockResolvedValue(true);
    await w.get("[data-testid='history-clear']").trigger("click");
    await flushPromises(); // confirm → clear → reload chain
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(historyClear).toHaveBeenCalledWith("conn1");
    expect(w.find("[data-testid='history-empty']").exists()).toBe(true);
  });

  it("Clear cancelled leaves the rows", async () => {
    vi.spyOn(useConfirmStore(), "confirm").mockResolvedValue(false);
    const w = mountDialog();
    await flushPromises();
    await w.get("[data-testid='history-clear']").trigger("click");
    expect(historyClear).not.toHaveBeenCalled();
    expect(w.find("[data-testid='history-recent']").exists()).toBe(true);
  });

  /// #2542: one Escape must pop only the topmost layer — while the shared
  /// Clear confirm is open, Escape cancels the confirm and the dialog stays.
  it("Escape with the Clear confirm open pops the confirm, not the dialog", async () => {
    const w = mountDialog();
    await flushPromises();
    const store = useConfirmStore();
    await w.get("[data-testid='history-clear']").trigger("click");
    // The real confirm store request is open (no spy — the seam is the
    // store's own `request` field).
    expect(store.request).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    // The dialog did NOT consume the press — the confirm layer (App-level
    // ConfirmDialog) owns it, so the request stays open and the dialog stays.
    expect(store.request).not.toBeNull();
    expect(w.emitted("close")).toBeUndefined();
    expect(w.find("[data-testid='history-recent']").exists()).toBe(true);
    expect(historyClear).not.toHaveBeenCalled();
    // The confirm layer settles itself; a second Escape then closes the
    // dialog normally.
    store.settle(false);
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(w.emitted("close")).toHaveLength(1);
  });

  it("an empty connection shows the empty state", async () => {
    vi.mocked(historyList).mockResolvedValue([]);
    const w = mountDialog();
    await flushPromises();
    expect(w.find("[data-testid='history-empty']").exists()).toBe(true);
  });
});

describe("SqlQueryHistoryDialog overwrite confirm (#2510)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(historyList).mockResolvedValue(ENTRIES.map((e) => ({ ...e })));
    vi.mocked(historySetPinned).mockResolvedValue(undefined);
    vi.mocked(historyClear).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The recent row (SELECT 1) with a differing non-empty editor armed. */
  async function mountArmed() {
    const w = mountDialog("-- draft");
    await flushPromises();
    await w.findAll("[data-testid='history-row']")[1]!.trigger("click");
    await flushPromises();
    return w;
  }

  it("a differing non-empty editor asks Replace / Copy / Open in New Tab", async () => {
    const w = await mountArmed();
    // No silent overwrite: select waits for the confirm's action.
    expect(w.emitted("select")).toBeUndefined();
    const card = w.get("[data-testid='history-replace-confirm']");
    expect(card.text()).toContain("Replace editor content?");
    for (const id of ["replace-cancel", "replace-copy", "replace-newtab", "replace-accept"]) {
      expect(card.find(`[data-testid='${id}']`).exists()).toBe(true);
    }
  });

  it("empty or identical editor text applies directly", async () => {
    const empty = mountDialog();
    await flushPromises();
    await empty.findAll("[data-testid='history-row']")[1]!.trigger("click");
    expect(empty.emitted("select")?.[0]).toEqual(["SELECT 1\n  FROM t"]);
    expect(empty.find("[data-testid='history-replace-confirm']").exists()).toBe(false);

    const same = mountDialog("  SELECT 1\n  FROM t ");
    await flushPromises();
    await same.findAll("[data-testid='history-row']")[1]!.trigger("click");
    expect(same.emitted("select")?.[0]).toEqual(["SELECT 1\n  FROM t"]);
    expect(same.find("[data-testid='history-replace-confirm']").exists()).toBe(false);
  });

  it("Replace emits select and closes the dialog", async () => {
    const w = await mountArmed();
    await w.get("[data-testid='replace-accept']").trigger("click");
    expect(w.emitted("select")?.[0]).toEqual(["SELECT 1\n  FROM t"]);
    expect(w.emitted("close")).toHaveLength(1);
    expect(w.find("[data-testid='history-replace-confirm']").exists()).toBe(false);
  });

  it("confirm's Copy to Clipboard copies, toasts, and keeps the list open", async () => {
    const writeText = mockClipboard();
    const w = await mountArmed();
    await w.get("[data-testid='replace-copy']").trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith("SELECT 1\n  FROM t");
    expect(w.get("[data-testid='history-toast']").text()).toBe(
      "Query copied to clipboard",
    );
    // The confirm closes, the history list stays (no close/select).
    expect(w.find("[data-testid='history-replace-confirm']").exists()).toBe(false);
    expect(w.emitted("close")).toBeUndefined();
    expect(w.emitted("select")).toBeUndefined();
  });

  it("confirm's Open in New Tab emits openInNewTab and closes", async () => {
    const w = await mountArmed();
    await w.get("[data-testid='replace-newtab']").trigger("click");
    expect(w.emitted("openInNewTab")?.[0]).toEqual(["SELECT 1\n  FROM t"]);
    expect(w.emitted("close")).toHaveLength(1);
  });

  it("Cancel and Escape dismiss the confirm without emitting", async () => {
    const w = await mountArmed();
    await w.get("[data-testid='replace-cancel']").trigger("click");
    expect(w.find("[data-testid='history-replace-confirm']").exists()).toBe(false);
    expect(w.emitted("select")).toBeUndefined();

    await w.findAll("[data-testid='history-row']")[1]!.trigger("click");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    // Escape pops the confirm first; the dialog itself stays open.
    expect(w.find("[data-testid='history-replace-confirm']").exists()).toBe(false);
    expect(w.emitted("close")).toBeUndefined();
  });

  it("a per-row copy icon copies the SQL and shows the success toast", async () => {
    const writeText = mockClipboard();
    const w = mountDialog();
    await flushPromises();
    await w.findAll("[data-testid='history-copy']")[1]!.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith("SELECT 1\n  FROM t");
    expect(w.get("[data-testid='history-toast']").text()).toBe(
      "Query copied to clipboard",
    );
    // Copy is not a selection — the list stays.
    expect(w.emitted("select")).toBeUndefined();
    expect(w.emitted("close")).toBeUndefined();
  });

  /// #2552: a denied clipboard permission is a named voice (the
  /// ConfirmDialog/DdlDialog parity of #2471/#2533), not an unhandled
  /// rejection over a dead Copy button.
  it("a clipboard rejection names the voice and keeps the dialog open", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const w = mountDialog();
    await flushPromises();
    await w.findAll("[data-testid='history-copy']")[1]!.trigger("click");
    await flushPromises();
    // No success toast; the dialog stays open with the named voice.
    expect(w.find("[data-testid='history-toast']").exists()).toBe(false);
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
    expect(w.find("[data-testid='history-recent']").exists()).toBe(true);
  });

  it("a per-row open-in-new-tab icon emits openInNewTab with the SQL", async () => {
    const w = mountDialog();
    await flushPromises();
    await w.findAll("[data-testid='history-newtab']")[0]!.trigger("click");
    expect(w.emitted("openInNewTab")?.[0]).toEqual(["SELECT 2"]);
    expect(w.emitted("close")).toHaveLength(1);
  });
});