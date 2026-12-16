//! #2086: the cell inspector dialog — formatted JSON/XML per cell type, the
//! binary byte preview, the copy button wiring and the minify toggle.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import CellInspectorDialog from "./CellInspectorDialog.vue";
import { useShellStatusStore } from "../stores/shellStatus";

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(CellInspectorDialog, {
    props: {
      open: true,
      columnName: "payload",
      rowIndex: 2,
      value: '{"a":1,"b":[2,3]}',
      ...overrides,
    },
    attachTo: document.body,
  });
}

describe("CellInspectorDialog (#2086)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("titles the cell and pretty-prints a JSON value", () => {
    const wrapper = mountDialog();
    expect(wrapper.get("[data-testid='inspector-title']").text()).toBe(
      "Inspect payload (Row 3)",
    );
    expect(wrapper.get("[data-testid='inspector-kind']").text()).toBe("JSON");
    expect(wrapper.get("[data-testid='inspector-body']").text()).toBe(
      JSON.stringify({ a: 1, b: [2, 3] }, null, 2),
    );
  });

  it("minify/pretty toggle flips the JSON view", async () => {
    const wrapper = mountDialog();
    const body = wrapper.get("[data-testid='inspector-body']");
    expect(body.text()).toContain("\n");
    await wrapper.get("[data-testid='inspector-minify']").trigger("click");
    expect(body.text()).toBe('{"a":1,"b":[2,3]}');
    await wrapper.get("[data-testid='inspector-minify']").trigger("click");
    expect(body.text()).toContain("\n");
  });

  it("indents an XML value", () => {
    const wrapper = mountDialog({
      columnName: "doc",
      value: "<r><a x=\"1\"/></r>",
    });
    expect(wrapper.get("[data-testid='inspector-kind']").text()).toBe("XML");
    expect(wrapper.get("[data-testid='inspector-body']").text()).toBe(
      ["<r>", '  <a x="1"/>', "</r>"].join("\n"),
    );
  });

  it("shows the hex byte preview for a binary value", () => {
    const wrapper = mountDialog({ columnName: "blob", value: "\\x89504e47" });
    expect(wrapper.get("[data-testid='inspector-kind']").text()).toBe(
      "Binary",
    );
    expect(wrapper.get("[data-testid='inspector-body']").text()).toBe(
      "\\x 89 50 4E 47",
    );
  });

  it("stringifies an object cell like the grid does (#2050 parity)", () => {
    const wrapper = mountDialog({ value: { a: 1, b: 2 } });
    expect(wrapper.get("[data-testid='inspector-kind']").text()).toBe("JSON");
    expect(wrapper.get("[data-testid='inspector-body']").text()).toBe(
      JSON.stringify({ a: 1, b: 2 }, null, 2),
    );
  });

  it("copy writes the displayed text and reverts the indicator after 2s", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.useFakeTimers();
    const wrapper = mountDialog({ value: "plain" });

    const copy = wrapper.get("[data-testid='inspector-copy']");
    expect(copy.text()).toBe("Copy");
    await copy.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith("plain");
    expect(copy.text()).toBe("Copied");

    vi.advanceTimersByTime(2000);
    await flushPromises();
    expect(copy.text()).toBe("Copy");
  });

  /// #2573: a denied clipboard permission is a named voice, not an
  /// unhandled rejection — and the reject must not light "Copied".
  it("a clipboard rejection names the voice, no Copied indicator", async () => {
    setActivePinia(createPinia());
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const wrapper = mountDialog({ value: "plain" });

    const copy = wrapper.get("[data-testid='inspector-copy']");
    await copy.trigger("click");
    await flushPromises();
    expect(copy.text()).toBe("Copy");
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
  });

  it("shows the lines/chars/bytes stats footer", () => {
    const wrapper = mountDialog({ value: "abc" });
    expect(wrapper.get("[data-testid='inspector-stats']").text()).toBe(
      "1 line · 3 chars · 3 B",
    );
  });

  it("close button and Escape emit close", async () => {
    const wrapper = mountDialog();
    await wrapper.get("[data-testid='inspector-close']").trigger("click");
    expect(wrapper.emitted("close")).toBeTruthy();

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(wrapper.emitted("close")).toHaveLength(2);
  });
});