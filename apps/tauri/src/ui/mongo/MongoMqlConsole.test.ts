//! #2091: the MQL console — statement execution over the mocked executor,
//! the error surface, the persisted history panel and the destructive
//! confirm through the shared #2104 store (RedisCliConsole.test.ts pattern).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mongoExecuteMql } from "../../api/mongo";
import { useConfirmStore } from "../../stores/confirm";
import MongoMqlConsole from "./MongoMqlConsole.vue";

vi.mock("../../api/mongo", () => ({
  mongoExecuteMql: vi.fn(),
}));

/** The CodeMirror editor stubbed — `SqlEditor.test.ts` owns the real one;
 * the console only needs a text in, a `run` out, and the statement back. */
vi.mock("../SqlEditor.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      name: "SqlEditorStub",
      props: { modelValue: String, disabled: Boolean },
      emits: ["update:modelValue", "run"],
      setup(_props, { emit }) {
        return () =>
          h("textarea", {
            "data-testid": "mql-editor-stub",
            value: _props.modelValue,
            onInput: (event: Event) =>
              emit("update:modelValue", (event.target as HTMLTextAreaElement).value),
            onKeydown: (event: KeyboardEvent) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                emit("run");
              }
            },
          });
      },
    }),
  };
});

// The history slot rides localStorage; jsdom ships one, the
// RedisCliConsole.test.ts precedent's in-memory stub is belt-and-braces
// (#2792).
const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});

async function mountConsole(defaultCollection: string | null = "users") {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(MongoMqlConsole, {
    props: {
      connectionId: "conn1",
      database: "querya",
      endpoint: "127.0.0.1:27017",
      defaultCollection,
    },
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

type ConsoleWrapper = Awaited<ReturnType<typeof mountConsole>>;

function editorOf(wrapper: ConsoleWrapper) {
  return wrapper.get<HTMLTextAreaElement>("[data-testid='mql-editor-stub']");
}

async function typeStatement(wrapper: ConsoleWrapper, text: string) {
  await editorOf(wrapper).setValue(text);
  await flushPromises();
}

async function clickRun(wrapper: ConsoleWrapper) {
  await wrapper.get("[data-testid='mongo-mql-run']").trigger("click");
  await flushPromises();
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(mongoExecuteMql).mockReset();
});

describe("MongoMqlConsole (#2091)", () => {
  it("opens with the starter statement (Flutter initState parity)", async () => {
    const withColl = await mountConsole("users");
    expect(editorOf(withColl).element.value).toBe("db.users.find({})");
    expect(
      withColl.get("[data-testid='mongo-mql-target']").text(),
    ).toContain("querya");
    await withColl.unmount();

    const without = await mountConsole(null);
    expect(editorOf(without).element.value).toBe(
      "db.runCommand({ ping: 1 })",
    );
  });

  it("runs a statement and shows the summary, elapsed and the grid", async () => {
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: ['{"_id":{"$oid":"507f1f77bcf86cd799439011"},"name":"a"}'],
      summary: "Fetched 1 documents",
      isMutation: false,
      elapsedMs: 3,
    });
    const wrapper = await mountConsole();
    await clickRun(wrapper);
    expect(mongoExecuteMql).toHaveBeenCalledWith(
      "conn1",
      "querya",
      "users",
      expect.objectContaining({ method: "find", collection: "users" }),
    );
    expect(wrapper.get("[data-testid='mongo-mql-summary']").text()).toBe(
      "Fetched 1 documents",
    );
    expect(wrapper.get("[data-testid='mongo-mql-elapsed']").text()).toBe("3 ms");
    expect(wrapper.text()).toContain("1 row");
    // The grid renders the parsed document.
    expect(wrapper.get("[data-testid='mongo-documents-table']").text()).toContain("a");
  });

  it("a malformed document rides as raw text, not a failed run (#2731)", async () => {
    // The console's twin of MongoBrowserView's guard: one unparseable
    // document used to throw into the run-error slot and drop the result.
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: [
        '{"_id":{"$oid":"507f1f77bcf86cd799439011"},"name":"a"}',
        '{"broken":',
      ],
      summary: "Fetched 2 documents",
      isMutation: false,
      elapsedMs: 3,
    });
    const wrapper = await mountConsole();
    await clickRun(wrapper);
    expect(wrapper.get("[data-testid='mongo-mql-summary']").text()).toBe(
      "Fetched 2 documents",
    );
    const table = wrapper.get("[data-testid='mongo-documents-table']").text();
    expect(table).toContain("a");
    expect(table).toContain('{"broken":');
  });

  it("Ctrl+Enter runs the statement", async () => {
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: [],
      summary: "Fetched 0 documents",
      isMutation: false,
      elapsedMs: 1,
    });
    const wrapper = await mountConsole();
    await editorOf(wrapper).trigger("keydown", { key: "Enter", ctrlKey: true });
    await flushPromises();
    expect(mongoExecuteMql).toHaveBeenCalledTimes(1);
  });

  it("the JSON toggle shows the documents as Extended JSON", async () => {
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: ['{"name":"a"}'],
      summary: "Fetched 1 documents",
      isMutation: false,
      elapsedMs: 1,
    });
    const wrapper = await mountConsole();
    await clickRun(wrapper);
    const buttons = wrapper.findAll("[data-testid='mongo-mql-view-modes'] button");
    await buttons[1]!.trigger("click");
    await flushPromises();
    expect(wrapper.get("[data-testid='mongo-mql-json']").text()).toContain(
      '"name": "a"',
    );
  });

  it("parse refusals surface verbatim and never reach the executor", async () => {
    const wrapper = await mountConsole();
    await typeStatement(wrapper, "users.");
    await clickRun(wrapper);
    expect(mongoExecuteMql).not.toHaveBeenCalled();
    expect(wrapper.get("[data-testid='mongo-mql-error']").text()).toBe(
      'No method called on collection "users"',
    );
  });

  it("an empty query refuses like Flutter", async () => {
    const wrapper = await mountConsole();
    await typeStatement(wrapper, "   ");
    await clickRun(wrapper);
    expect(wrapper.get("[data-testid='mongo-mql-error']").text()).toBe(
      "Query cannot be empty",
    );
  });

  it("driver failures surface through formatConnectionError", async () => {
    vi.mocked(mongoExecuteMql).mockRejectedValue(new Error("mongo: server died"));
    const wrapper = await mountConsole();
    await clickRun(wrapper);
    expect(wrapper.get("[data-testid='mongo-mql-error']").text()).toBe(
      "mongo: server died",
    );
  });

  it("a successful run persists the history slot and the panel restores it", async () => {
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: [],
      summary: "Count: 2",
      isMutation: false,
      elapsedMs: 1,
    });
    const wrapper = await mountConsole();
    await typeStatement(wrapper, "db.users.countDocuments({})");
    await clickRun(wrapper);
    expect(localStorage.getItem("mongo_mql_history_conn1_querya")).toBe(
      '["db.users.countDocuments({})"]',
    );

    await typeStatement(wrapper, "something else");
    await wrapper
      .get("[data-testid='mongo-mql-history-toggle']")
      .trigger("click");
    const items = wrapper.findAll("[data-testid='mongo-mql-history-item']");
    expect(items).toHaveLength(1);
    await items[0]!.trigger("click");
    await flushPromises();
    expect(editorOf(wrapper).element.value).toBe(
      "db.users.countDocuments({})",
    );
    expect(wrapper.find("[data-testid='mongo-mql-history']").exists()).toBe(false);
  });

  it("a failed run records no history", async () => {
    vi.mocked(mongoExecuteMql).mockRejectedValue(new Error("boom"));
    const wrapper = await mountConsole();
    await clickRun(wrapper);
    expect(localStorage.getItem("mongo_mql_history_conn1_querya")).toBeNull();
  });

  it("destructive statements confirm through the shared #2104 store", async () => {
    const wrapper = await mountConsole();
    const confirmSpy = vi
      .spyOn(useConfirmStore(), "confirm")
      .mockResolvedValue(false);
    await typeStatement(wrapper, "db.users.deleteMany({ role: 'admin' })");
    await clickRun(wrapper);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const request = confirmSpy.mock.calls[0]![0];
    expect(request.title).toBe("Destructive MQL statement");
    expect(request.message).toContain("deleteMany");
    expect(request.preview).toBe("db.users.deleteMany({ role: 'admin' })");
    expect(mongoExecuteMql).not.toHaveBeenCalled();
    expect(wrapper.get("[data-testid='mongo-mql-error']").text()).toBe(
      "(cancelled: operation aborted by user)",
    );

    // Confirmed, the statement runs.
    confirmSpy.mockResolvedValue(true);
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: [],
      summary: "Deleted 20 documents",
      isMutation: true,
      elapsedMs: 2,
    });
    await clickRun(wrapper);
    expect(mongoExecuteMql).toHaveBeenCalledWith(
      "conn1",
      "querya",
      "users",
      expect.objectContaining({ method: "deleteMany" }),
    );
    expect(wrapper.get("[data-testid='mongo-mql-summary']").text()).toBe(
      "Deleted 20 documents",
    );
  });

  it("reads statements are not confirmed", async () => {
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: [],
      summary: "Count: 0",
      isMutation: false,
      elapsedMs: 1,
    });
    const wrapper = await mountConsole();
    const confirmSpy = vi.spyOn(useConfirmStore(), "confirm");
    await typeStatement(wrapper, "db.users.find({})");
    await clickRun(wrapper);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("a writing runCommand confirms — the drop-bypass the security review found", async () => {
    const wrapper = await mountConsole();
    const confirmSpy = vi
      .spyOn(useConfirmStore(), "confirm")
      .mockResolvedValue(false);
    await typeStatement(wrapper, `db.runCommand({ drop: "users" })`);
    await clickRun(wrapper);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(mongoExecuteMql).not.toHaveBeenCalled();
    expect(wrapper.get("[data-testid='mongo-mql-error']").text()).toBe(
      "(cancelled: operation aborted by user)",
    );
  });

  it("a read-only runCommand and a plain aggregate do not confirm", async () => {
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: [],
      summary: "Command executed in 1ms",
      isMutation: false,
      elapsedMs: 1,
    });
    const wrapper = await mountConsole();
    const confirmSpy = vi.spyOn(useConfirmStore(), "confirm");
    await typeStatement(wrapper, "db.runCommand({ ping: 1 })");
    await clickRun(wrapper);
    await typeStatement(wrapper, "db.users.aggregate([{ $match: { a: 1 } }])");
    await clickRun(wrapper);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(mongoExecuteMql).toHaveBeenCalledTimes(2);
  });

  it("an aggregate ending in $out/$merge confirms", async () => {
    const wrapper = await mountConsole();
    const confirmSpy = vi
      .spyOn(useConfirmStore(), "confirm")
      .mockResolvedValue(false);
    await typeStatement(
      wrapper,
      `db.users.aggregate([{ $out: "users_backup" }])`,
    );
    await clickRun(wrapper);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(mongoExecuteMql).not.toHaveBeenCalled();
  });

  it("a legacy findAndModify runCommand confirms", async () => {
    const wrapper = await mountConsole();
    const confirmSpy = vi
      .spyOn(useConfirmStore(), "confirm")
      .mockResolvedValue(false);
    await typeStatement(
      wrapper,
      `db.runCommand({ findAndModify: "users", query: { a: 1 }, update: { $set: { b: 2 } } })`,
    );
    await clickRun(wrapper);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(mongoExecuteMql).not.toHaveBeenCalled();
  });

  it("a command-form aggregate with $out confirms", async () => {
    const wrapper = await mountConsole();
    const confirmSpy = vi
      .spyOn(useConfirmStore(), "confirm")
      .mockResolvedValue(false);
    await typeStatement(
      wrapper,
      `db.runCommand({ aggregate: "users", pipeline: [{ $out: "users_backup" }] })`,
    );
    await clickRun(wrapper);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(mongoExecuteMql).not.toHaveBeenCalled();
  });

  it("a bare pipeline runs against the default collection", async () => {
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: ['{"name":"a"}'],
      summary: "Pipeline returned 1 documents",
      isMutation: false,
      elapsedMs: 1,
    });
    const wrapper = await mountConsole("users");
    await typeStatement(wrapper, "[ { $match: { name: 'a' } } ]");
    await clickRun(wrapper);
    expect(mongoExecuteMql).toHaveBeenCalledWith(
      "conn1",
      "querya",
      "users",
      expect.objectContaining({
        method: "aggregate",
        collection: "users",
        pipeline: [{ $match: { name: "a" } }],
      }),
    );
  });
});
/* ── #2624: the DB-surface glass material gate ───────────────────── */
describe("MongoMqlConsole glass material (#2624)", () => {
  it("the console head rides the glass-bar material", async () => {
    const wrapper = await mountConsole();
    expect(wrapper.get(".mql-head").classes()).toContain("q-glass-bar");
    // The content-level row stays flat on the pane surface (#2624
    // review): chrome rides the material, content rows do not.
    expect(wrapper.get(".mql-toolbar").classes()).not.toContain("q-glass-bar");
  });
});
