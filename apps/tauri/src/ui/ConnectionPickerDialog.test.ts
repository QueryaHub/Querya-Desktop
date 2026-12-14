import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ConnectionPickerDialog from "./ConnectionPickerDialog.vue";

/// #2379: the ambiguous-target picker (#892 parity) — lists the live
/// sessions of the owning extension and emits the chosen connection.
const CANDIDATES = [
  { connectionId: "conn-1", name: "Analytics" },
  { connectionId: "conn-2", name: "Staging" },
];

function dialog(overrides: Partial<InstanceType<typeof ConnectionPickerDialog>["$props"]> = {}) {
  return mount(ConnectionPickerDialog, {
    props: {
      open: true,
      extensionName: "ClickHouse",
      commandTitle: "Optimize Table",
      candidates: CANDIDATES,
      ...overrides,
    },
  });
}

describe("ConnectionPickerDialog (#2379)", () => {
  it("lists the live connections of the extension", () => {
    const wrapper = dialog();
    expect(wrapper.find("[data-testid='ext-connection-picker']").exists()).toBe(true);
    expect(wrapper.get("[data-testid='picker-title']").text()).toContain(
      "Optimize Table",
    );
    expect(wrapper.get("[data-testid='picker-conn-1']").text()).toBe("Analytics");
    expect(wrapper.get("[data-testid='picker-conn-2']").text()).toBe("Staging");
  });

  it("picking a connection emits its id", async () => {
    const wrapper = dialog();
    await wrapper.get("[data-testid='picker-conn-2']").trigger("click");
    expect(wrapper.emitted("pick")?.[0]).toEqual(["conn-2"]);
  });

  it("cancel and the scrim close without a pick", async () => {
    const wrapper = dialog();
    await wrapper.get("[data-testid='ext-connection-picker']").trigger("click", {
      self: true,
    });
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(wrapper.emitted("pick")).toBeUndefined();
  });

  it("renders nothing while closed", () => {
    const wrapper = dialog({ open: false });
    expect(wrapper.find("[data-testid='ext-connection-picker']").exists()).toBe(
      false,
    );
  });
});