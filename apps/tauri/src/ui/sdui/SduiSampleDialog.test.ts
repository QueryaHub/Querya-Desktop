//! #2310 U14: the preview dialog's action trace resets on re-open —
//! the same hygiene HelloPanelDialog's boot has had since #2302.
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import SduiSampleDialog from "./SduiSampleDialog.vue";

describe("SduiSampleDialog", () => {
  it("a re-opened preview shows no stale action trace (#2310 U14)", async () => {
    const wrapper = mount(SduiSampleDialog, { props: { open: false } });
    await wrapper.setProps({ open: true });
    await flushPromises();
    await wrapper
      .get("[data-sdui-button='hello.ping']")
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("hello.ping:ping");
    // Close and re-open: the previous visit's trace is gone.
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(
      wrapper.find("[data-testid='sdui-last-action']").exists(),
    ).toBe(false);
  });
});
