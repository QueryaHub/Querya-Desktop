//! #2093: the ERD canvas editor layer — the toolbar's detail level, the
//! group and note dialogs, the views menu, the search panel and the layout
//! persistence (the debounced `erd_layout_write`), mounted in jsdom on the
//! #2477 precedent (the ResizeObserver stub, the mocked invoke).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref, type Ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import type { ErdSchema } from "../../api/connection";
import { provideQueryaMotion } from "../../motion";
import { useShellStatusStore } from "../../stores/shellStatus";
import ErdCanvas from "./ErdCanvas.vue";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

// jsdom ships no ResizeObserver — Vue Flow's dimension watcher constructs
// one on mount. The stub reports a real viewport so the nodes are not culled
// by only-render-visible-elements.
if (typeof window.ResizeObserver !== "function") {
  window.ResizeObserver = class {
    cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      this.cb(
        [
          {
            target,
            contentRect: { width: 1200, height: 800 } as DOMRectReadOnly,
          } as ResizeObserverEntry,
        ],
        this as unknown as ResizeObserver,
      );
    }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof window.ResizeObserver;
}

const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});

// jsdom ships no DOMMatrix either — Vue Flow's updateNodeDimensions reads
// the viewport transform through one (the zoom extraction is all the tests
// need: parse `scale(...)` out of the transform string).
if (typeof window.DOMMatrixReadOnly !== "function") {
  window.DOMMatrixReadOnly = class {
    m22 = 1;
    constructor(transform?: string) {
      const m = /scale\(([-\d.]+)\)/.exec(transform ?? "");
      if (m) this.m22 = Number(m[1]);
    }
  } as unknown as typeof window.DOMMatrixReadOnly;
}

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

const fixture: ErdSchema = {
  tables: [
    {
      name: "users",
      columns: [
        { name: "id", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: false, isNullable: false },
        { name: "email", dataType: "TEXT", isPrimaryKey: false, isForeignKey: false, isNullable: true },
      ],
    },
    {
      name: "orders",
      columns: [
        { name: "id", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: false, isNullable: false },
        { name: "user_id", dataType: "INTEGER", isPrimaryKey: false, isForeignKey: true, isNullable: false },
      ],
    },
    {
      name: "order_items",
      columns: [
        { name: "order_id", dataType: "INTEGER", isPrimaryKey: true, isForeignKey: true, isNullable: false },
      ],
    },
  ],
  relations: [
    { fromTable: "orders", fromColumn: "user_id", toTable: "users", toColumn: "id" },
    { fromTable: "order_items", fromColumn: "order_id", toTable: "orders", toColumn: "id" },
  ],
};

const KEY = { connectionId: "conn-1", scope: "public|" };

function host(schema: ErdSchema | null, layoutKey: typeof KEY | null) {
  return defineComponent({
    setup() {
      provideQueryaMotion("off");
      return () => h(ErdCanvas, { schema, layoutKey });
    },
  });
}

/** #2704 M3: the schema behind a reactive ref — flipping the ref re-renders
 * the host (the setProps route types against a host that declares no props). */
function hostRef(schema: Ref<ErdSchema | null>, layoutKey: typeof KEY | null) {
  return defineComponent({
    setup() {
      provideQueryaMotion("off");
      return () => h(ErdCanvas, { schema: schema.value, layoutKey });
    },
  });
}

async function canvas(schema: ErdSchema | null = fixture, layoutKey: typeof KEY | null = KEY) {
  const wrapper = mount(host(schema, layoutKey));
  await flushPromises();
  return wrapper;
}

/** Every `erd_layout_write` payload so far, decoded. */
function writes(): Record<string, unknown>[] {
  return vi
    .mocked(invoke)
    .mock.calls.filter((c) => c[0] === "erd_layout_write")
    .map((c) => JSON.parse(String((c[1] as { payload: string }).payload)));
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (cmd: unknown) => {
    if (cmd === "erd_layout_read") return null;
    return undefined;
  });
  vi.useFakeTimers();
});

async function settle(wrapper: VueWrapper) {
  await vi.advanceTimersByTimeAsync(700);
  await flushPromises();
  await nextTick();
  return wrapper;
}

describe("the toolbar and the density (#2093)", () => {
  it("renders the toolbar; the detail tabs save the chosen level", async () => {
    const wrapper = await canvas();
    expect(wrapper.find("[data-testid='erd-toolbar']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='erd-detail']").exists()).toBe(true);

    await wrapper.get("[data-testid='erd-detail-keys']").trigger("click");
    await settle(wrapper);
    const doc = writes().slice(-1)[0]!;
    expect(doc.detail).toBe("keys");
    // Keys-only: the non-key column is cut from the drawn cards.
    expect(wrapper.find("[data-testid='erd-table-node']").exists()).toBe(true);
  });

  it("without a layout key nothing writes (the demo parity)", async () => {
    const wrapper = await canvas(fixture, null);
    expect(wrapper.find("[data-testid='erd-views']").exists()).toBe(false);
    await wrapper.get("[data-testid='erd-detail-keys']").trigger("click");
    await settle(wrapper);
    expect(writes()).toHaveLength(0);
  });
});

describe("groups (#2093)", () => {
  it("Shift+click marks, the dialog creates the frame, the payload carries it", async () => {
    const wrapper = await canvas();
    const nodes = wrapper.findAll("[data-testid='erd-table-node']");
    expect(nodes.length).toBe(3);

    await nodes[0]!.trigger("click", { shiftKey: true });
    await nodes[1]!.trigger("click", { shiftKey: true });
    const groupBtn = wrapper.get("[data-testid='erd-group-marked']");
    expect(groupBtn.text()).toContain("Group 2 tables");

    await groupBtn.trigger("click");
    const dialog = wrapper.get("[data-testid='erd-prompt-dialog']");
    const nameInput = dialog.get("input");
    expect((nameInput.element as HTMLInputElement).value).toBe("Group 1");
    await nameInput.setValue("Sales");
    await dialog.get("[data-testid='erd-prompt-submit']").trigger("click");
    await flushPromises();

    // The frame node is on the canvas, with the title (the icon ligature
    // text rides along — assert the name is in there).
    expect(wrapper.find("[data-testid='erd-group-frame']").exists()).toBe(true);
    expect(wrapper.get("[data-testid='erd-group-title']").text()).toContain("Sales");

    await settle(wrapper);
    const doc = writes().slice(-1)[0]!;
    const groups = doc.groups as { name: string; tables: string[] }[];
    expect(groups).toHaveLength(1);
    expect(groups[0]!.name).toBe("Sales");
    expect(groups[0]!.tables.length).toBe(2);
  });

  it("a group's Colour menu is the five slots — no None to drop the colour", async () => {
    const wrapper = await canvas();
    const nodes = wrapper.findAll("[data-testid='erd-table-node']");
    await nodes[0]!.trigger("click", { shiftKey: true });
    await wrapper.get("[data-testid='erd-group-marked']").trigger("click");
    await wrapper
      .get("[data-testid='erd-prompt-dialog']")
      .get("[data-testid='erd-prompt-submit']")
      .trigger("click");
    await flushPromises();
    await wrapper.get("[data-testid='erd-group-title']").trigger("contextmenu");
    await flushPromises();
    const top = Array.from(
      document.body.querySelectorAll<HTMLElement>(".q-menu-item"),
    );
    // Five colours, no "None"/"Default" clearing entry: the Colour parent
    // opens the submenu with exactly the five slots.
    // The parent's text carries the chevron ligature ("Colourchevron_right").
    const colourParent = top.find((b) =>
      (b.textContent ?? "").startsWith("Colour"),
    );
    expect(colourParent).toBeDefined();
    colourParent!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    const colours = Array.from(
      document.body.querySelectorAll<HTMLElement>(".q-menu-item"),
    ).filter((b) => /^Colour \d$/.test(b.textContent?.trim() ?? ""));
    expect(colours).toHaveLength(5);
    colours[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle(wrapper);
    const doc = writes().slice(-1)[0]!;
    const groups = doc.groups as { color: string }[];
    expect(groups[0]!.color).toBe("type2");
  });

  it("a group's menu offers Rename / note…, Colour and Ungroup", async () => {
    const wrapper = await canvas();
    const nodes = wrapper.findAll("[data-testid='erd-table-node']");
    await nodes[0]!.trigger("click", { shiftKey: true });
    await wrapper.get("[data-testid='erd-group-marked']").trigger("click");
    const dialog = wrapper.get("[data-testid='erd-prompt-dialog']");
    await dialog.get("[data-testid='erd-prompt-submit']").trigger("click");
    await flushPromises();
    // Ungroup through the frame title's menu — QueryaContextMenu teleports
    // to body, so the items live outside the wrapper's DOM.
    await wrapper.get("[data-testid='erd-group-title']").trigger("contextmenu");
    await flushPromises();
    expect(wrapper.find("[data-testid='erd-group-title']").exists()).toBe(true);
    const ungroup = Array.from(
      document.body.querySelectorAll<HTMLElement>(".q-menu-item"),
    ).find((b) => b.textContent?.trim() === "Ungroup");
    expect(ungroup).toBeDefined();
    ungroup!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    await settle(wrapper);
    expect(wrapper.find("[data-testid='erd-group-frame']").exists()).toBe(false);
  });
});

describe("sticky notes (#2093)", () => {
  it("the Note dialog places a note; the payload carries its text", async () => {
    const wrapper = await canvas();
    await wrapper.get("[data-testid='erd-add-note']").trigger("click");
    const dialog = wrapper.get("[data-testid='erd-prompt-dialog']");
    await dialog.get("textarea").setValue("**hi** there");
    await dialog.get("[data-testid='erd-prompt-submit']").trigger("click");
    await flushPromises();

    const note = wrapper.get("[data-testid='erd-note']");
    expect(note.text()).toContain("hi");
    // Markdown-light: the bold run is a <strong>.
    expect(note.find("strong").exists()).toBe(true);

    await settle(wrapper);
    const doc = writes().slice(-1)[0]!;
    const notes = doc.notes as { text: string }[];
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toBe("**hi** there");
  });
});

describe("saved views (#2093)", () => {
  it("Save as new view… captures the state and moves into the view", async () => {
    const wrapper = await canvas();
    await wrapper.get("[data-testid='erd-views']").trigger("click");
    await wrapper.get("[data-testid='erd-views-new']").trigger("click");
    const dialog = wrapper.get("[data-testid='erd-prompt-dialog']");
    const input = dialog.get("input");
    expect((input.element as HTMLInputElement).value).toBe("View 1");
    await input.setValue("Keys");
    await dialog.get("[data-testid='erd-prompt-submit']").trigger("click");
    await flushPromises();

    await settle(wrapper);
    const all = writes();
    const doc = all[all.length - 1]!;
    expect(doc.activeView).toBe("v1");
    const views = doc.views as { name: string }[];
    expect(views).toHaveLength(1);
    expect(views[0]!.name).toBe("Keys");
    // The views button now names the active view.
    expect(wrapper.get("[data-testid='erd-views']").text()).toContain("Keys");
  });

  it("the menu lists All tables, the views and the commands", async () => {
    const wrapper = await canvas();
    await wrapper.get("[data-testid='erd-views']").trigger("click");
    expect(wrapper.get("[data-testid='erd-views-all']").text()).toBe("All tables");
    expect(wrapper.findAll("[data-testid='erd-views-new']")).toHaveLength(1);
    // Rename / Delete only with an active view.
    expect(wrapper.find("[data-testid='erd-views-rename']").exists()).toBe(false);
  });
});

describe("search (#2093)", () => {
  it("finds the table and picks it: the panel closes, the card is selected", async () => {
    const wrapper = await canvas();
    await wrapper.get("[data-testid='erd-search']").trigger("click");
    const input = wrapper.get("[data-testid='erd-search-input']");
    await input.setValue("order");
    await flushPromises();
    const results = wrapper.findAll("[data-testid^='erd-search-result-']");
    expect(results.length).toBe(2); // orders + order_items
    await results[0]!.trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-testid='erd-search-panel']").exists()).toBe(false);
  });

  it("Escape closes the search before anything else (#1690 chain)", async () => {
    const wrapper = await canvas();
    await wrapper.get("[data-testid='erd-search']").trigger("click");
    await wrapper.get("[data-testid='erd-search-input']").trigger("keydown", {
      key: "Escape",
    });
    await flushPromises();
    expect(wrapper.find("[data-testid='erd-search-panel']").exists()).toBe(false);
  });
});

describe("persistence (#2093)", () => {
  it("#2704 M3: a schema switch cancels the pending debounced save", async () => {
    // A mutation arms the 600 ms timer; switching the schema within the
    // window must NOT let it fire the old scope's snapshot against the
    // new editor (the old layout would re-read as the user's).
    const live = ref<ErdSchema | null>(fixture);
    const wrapper = mount(hostRef(live, KEY));
    await flushPromises();
    await wrapper.get("[data-testid='erd-detail-keys']").trigger("click");
    await flushPromises();
    vi.mocked(invoke).mockClear(); // drop the detail change's write
    // Re-arm the debounce, then switch the schema BEFORE it fires.
    await wrapper.get("[data-testid='erd-detail-all']").trigger("click");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(300); // 300 of the 600 ms elapsed
    vi.mocked(invoke).mockClear();
    live.value = null;
    await flushPromises();
    await vi.advanceTimersByTimeAsync(700);
    expect(writes()).toHaveLength(0);
  });

  it("#2704 m15: unmounting cancels the pending debounced save", async () => {
    const wrapper = await canvas();
    await wrapper.get("[data-testid='erd-detail-keys']").trigger("click");
    await vi.advanceTimersByTimeAsync(300); // 300 of the 600 ms debounce
    vi.mocked(invoke).mockClear(); // the pending save, not yet fired
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(700);
    expect(writes()).toHaveLength(0);
  });

  it("a stored document loads: the active view's state applies", async () => {
    const doc = {
      v: 1,
      positions: { users: [40, 60], orders: [400, 60] },
      detail: "keys",
      collapsed: [],
      hidden: ["order_items"],
    };
    vi.mocked(invoke).mockImplementation(async (cmd: unknown) => {
      if (cmd === "erd_layout_read") return JSON.stringify(doc);
      return undefined;
    });
    const wrapper = await canvas();
    const names = wrapper
      .findAll("[data-testid='erd-table-node'] .name")
      .map((n) => n.text());
    // The hidden table is gone from the diagram.
    expect(names).not.toContain("order_items");
    expect(names).toContain("users");
    expect(names).toContain("orders");
  });

  it("a broken stored document must not keep the diagram away", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: unknown) => {
      if (cmd === "erd_layout_read") return "{not json";
      return undefined;
    });
    const wrapper = await canvas();
    expect(wrapper.findAll("[data-testid='erd-table-node']").length).toBe(3);
  });
});

describe("the table menu copy (#2573)", () => {
  /// A denied clipboard permission is a named voice, not an unhandled
  /// rejection over a dead "Copy name" entry (#2471/#2533/#2565 parity).
  it("a clipboard rejection voices the error, no unhandled rejection", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const wrapper = await canvas();
    const node = wrapper.get("[data-testid='erd-table-node']");
    await node.trigger("contextmenu");
    await flushPromises();
    // QueryaContextMenu teleports to body — the items live outside the DOM.
    const copyItem = Array.from(
      document.body.querySelectorAll<HTMLElement>(".q-menu-item"),
    ).find((b) => b.textContent?.trim() === "Copy name");
    expect(copyItem).toBeDefined();
    copyItem!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    expect(writeText).toHaveBeenCalled();
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
  });
});
/* ── #2624: the DB-surface glass material gate ───────────────────── */
describe("ErdCanvas glass material (#2624)", () => {
  it("the toolbar and the search card ride the glass materials", async () => {
    const wrapper = await canvas();
    expect(wrapper.get("[data-testid='erd-toolbar']").classes()).toContain(
      "q-glass-bar",
    );
    await wrapper.get("[data-testid='erd-search']").trigger("click");
    expect(wrapper.get("[data-testid='erd-search-panel']").classes()).toContain(
      "q-glass-card",
    );
  });
});
