//! #2094: the ERD canvas hosts the toolbar — Auto layout and the Export
//! menu — wired to the layered layout and the writers. The Vue Flow mount
//! runs in jsdom (the ResizeObserver stub precedent); the wire (invoke /
//! plugin-dialog save) is mocked, the writers are the real thing.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import type { ErdSchema } from "../../api/connection";
import { provideQueryaMotion } from "../../motion";
import ErdCanvas from "./ErdCanvas.vue";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

// jsdom ships no ResizeObserver — Vue Flow's dimension watcher constructs
// one on mount (the RedisBrowserView.test.ts precedent).
if (typeof window.ResizeObserver !== "function") {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof window.ResizeObserver;
}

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

const fixture: ErdSchema = {
  tables: [
    {
      name: "users",
      columns: [
        {
          name: "id",
          dataType: "INTEGER",
          isPrimaryKey: true,
          isForeignKey: false,
          isNullable: false,
        },
      ],
    },
  ],
  relations: [],
};

function Host(schema: ErdSchema | null) {
  return defineComponent({
    setup() {
      provideQueryaMotion("off");
      return () => h(ErdCanvas, { schema });
    },
  });
}

async function canvas(schema: ErdSchema | null) {
  const wrapper = mount(Host(schema));
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  // The shell-status store behind the export feedback needs an active pinia.
  setActivePinia(createPinia());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(save).mockReset();
  vi.mocked(save).mockResolvedValue("/tmp/db-erd.mmd");
});

describe("ErdCanvas toolbar (#2094)", () => {
  it("shows the Auto layout and Export buttons, off without a diagram", async () => {
    const empty = await canvas(null);
    const auto = empty.get("[data-testid='erd-auto-layout']");
    const exportBtn = empty.get("[data-testid='erd-export']");
    expect((auto.element as HTMLButtonElement).disabled).toBe(true);
    expect((exportBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(empty.find("[data-testid='erd-export-svg']").exists()).toBe(false);

    const ready = await canvas(fixture);
    expect(
      (ready.get("[data-testid='erd-auto-layout']").element as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("the Export menu emits through the writers to the save wire", async () => {
    const wrapper = await canvas(fixture);
    await wrapper.get("[data-testid='erd-export']").trigger("click");
    // Every entry of the Flutter export menu is on offer.
    for (const id of [
      "erd-export-mermaid",
      "erd-export-svg",
      "erd-export-png",
      "erd-export-pdfA4",
      "erd-export-pdfA3",
      "erd-export-dbml",
      "erd-export-copyDbml",
      "erd-export-copyMermaid",
    ]) {
      expect(wrapper.find(`[data-testid='${id}']`).exists()).toBe(true);
    }
    await wrapper.get("[data-testid='erd-export-dbml']").trigger("click");
    await flushPromises();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: "erd.dbml" }),
    );
    const call = vi.mocked(invoke).mock.calls[0]!;
    const args = call[1] as Record<string, unknown>;
    expect(call[0]).toBe("write_text_file");
    expect(String(args.contents)).toContain("// Exported from Querya");
    // The menu closes after the pick.
    expect(wrapper.find("[data-testid='erd-export-dbml']").exists()).toBe(false);
  });

  it("Auto layout re-runs the layout without a diagram error", async () => {
    const wrapper = await canvas(fixture);
    await wrapper.get("[data-testid='erd-auto-layout']").trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-testid='erd-toolbar']").exists()).toBe(true);
  });
});