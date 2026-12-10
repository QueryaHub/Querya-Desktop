//! #2296: the SDUI node vocabulary renders and forwards actions — before
//! jsdom the vocabulary was only type-checked, never mounted.
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { SduiNode } from "../../sdui";
import SduiNodeList from "./SduiNodeList.vue";

const NODES: SduiNode[] = [
  { type: "text", role: "heading", text: "Heading" },
  { type: "text", text: "Body copy" },
  { type: "text", role: "muted", text: "Muted hint" },
  { type: "divider" },
  {
    type: "stack",
    direction: "row",
    gap: "sm",
    children: [
      { type: "button", id: "act.ok", label: "OK", action: "ok" },
      { type: "button", id: "act.cancel", label: "Cancel" },
    ],
  },
  {
    type: "panel",
    id: "nested.panel",
    title: "Nested",
    children: [{ type: "text", text: "Inner copy" }],
  },
];

describe("SduiNodeList", () => {
  it("renders every node kind with its role, direction and gap classes", () => {
    const wrapper = mount(SduiNodeList, { props: { nodes: NODES } });
    expect(wrapper.get(".sdui-text--heading").text()).toBe("Heading");
    expect(wrapper.get(".sdui-text--body").text()).toBe("Body copy");
    expect(wrapper.get(".sdui-text--muted").text()).toBe("Muted hint");
    expect(wrapper.find(".sdui-divider").exists()).toBe(true);
    const stack = wrapper.get(".sdui-stack");
    expect(stack.classes()).toContain("sdui-stack--row");
    expect(stack.classes()).toContain("sdui-stack--gap-sm");
    const nested = wrapper.get("[data-panel-id='nested.panel']");
    expect(nested.find(".sdui-panel__title").text()).toBe("Nested");
    expect(nested.text()).toContain("Inner copy");
  });

  it("emits action with the node's action id, falling back to its node id", async () => {
    const wrapper = mount(SduiNodeList, { props: { nodes: NODES } });
    const buttons = wrapper.findAll("[data-sdui-button]");
    expect(buttons).toHaveLength(2);
    await buttons[0].trigger("click");
    expect(wrapper.emitted("action")?.[0]).toEqual([
      { nodeId: "act.ok", action: "ok" },
    ]);
    await buttons[1].trigger("click");
    expect(wrapper.emitted("action")?.[1]).toEqual([
      { nodeId: "act.cancel", action: "act.cancel" },
    ]);
  });

  it("forwards actions bubbling out of nested stacks and panels", async () => {
    const nodes: SduiNode[] = [
      {
        type: "stack",
        children: [
          { type: "button", id: "deep.go", label: "Go", action: "go" },
        ],
      },
      {
        type: "panel",
        id: "p",
        title: "P",
        children: [{ type: "button", id: "p.back", label: "Back" }],
      },
    ];
    const wrapper = mount(SduiNodeList, { props: { nodes } });
    await wrapper.get("[data-sdui-button='deep.go']").trigger("click");
    expect(wrapper.emitted("action")?.[0]).toEqual([
      { nodeId: "deep.go", action: "go" },
    ]);
    await wrapper.get("[data-sdui-button='p.back']").trigger("click");
    expect(wrapper.emitted("action")?.[1]).toEqual([
      { nodeId: "p.back", action: "p.back" },
    ]);
  });
});