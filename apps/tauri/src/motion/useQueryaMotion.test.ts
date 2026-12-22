//! #2753 test-coverage: the motion composable itself had zero tests
//! (only the CSS side was covered). Pins the provide/inject contract,
//! the localStorage persistence + `data-motion` DOM write, and the
//! duration/easing scaling per level.
import { defineComponent, h } from "vue";
import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provideQueryaMotion, useQueryaMotion } from "./useQueryaMotion";

const mem = new Map<string, string>();
beforeEach(() => {
  mem.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  });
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
  delete document.documentElement.dataset.motion;
});

// #2784 hygiene: every mount is unmounted — the composable's matchMedia
// listener leaked across tests otherwise (harmless under the stub, but
// the leak was the point of the count).
const mounted: VueWrapper[] = [];

afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

function mountWithProvider() {
  let captured: ReturnType<typeof useQueryaMotion> | null = null;
  // Two levels: provide() in the PARENT's setup, inject() in the child —
  // useQueryaMotion resolves from the ancestor chain, not self-provide.
  const Child = defineComponent({
    setup() {
      captured = useQueryaMotion();
      return () => h("div");
    },
  });
  const Parent = defineComponent({
    setup() {
      provideQueryaMotion();
      return () => h(Child);
    },
  });
  const wrapper = mount(Parent, { attachTo: document.body });
  mounted.push(wrapper);
  return { wrapper, api: () => captured! };
}

describe("provideQueryaMotion / useQueryaMotion", () => {
  it("defaults to full and writes data-motion on the root", () => {
    const { api } = mountWithProvider();
    expect(api().level.value).toBe("full");
    expect(document.documentElement.dataset.motion).toBe("full");
  });

  it("setLevel persists to localStorage and updates the DOM attribute", () => {
    const { api } = mountWithProvider();
    api().setLevel("reduced");
    expect(api().level.value).toBe("reduced");
    expect(api().manual.value).toBe(true);
    expect(mem.get("querya.motion")).toBe("reduced");
    expect(document.documentElement.dataset.motion).toBe("reduced");
  });

  it("a stored level wins on the next provide (manual = true)", () => {
    mem.set("querya.motion", "off");
    const { api } = mountWithProvider();
    expect(api().level.value).toBe("off");
    expect(api().manual.value).toBe(true);
  });

  it("followSystem clears the stored override", () => {
    const { api } = mountWithProvider();
    api().setLevel("off");
    api().followSystem();
    expect(mem.has("querya.motion")).toBe(false);
    expect(api().manual.value).toBe(false);
    // matchMedia stub reports matches:false → the OS default is full.
    expect(api().level.value).toBe("full");
  });

  it("duration/easing scale by level (off zeroes, reduced halves)", () => {
    const { api } = mountWithProvider();
    expect(api().duration("standard")).toBe(200); // full
    expect(api().easing("standard")).toContain("cubic-bezier");
    api().setLevel("reduced");
    expect(api().duration("standard")).toBe(100);
    api().setLevel("off");
    expect(api().duration("standard")).toBe(0);
    expect(api().easing("standard")).toBe("linear");
    expect(api().springsOn.value).toBe(false);
  });
});
