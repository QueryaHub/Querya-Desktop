//! #2629: the ToS/blank dialog's polish contract — content-sized body,
//! centred card chrome, and kit button ROLES (Cancel ghost / Accept
//! primary) instead of the two competing filled buttons.
import { readFileSync } from "node:fs";
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ToSDialog from "./ToSDialog.vue";

function mountOpen() {
  return mount(ToSDialog, {
    props: { open: true },
    attachTo: document.body,
  });
}

describe("ToSDialog (#2629)", () => {
  it("renders the blank placeholder copy", () => {
    const wrapper = mountOpen();
    expect(wrapper.get("[data-testid='tos-body']").text()).toContain(
      "This Space Intentionally Blank",
    );
  });

  it("Cancel is ghost and Accept is primary (kit roles)", () => {
    const wrapper = mountOpen();
    const buttons = wrapper.findAll("footer button");
    expect(buttons[0].classes()).toContain("q-btn--ghost");
    expect(buttons[1].classes()).toContain("q-btn--primary");
    expect(buttons[0].text()).toBe("Cancel");
    expect(buttons[1].text()).toBe("Accept");
  });

  it("the body is the scroll band — content-sized card, capped height", () => {
    // jsdom does not apply SFC scoped CSS, so the contract is asserted on
    // the stylesheet itself (the dialog.test.ts pattern): the scroll and the
    // cap live on the BODY, not the card — the card hugs its content and
    // long ToS copy scrolls inside the band.
    const sfc = readFileSync(
      `${process.cwd()}/src/ui/ToSDialog.vue`,
      "utf8",
    );
    const body = sfc.match(/\.tos-body\s*\{[^}]*\}/);
    expect(body).not.toBeNull();
    expect(body![0]).toMatch(/overflow-y:\s*auto/);
    expect(body![0]).toMatch(/max-height:/);
    // The card itself carries no fixed height — content-sized.
    expect(sfc.match(/\.shell\s*\{[^}]*\}/)![0]).not.toMatch(/height:/);
  });

  it("Cancel and Escape close; Accept accepts", async () => {
    const wrapper = mountOpen();
    await wrapper.get("footer button").trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);

    const wrapper2 = mountOpen();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape" }),
    );
    await wrapper2.vm.$nextTick();
    expect(wrapper2.emitted("close")).toHaveLength(1);

    const wrapper3 = mountOpen();
    await wrapper3.findAll("footer button")[1].trigger("click");
    expect(wrapper3.emitted("accept")).toHaveLength(1);
  });
});