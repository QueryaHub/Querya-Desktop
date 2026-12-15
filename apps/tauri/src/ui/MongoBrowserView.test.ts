//! #2090: the document explorer — the three view modes over find results,
//! skip/limit pagination and the insert/edit/delete round trip, driven
//! through the real component over a mocked invoke layer.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VueWrapper } from "@vue/test-utils";
import {
  mongoCollectionStats,
  mongoCountDocuments,
  mongoCreateCollection,
  mongoCreateIndex,
  mongoDeleteDocument,
  mongoDropCollection,
  mongoDropIndex,
  mongoExecuteMql,
  mongoFind,
  mongoInsertDocument,
  mongoListCollections,
  mongoListDatabases,
  mongoListIndexes,
  mongoReplaceDocument,
} from "../api/mongo";
import MongoBrowserView from "./MongoBrowserView.vue";
import { sshTunnelList } from "../api/sshTunnel";
import { useConnectionsStore } from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import type { MongoFindResult, MongoIndexInfo } from "../api/mongo";

// The node test env has no localStorage and no matchMedia — the
// SqlEditor.test.ts / RedisCliConsole.test.ts precedents supply both
// stubs (#2091: the console's history slot and the editor's theme probe
// ride them).
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};
if (typeof window.matchMedia !== "function") {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

/* #2577: the liveness probe — only sshTunnelList is stubbed for the
   connections store's tunnel-death check. */
vi.mock("../api/sshTunnel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/sshTunnel")>()),
  sshTunnelList: vi.fn(),
}));

vi.mock("../api/mongo", () => ({
  mongoFind: vi.fn(),
  mongoCountDocuments: vi.fn(),
  mongoInsertDocument: vi.fn(),
  mongoReplaceDocument: vi.fn(),
  mongoDeleteDocument: vi.fn(),
  mongoListDatabases: vi.fn(),
  mongoListCollections: vi.fn(),
  mongoCollectionStats: vi.fn(),
  mongoCreateCollection: vi.fn(),
  mongoDropCollection: vi.fn(),
  mongoDropIndex: vi.fn(),
  mongoExecuteMql: vi.fn(),
  mongoListIndexes: vi.fn(),
  mongoCreateIndex: vi.fn(),
}));

/** #2092: the seeded `users` indexes as the server reports them. */
const SEEDED_INDEXES: MongoIndexInfo[] = [
  {
    name: "_id_",
    keys: [["_id", "1"]],
    isPrimary: true,
    unique: false,
    sparse: false,
    expireAfterSeconds: null,
    sizeBytes: 4096,
  },
  {
    name: "email_1",
    keys: [["email", "1"]],
    isPrimary: false,
    unique: true,
    sparse: false,
    expireAfterSeconds: null,
    sizeBytes: 1536,
  },
];

/** The seeded `types_showcase` document as relaxed Extended JSON — the wire
 * carries the TEXT the server wrote (#2090), so the fixture is that text. */
const TYPED_DOC = {
  _id: { $oid: "507f1f77bcf86cd799439011" },
  title: "Rich BSON Document 1",
  col_decimal: { $numberDecimal: "12345678901234.5678" },
  col_binary: { $binary: { base64: "3q2+7w==", subType: "00" } },
  col_regex: { $regularExpression: { pattern: "^querya", options: "i" } },
  col_date: { $date: "2026-08-26T10:30:00Z" },
};

function findResult(
  docs: Record<string, unknown>[],
  truncated = false,
): MongoFindResult {
  return { documents: docs.map((doc) => JSON.stringify(doc)), truncated };
}

/** The live wrapper — every test unmounts it, so a stale watcher cannot
 * leak its finds into the next test's call counts. */
let current: VueWrapper | null = null;

async function mountBrowser() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const nav = useShellNavStore();
  nav.selectedConnectionId = "c1";
  const conns = useConnectionsStore();
  conns.byId.set("c1", {
    id: "c1",
    name: "local mongo",
    driver: "mongo",
    host: "127.0.0.1",
    port: 27017,
    database: "querya",
  });

  vi.mocked(mongoListDatabases).mockResolvedValue(["querya", "admin"]);
  vi.mocked(mongoListCollections).mockResolvedValue(["types_showcase", "users"]);
  const wrapper = mount(MongoBrowserView, {
    attachTo: document.body,
    global: { plugins: [pinia] },
  });
  current = wrapper;
  await flushPromises();
  return wrapper;
}

async function openCollection(wrapper: Awaited<ReturnType<typeof mountBrowser>>) {
  await wrapper.get("[data-testid='mongo-coll-types_showcase']").trigger("click");
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(mongoFind).mockResolvedValue(findResult([TYPED_DOC]));
  vi.mocked(mongoCountDocuments).mockResolvedValue(1);
  vi.mocked(mongoInsertDocument).mockResolvedValue(
    '{"$oid":"507f1f77bcf86cd799439099"}',
  );
  vi.mocked(mongoReplaceDocument).mockResolvedValue(1);
  vi.mocked(mongoDeleteDocument).mockResolvedValue(1);
  vi.mocked(mongoCollectionStats).mockResolvedValue([
    { name: "types_showcase", count: 7, size: 2048 },
    { name: "users", count: 100, size: null },
  ]);
  vi.mocked(mongoCreateCollection).mockResolvedValue(undefined);
  vi.mocked(mongoDropCollection).mockResolvedValue(undefined);
  vi.mocked(mongoListIndexes).mockResolvedValue(SEEDED_INDEXES);
  vi.mocked(mongoCreateIndex).mockResolvedValue("score_1");
  vi.mocked(mongoDropIndex).mockResolvedValue(undefined);
});

afterEach(() => {
  current?.unmount();
  current = null;
  document.body.innerHTML = "";
});

describe("view modes (#2090)", () => {
  it("renders typed cells in the table view", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    const table = wrapper.get("[data-testid='mongo-documents-table']");
    expect(table.text()).toContain("507f1f77bcf86cd799439011");
    expect(table.text()).toContain("12345678901234.5678");
    expect(table.text()).toContain("Binary(0xdeadbeef)");
    expect(table.text()).toContain("/^querya/i");
    expect(table.text()).toContain("2026-08-26T10:30:00Z");
    // `_id` leads the column order.
    expect(table.get("[data-testid='mongo-col-_id']")).toBeTruthy();
  });

  it("selects a row by keyboard, not only by click", async () => {
    vi.mocked(mongoFind).mockResolvedValue(
      findResult([{ a: 1 }, { a: 2 }, { a: 3 }]),
    );
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    const row = wrapper.get("[data-testid='mongo-row-1']");
    expect(row.attributes("tabindex")).toBe("0");
    await row.trigger("keydown", { key: "Enter" });
    expect(wrapper.get("[data-testid='mongo-table-rowbar']").text()).toContain(
      "Row 2 selected",
    );
  });

  it("switches to the tree view and shows a type chip per leaf", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    const treeMode = wrapper
      .findAll("[data-testid='mongo-view-modes'] button")
      .find((b) => b.text() === "Tree");
    await treeMode!.trigger("click");
    await flushPromises();

    const tree = wrapper.get("[data-testid='mongo-tree']");
    // The ObjectId leaf keeps its type, with the `oid` chip next to it.
    expect(tree.text()).toContain("507f1f77bcf86cd799439011");
    expect(tree.text()).toContain("oid");
    expect(tree.text()).toContain("dec");
  });

  it("switches to the JSON view with the Extended JSON of the page", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    const jsonMode = wrapper
      .findAll("[data-testid='mongo-view-modes'] button")
      .find((b) => b.text() === "JSON");
    await jsonMode!.trigger("click");
    await flushPromises();

    const pre = wrapper.get("[data-testid='mongo-documents']").text();
    expect(pre).toContain('"$oid": "507f1f77bcf86cd799439011"');
    expect(pre).toContain('"$numberDecimal": "12345678901234.5678"');
  });
});

describe("pagination (#2090)", () => {
  it("pages with skip/limit and reports the total from count_documents", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);
    expect(mongoFind).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ skip: 0, limit: 50 }),
    );
    expect(mongoCountDocuments).toHaveBeenCalledWith("c1", "querya", "types_showcase", null);

    // A full page keeps the Next button armed; the count turns it off.
    vi.mocked(mongoFind).mockResolvedValue(
      findResult([{ a: 1 }, { a: 2 }], true),
    );
    vi.mocked(mongoCountDocuments).mockResolvedValue(5);
    const limit = wrapper.get<HTMLInputElement>("[data-testid='mongo-limit']");
    await limit.setValue("2");
    await wrapper.get("[data-testid='mongo-find']").trigger("click");
    await flushPromises();

    expect(wrapper.get("[data-testid='mongo-page-indicator']").text()).toBe("1 / 3");
    expect(wrapper.get("[data-testid='mongo-prev-page']").attributes("disabled")).toBeDefined();

    await wrapper.get("[data-testid='mongo-next-page']").trigger("click");
    await flushPromises();
    expect(mongoFind).toHaveBeenLastCalledWith(
      "c1",
      expect.objectContaining({ skip: 2, limit: 2 }),
    );
    expect(wrapper.get("[data-testid='mongo-page-indicator']").text()).toBe("2 / 3");

    await wrapper.get("[data-testid='mongo-prev-page']").trigger("click");
    await flushPromises();
    expect(mongoFind).toHaveBeenLastCalledWith(
      "c1",
      expect.objectContaining({ skip: 0, limit: 2 }),
    );
  });

  it("a filter resets to the first page", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper
      .get<HTMLInputElement>("[data-testid='mongo-filter']")
      .setValue('{"role":"admin"}');
    await wrapper.get("[data-testid='mongo-find']").trigger("click");
    await flushPromises();

    expect(mongoFind).toHaveBeenLastCalledWith(
      "c1",
      expect.objectContaining({ filterJson: '{"role":"admin"}', skip: 0 }),
    );
    expect(mongoCountDocuments).toHaveBeenLastCalledWith(
      "c1",
      "querya",
      "types_showcase",
      '{"role":"admin"}',
    );
  });
});

describe("document CRUD (#2090)", () => {
  it("inserts a document from the dialog", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper.get("[data-testid='mongo-add-document']").trigger("click");
    const dialog = wrapper.get("[data-testid='mongo-document-dialog']");
    const area = dialog.get<HTMLTextAreaElement>("[data-testid='mongo-document-text']");
    await area.setValue('{"name":"draft","tags":["a"]}');
    await dialog.get("form").trigger("submit");
    await flushPromises();

    expect(mongoInsertDocument).toHaveBeenCalledWith(
      "c1",
      "querya",
      "types_showcase",
      '{"name":"draft","tags":["a"]}',
    );
    // The save re-runs the find, so the new document lands on screen.
    expect(mongoFind).toHaveBeenCalledTimes(2);
  });

  it("rejects a document that is not an object", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper.get("[data-testid='mongo-add-document']").trigger("click");
    const dialog = wrapper.get("[data-testid='mongo-document-dialog']");
    await dialog
      .get<HTMLTextAreaElement>("[data-testid='mongo-document-text']")
      .setValue("[1,2]");
    await dialog.get("form").trigger("submit");

    expect(wrapper.get("[data-testid='mongo-document-error']").text()).toContain(
      "must be an object",
    );
    expect(mongoInsertDocument).not.toHaveBeenCalled();
  });

  it("edits the selected row with a whole-document replace", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper.get("[data-testid='mongo-row-0']").trigger("click");
    await wrapper.get("[data-testid='mongo-table-edit']").trigger("click");

    const dialog = wrapper.get("[data-testid='mongo-document-dialog']");
    const area = dialog.get<HTMLTextAreaElement>("[data-testid='mongo-document-text']");
    // The editor pre-fills the document's own Extended JSON, verbatim.
    expect(area.element.value).toContain('{"_id":{"$oid":"507f1f77bcf86cd799439011"}');
    await area.setValue('{"title":"edited"}');
    await dialog.get("form").trigger("submit");
    await flushPromises();

    expect(mongoReplaceDocument).toHaveBeenCalledWith(
      "c1",
      "querya",
      "types_showcase",
      '{"title":"edited"}',
      '{"_id":{"$oid":"507f1f77bcf86cd799439011"}}',
    );
  });

  it("pre-fills the editor with the server's Extended JSON, verbatim", async () => {
    // A long past 2^53 and an int64 must survive the edit round trip — the
    // editor edits the server's own text, not a JS round-trip of it.
    const long = '{"_id":{"$oid":"507f1f77bcf86cd799439011"},"n":{"$numberLong":"9223372036854775807"}}';
    vi.mocked(mongoFind).mockResolvedValue({ documents: [long], truncated: false });
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper.get("[data-testid='mongo-row-0']").trigger("click");
    await wrapper.get("[data-testid='mongo-table-edit']").trigger("click");
    const area = wrapper.get<HTMLTextAreaElement>(
      "[data-testid='mongo-document-text']",
    );
    expect(area.element.value).toBe(long);
  });

  it("keeps the dialog open, with the error, when the write fails", async () => {
    vi.mocked(mongoInsertDocument).mockRejectedValue(new Error("write concern failed"));
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper.get("[data-testid='mongo-add-document']").trigger("click");
    const dialog = wrapper.get("[data-testid='mongo-document-dialog']");
    await dialog
      .get<HTMLTextAreaElement>("[data-testid='mongo-document-text']")
      .setValue('{"name":"draft"}');
    await dialog.get("form").trigger("submit");
    await flushPromises();

    expect(wrapper.get("[data-testid='mongo-document-error']").text()).toContain(
      "write concern failed",
    );
    // The typed text survives for a corrected retry.
    expect(
      dialog.get<HTMLTextAreaElement>("[data-testid='mongo-document-text']")
        .element.value,
    ).toBe('{"name":"draft"}');
  });

  it("offers no Edit/Delete for a document without an _id", async () => {
    vi.mocked(mongoFind).mockResolvedValue(
      findResult([{ name: "orphan" }]),
    );
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper.get("[data-testid='mongo-row-0']").trigger("click");
    expect(wrapper.get("[data-testid='mongo-table-rowbar']").text()).toContain(
      "No `_id`",
    );
    expect(wrapper.find("[data-testid='mongo-table-edit']").exists()).toBe(false);
  });

  it("reports a write that matched nothing", async () => {
    // The document was deleted while the editor was open — the 0 must not
    // read as a successful save.
    vi.mocked(mongoReplaceDocument).mockResolvedValue(0);
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper.get("[data-testid='mongo-row-0']").trigger("click");
    await wrapper.get("[data-testid='mongo-table-edit']").trigger("click");
    const dialog = wrapper.get("[data-testid='mongo-document-dialog']");
    await dialog.get("form").trigger("submit");
    await flushPromises();

    expect(wrapper.get("[data-testid='mongo-document-error']").text()).toContain(
      "No document matched",
    );
    // The dialog stays open for a corrected retry.
    expect(wrapper.find("[data-testid='mongo-document-dialog']").exists()).toBe(
      true,
    );
  });

  it("deletes after the confirm dialog", async () => {
    vi.useFakeTimers();
    const wrapper = await mountBrowser();
    await openCollection(wrapper);

    await wrapper.get("[data-testid='mongo-row-0']").trigger("click");
    await wrapper.get("[data-testid='mongo-table-delete']").trigger("click");

    const confirm = wrapper.get("[data-testid='confirm-dialog']");
    expect(confirm.get("[data-testid='confirm-preview']").text()).toBe(
      "db.types_showcase.deleteOne({ _id: 507f1f77bcf86cd799439011 })",
    );
    // The destructive button arms after the 3s hold.
    vi.advanceTimersByTime(3000);
    await flushPromises();
    await confirm.get("[data-testid='confirm-accept']").trigger("click");
    await flushPromises();

    expect(mongoDeleteDocument).toHaveBeenCalledWith(
      "c1",
      "querya",
      "types_showcase",
      '{"_id":{"$oid":"507f1f77bcf86cd799439011"}}',
    );
    vi.useRealTimers();
  });
});
describe("MQL console (#2091)", () => {
  /** The console is an async component — warm its module the way the
   * app's first toggle pays for once, then drain the resolve turns. */
  async function settleConsole() {
    await import("./mongo/MongoMqlConsole.vue");
    for (let i = 0; i < 8; i++) {
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  it("the toolbar toggle swaps the document view for the console", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);
    await wrapper.get("[data-testid='mongo-console-toggle']").trigger("click");
    await settleConsole();

    // The async console resolves and mounts with the explorer's selection
    // as its starter statement's target.
    expect(wrapper.find("[data-testid='mongo-mql-host']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='mongo-mql-console']").exists()).toBe(true);
    // The explorer toolbar is gone while the console is open…
    expect(wrapper.find("[data-testid='mongo-filter']").exists()).toBe(false);

    await wrapper.get("[data-testid='mongo-mql-close']").trigger("click");
    await settleConsole();
    // …and back when it closes.
    expect(wrapper.find("[data-testid='mongo-filter']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='mongo-mql-host']").exists()).toBe(false);
  });

  it("running the console executes the starter statement over the selection", async () => {
    vi.mocked(mongoExecuteMql).mockResolvedValue({
      documents: ['{"_id":{"$oid":"507f1f77bcf86cd799439011"},"name":"a"}'],
      summary: "Fetched 1 documents",
      isMutation: false,
      elapsedMs: 4,
    });
    const wrapper = await mountBrowser();
    await openCollection(wrapper);
    await wrapper.get("[data-testid='mongo-console-toggle']").trigger("click");
    await settleConsole();

    await wrapper.get("[data-testid='mongo-mql-run']").trigger("click");
    await flushPromises();
    expect(mongoExecuteMql).toHaveBeenCalledWith(
      "c1",
      "querya",
      "types_showcase",
      expect.objectContaining({ method: "find", collection: "types_showcase" }),
    );
    expect(wrapper.get("[data-testid='mongo-mql-summary']").text()).toBe(
      "Fetched 1 documents",
    );
    expect(wrapper.get("[data-testid='mongo-mql-elapsed']").text()).toBe("4 ms");
  });
});

describe("connection switch race (#2461)", () => {
  /** Two mongo connections whose database lists resolve on command —
   * the gates let the test resolve the slow one AFTER the fast one. */
  async function mountTwoConnections() {
    const pinia = createPinia();
    setActivePinia(pinia);
    const nav = useShellNavStore();
    nav.selectedConnectionId = "slowA";
    const conns = useConnectionsStore();
    conns.byId.set("slowA", {
      id: "slowA",
      name: "mongo A",
      driver: "mongo",
      host: "a",
      port: 27017,
      database: "dbA",
    });
    conns.byId.set("fastB", {
      id: "fastB",
      name: "mongo B",
      driver: "mongo",
      host: "b",
      port: 27017,
      database: "dbB",
    });
    const gates = new Map<
      string,
      { resolve: (names: string[]) => void; reject: (err: unknown) => void }
    >();
    vi.mocked(mongoListDatabases).mockImplementation(
      (id: string) =>
        new Promise<string[]>((resolve, reject) => {
          gates.set(id, { resolve, reject });
        }),
    );
    vi.mocked(mongoListCollections).mockResolvedValue(["collA", "collB"]);
    const wrapper = mount(MongoBrowserView, {
      attachTo: document.body,
      global: { plugins: [pinia] },
    });
    current = wrapper;
    await flushPromises();
    return { wrapper, nav, gates };
  }

  it("a slow connection's database list never paints over the newer one", async () => {
    const { wrapper, nav, gates } = await mountTwoConnections();
    // slowA's list call is in flight…
    expect(gates.has("slowA")).toBe(true);

    // …and the user switches to fastB, whose list resolves first.
    nav.selectedConnectionId = "fastB";
    await flushPromises();
    gates.get("fastB")!.resolve(["dbB", "admin"]);
    await flushPromises();

    // fastB's databases render and its collections load under fastB.
    expect(mongoListCollections).toHaveBeenCalledWith("fastB", "dbB");

    // Now slowA resolves late — the straggler must be dropped: no A
    // databases under B's connect, and no collections call for A.
    gates.get("slowA")!.resolve(["dbA"]);
    await flushPromises();
    const dbOptions = wrapper
      .findAll("[data-testid='mongo-db-select'] option")
      .map((o) => o.text());
    expect(dbOptions).toContain("dbB");
    expect(dbOptions).not.toContain("dbA");
    expect(mongoListCollections).not.toHaveBeenCalledWith(
      "slowA",
      expect.anything(),
    );
  });

  it("a stale failure does not paint over the newer connection's success", async () => {
    const { nav, gates, wrapper } = await mountTwoConnections();
    nav.selectedConnectionId = "fastB";
    await flushPromises();
    gates.get("fastB")!.resolve(["dbB"]);
    await flushPromises();
    expect(wrapper.find("[data-testid='mongo-error']").exists()).toBe(false);

    // slowA fails after fastB succeeded — the error belongs to nobody.
    gates.get("slowA")!.reject(new Error("A timed out"));
    await flushPromises();
    expect(wrapper.find("[data-testid='mongo-error']").exists()).toBe(false);
  });

  it("a switch to a non-mongo connection drops the in-flight mongo list", async () => {
    const { wrapper, nav, gates } = await mountTwoConnections();
    expect(gates.has("slowA")).toBe(true);

    // The postgres row hits loadDatabases' early return — it still
    // supersedes the run in flight (the token bumps BEFORE the guard).
    const conns = useConnectionsStore();
    conns.byId.set("pgX", {
      id: "pgX",
      name: "pg",
      driver: "postgres",
      host: "p",
      port: 5432,
      database: "postgres",
      user: "u",
    });
    nav.selectedConnectionId = "pgX";
    await flushPromises();

    gates.get("slowA")!.resolve(["dbA"]);
    await flushPromises();
    // The straggler is dropped: pgX's early return bumped dbGen, so the
    // in-flight slowA list never paints dbA (and never calls loadCollections).
    const dbSelect = wrapper.get<HTMLSelectElement>(
      "[data-testid='mongo-db-select']",
    );
    expect(dbSelect.element.options.length).toBe(0);
    expect(wrapper.get("[data-testid='mongo-collection-list']").text()).toBe("");
    // The busy flag the dropped run left behind is cleared, not stuck:
    // loadingDbs=false means the select's only disabled reason is the
    // empty list, which the pgX early return guarantees.
    expect(dbSelect.attributes("disabled")).toBeDefined();
  });

  it("a collections list in flight when the connection switches never paints", async () => {
    const { wrapper, nav, gates } = await mountTwoConnections();
    // slowA's databases resolve first — its collections list goes in
    // flight under slowA.
    const collResolvers: Array<(names: string[]) => void> = [];
    vi.mocked(mongoListCollections).mockImplementation(
      () =>
        new Promise<string[]>((resolve) => {
          collResolvers.push(resolve);
        }),
    );
    gates.get("slowA")!.resolve(["dbA"]);
    await flushPromises();
    expect(mongoListCollections).toHaveBeenCalledWith("slowA", "dbA");

    // Switch while the list is pending; fastB's own databases stay in
    // flight, so collGen is NOT bumped — only the id check can drop the
    // straggler.
    nav.selectedConnectionId = "fastB";
    await flushPromises();
    collResolvers[0]!(["collA"]);
    await flushPromises();
    expect(wrapper.get("[data-testid='mongo-collection-list']").text()).toBe("");
  });

  it("a stale collection list never paints over the newer database", async () => {
    const { wrapper, nav, gates } = await mountTwoConnections();
    nav.selectedConnectionId = "fastB";
    await flushPromises();
    gates.get("fastB")!.resolve(["dbB", "admin"]);
    await flushPromises();
    expect(mongoListCollections).toHaveBeenCalledWith("fastB", "dbB");

    // Two collection loads race: a database switch leaves the first list
    // in flight, the refresh fires a second one, and the stale answer
    // resolves last.
    const lists: Array<(names: string[]) => void> = [];
    vi.mocked(mongoListCollections).mockImplementation(
      () =>
        new Promise<string[]>((resolve) => {
          lists.push(resolve);
        }),
    );
    const dbSelect = wrapper.get<HTMLSelectElement>(
      "[data-testid='mongo-db-select']",
    );
    await dbSelect.setValue("admin");
    await wrapper
      .get("[data-testid='mongo-refresh-collections']")
      .trigger("click");
    await flushPromises();
    expect(lists.length).toBe(2);
    lists[1]!(["fresh"]);
    await flushPromises();
    lists[0]!(["stale"]);
    await flushPromises();

    const tree = wrapper.get("[data-testid='mongo-collection-list']").text();
    expect(tree).toContain("fresh");
    expect(tree).not.toContain("stale");
  });
});

describe("collection tree with counts (#2092)", () => {
  it("shows the doc count per collection from collStats", async () => {
    const wrapper = await mountBrowser();
    expect(mongoCollectionStats).toHaveBeenCalledWith("c1", "querya");
    expect(wrapper.get("[data-testid='mongo-coll-count-types_showcase']").text()).toBe("7");
    expect(wrapper.get("[data-testid='mongo-coll-count-users']").text()).toBe("100");
  });

  it("refreshes the collection list on demand", async () => {
    const wrapper = await mountBrowser();
    expect(mongoListCollections).toHaveBeenCalledTimes(1);
    await wrapper.get("[data-testid='mongo-refresh-collections']").trigger("click");
    await flushPromises();
    expect(mongoListCollections).toHaveBeenCalledTimes(2);
  });

  it("creates a collection from the tree's input row", async () => {
    const wrapper = await mountBrowser();
    await wrapper
      .get<HTMLInputElement>("[data-testid='mongo-new-collection']")
      .setValue("staging");
    await wrapper.get("[data-testid='mongo-create-collection']").trigger("click");
    await flushPromises();

    expect(mongoCreateCollection).toHaveBeenCalledWith("c1", "querya", "staging");
    // The create reloads the tree, so the new collection can appear.
    expect(mongoListCollections).toHaveBeenCalledTimes(2);
    expect(
      wrapper.get<HTMLInputElement>("[data-testid='mongo-new-collection']").element.value,
    ).toBe("");
  });

  it("drops a collection after the shared confirm", async () => {
    vi.useFakeTimers();
    const wrapper = await mountBrowser();

    await wrapper.get("[data-testid='mongo-coll-drop-users']").trigger("click");
    const confirm = wrapper.get("[data-testid='confirm-dialog']");
    expect(confirm.text()).toContain("Drop Collection");
    expect(confirm.get("[data-testid='confirm-preview']").text()).toBe("db.users.drop()");
    // The destructive button arms after the 3s hold.
    vi.advanceTimersByTime(3000);
    await flushPromises();
    await confirm.get("[data-testid='confirm-accept']").trigger("click");
    await flushPromises();

    expect(mongoDropCollection).toHaveBeenCalledWith("c1", "querya", "users");
    expect(mongoListCollections).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

describe("index manager (#2092)", () => {
  async function openIndexes(wrapper: Awaited<ReturnType<typeof mountBrowser>>) {
    const indexesMode = wrapper
      .findAll("[data-testid='mongo-view-modes'] button")
      .find((b) => b.text() === "Indexes");
    await indexesMode!.trigger("click");
    await flushPromises();
  }

  it("lists the collection's indexes with badges and keys", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);
    await openIndexes(wrapper);

    expect(mongoListIndexes).toHaveBeenCalledWith("c1", "querya", "types_showcase");
    const list = wrapper.get("[data-testid='mongo-index-list']");
    expect(list.text()).toContain("PRIMARY");
    expect(list.text()).toContain("UNIQUE");
    expect(list.text()).toContain("Keys: email: 1");
    expect(list.text()).toContain("1.5 KB");
    // The primary index carries no Drop action.
    expect(wrapper.find("[data-testid='mongo-index-drop-_id_']").exists()).toBe(false);
  });

  it("creates an index from the dialog", async () => {
    const wrapper = await mountBrowser();
    await openCollection(wrapper);
    await openIndexes(wrapper);

    await wrapper.get("[data-testid='mongo-index-create-open']").trigger("click");
    const dialog = wrapper.get("[data-testid='mongo-create-index-dialog']");
    await dialog
      .get<HTMLInputElement>("[data-testid='mongo-index-field-0']")
      .setValue("score");
    await dialog.get("form").trigger("submit");
    await flushPromises();

    expect(mongoCreateIndex).toHaveBeenCalledWith(
      "c1",
      "querya",
      "types_showcase",
      '{"score":1}',
      { name: null, unique: false, sparse: false, expireAfterSeconds: null },
    );
    // The list reloads so the new index shows up.
    expect(mongoListIndexes).toHaveBeenCalledTimes(2);
  });

  it("keeps the dialog open, with the error, when the write fails", async () => {
    vi.mocked(mongoCreateIndex).mockRejectedValue(new Error("already exists with a different key pattern"));
    const wrapper = await mountBrowser();
    await openCollection(wrapper);
    await openIndexes(wrapper);

    await wrapper.get("[data-testid='mongo-index-create-open']").trigger("click");
    const dialog = wrapper.get("[data-testid='mongo-create-index-dialog']");
    await dialog
      .get<HTMLInputElement>("[data-testid='mongo-index-field-0']")
      .setValue("score");
    await dialog.get("form").trigger("submit");
    await flushPromises();

    expect(wrapper.get("[data-testid='mongo-create-index-error']").text()).toContain(
      "already exists",
    );
    expect(wrapper.find("[data-testid='mongo-create-index-dialog']").exists()).toBe(true);
  });

  it("drops an index after the shared confirm", async () => {
    vi.useFakeTimers();
    const wrapper = await mountBrowser();
    await openCollection(wrapper);
    await openIndexes(wrapper);

    await wrapper.get("[data-testid='mongo-index-drop-email_1']").trigger("click");
    const confirm = wrapper.get("[data-testid='confirm-dialog']");
    expect(confirm.text()).toContain("Drop Index");
    expect(confirm.get("[data-testid='confirm-preview']").text()).toBe(
      'db.types_showcase.dropIndex("email_1")',
    );
    vi.advanceTimersByTime(3000);
    await flushPromises();
    await confirm.get("[data-testid='confirm-accept']").trigger("click");
    await flushPromises();

    expect(mongoDropIndex).toHaveBeenCalledWith("c1", "querya", "types_showcase", "email_1");
    vi.useRealTimers();
  });
});

/* #2577: the Mongo panel — a dead tunnel un-marks the row and replaces
   the opaque driver error. One representative per family; the sibling
   call-sites share the shape. */
describe("MongoBrowserView tunnel-death surfacing (#2577)", () => {
  it("a dead tunnel replaces the driver error and un-marks the row", async () => {
    const wrapper = await mountBrowser();
    const row = useConnectionsStore().byId.get("c1")!;
    row.connected = true;
    row.sshTunnelId = "t1";
    vi.mocked(sshTunnelList).mockResolvedValue([
      {
        id: "t1",
        localHost: "127.0.0.1",
        localPort: 54321,
        remoteHost: "db.example.com",
        remotePort: 5432,
        dead: true,
        error: "session closed",
      },
    ]);
    vi.mocked(mongoFind).mockRejectedValue(new Error("channel closed"));
    await openCollection(wrapper);
    expect(wrapper.get("[data-testid='mongo-error']").text()).toContain(
      "session closed",
    );
    expect(wrapper.text()).not.toContain("channel closed");
    expect(row.connected).toBe(false);
    expect(row.sshTunnelId).toBeNull();
  });
});
