//! #2081: the query history dialog — the Flutter
//! `sql_query_history_dialog` parity: rows list the connection's SQL (row
//! click inserts into the editor), the pin star is the favorites stretch,
//! and Clear goes through the shared confirm store (#2104).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SqlQueryHistoryDialog from "./SqlQueryHistoryDialog.vue";
import { useConfirmStore } from "../stores/confirm";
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

function mountDialog() {
  return mount(SqlQueryHistoryDialog, {
    props: { open: true, connectionId: "conn1" },
    attachTo: document.body,
  });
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
    expect(historyList).toHaveBeenCalledWith("conn1");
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

  it("an empty connection shows the empty state", async () => {
    vi.mocked(historyList).mockResolvedValue([]);
    const w = mountDialog();
    await flushPromises();
    expect(w.find("[data-testid='history-empty']").exists()).toBe(true);
  });
});