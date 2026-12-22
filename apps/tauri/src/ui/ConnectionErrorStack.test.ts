//! #2655: the stack render — max 3 cards then a «+N» fold that expands
//! to the full stack. The dedup/cap logic itself is pinned in
//! stores/connectionErrorStack.test.ts; this pins the wiring.
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import {
  connectionErrorKey,
  type ConnectionErrorEntry,
} from "../stores/connectionErrorStack";
import { useConnectionsStore } from "../stores/connections";
import ConnectionErrorStack from "./ConnectionErrorStack.vue";

function entry(n: number): ConnectionErrorEntry {
  const id = `c${n}`;
  return {
    key: connectionErrorKey(id, `err ${n}`),
    connectionId: id,
    name: id,
    message: `Could not connect to ${id}: Connection refused`,
  };
}

describe("ConnectionErrorStack (#2655)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("renders at most 3 cards plus the «+N» fold for 5 failures", () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionsStore();
    store.errorStack = [1, 2, 3, 4, 5].map(entry);

    const wrapper = mount(ConnectionErrorStack, {
      global: { plugins: [pinia] },
    });

    const cards = wrapper.findAll('[data-testid="connection-error-toast"]');
    expect(cards).toHaveLength(3);
    const fold = wrapper.get('[data-testid="connection-error-more"]');
    expect(fold.text()).toContain("+2");
  });

  it("the fold expands to the full stack", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionsStore();
    store.errorStack = [1, 2, 3, 4, 5].map(entry);

    const wrapper = mount(ConnectionErrorStack, {
      global: { plugins: [pinia] },
    });
    await wrapper.get('[data-testid="connection-error-more"]').trigger("click");

    expect(
      wrapper.findAll('[data-testid="connection-error-toast"]'),
    ).toHaveLength(5);
  });

  it("an empty stack renders nothing", () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionsStore();
    store.errorStack = [];

    const wrapper = mount(ConnectionErrorStack, {
      global: { plugins: [pinia] },
    });
    expect(wrapper.find('[data-testid="connection-error-stack"]').exists()).toBe(
      false,
    );
  });
});
