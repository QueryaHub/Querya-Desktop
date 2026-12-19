//! #2753 test-coverage: QuickChartView had zero tests. The two pinned
//! behaviours are the #2731 perf items that live here — #13 (bindHost
//! runs ONCE per mount, the watcher is the only binder) and #12 (a
//! revision-only streamed batch rebuilds the option ONCE, not 2-3×).
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ─── echarts double (the canvas needs no layout in jsdom) ───────────────
const initCalls: string[] = [];
const setOptionCalls: { notMerge: boolean }[] = [];
let disposeCount = 0;
vi.mock("echarts/core", () => ({
  use: () => undefined,
  init: (el: HTMLElement) => {
    initCalls.push(el.className);
    return {
      setOption: (_option: unknown, notMerge = false) => {
        setOptionCalls.push({ notMerge: Boolean(notMerge) });
      },
      clear: () => undefined,
      dispose: () => {
        disposeCount += 1;
      },
      resize: () => undefined,
      getDataURL: () => "data:," ,
    };
  },
}));

const { default: QuickChartView } = await import("./QuickChartView.vue");
const { provideQueryaMotion } = await import("../motion");

const COLUMNS = ["name", "score"];
const ROWS: unknown[][] = [
  ["a", 1],
  ["b", 2],
  ["c", 3],
];

const TestHost = defineComponent({
  props: { revision: { type: Number, required: true } },
  setup(props) {
    provideQueryaMotion();
    return () =>
      h(QuickChartView, {
        columns: COLUMNS,
        rows: ROWS,
        revision: props.revision,
      });
  },
});

let wrapper: VueWrapper;

beforeEach(() => {
  initCalls.length = 0;
  setOptionCalls.length = 0;
  disposeCount = 0;
  wrapper = mount(TestHost, { props: { revision: 1 }, attachTo: document.body });
});

afterEach(() => {
  wrapper.unmount();
});

describe("QuickChartView mount (#2731 #13)", () => {
  it("binds the host exactly once — init runs a single time per mount", async () => {
    await flushPromises();
    await nextTick();
    expect(initCalls).toHaveLength(1);
  });

  it("a themeTick-free idle mount binds once — the 2 option builds are the known redundant watch #2 rebuild", async () => {
    await flushPromises();
    await nextTick();
    // #2784: pin the count instead of `>= 1` (which could not fail). Two
    // setOption calls: bindHost's renderChart, then watch #2 firing once
    // when onMounted's recomputeDefaults dirties the series dep. Known
    // redundant rebuild — dedupe is a possible follow-up, not a regression.
    expect(setOptionCalls).toHaveLength(2);
    expect(initCalls).toHaveLength(1);
    expect(disposeCount).toBe(0);
  });
});

describe("QuickChartView streamed batches (#2731 #12)", () => {
  it("a revision-only bump rebuilds the option exactly once", async () => {
    await flushPromises();
    await nextTick();
    setOptionCalls.length = 0;

    await wrapper.setProps({ revision: 2 });
    await flushPromises();
    await nextTick();

    // watch #1 must NOT render on a revision-only bump — the series
    // computed (revision dep) triggers watch #2 once. The pre-fix path
    // rendered from watch #1 AND watch #2 (2-3 rebuilds per batch).
    expect(setOptionCalls).toHaveLength(1);
    expect(initCalls).toHaveLength(1); // no re-bind…
    expect(disposeCount).toBe(0); // …and no dispose/re-init cycle
  });

  it("a new result set (columns identity change) recomputes defaults and renders", async () => {
    await flushPromises();
    await nextTick();

    const columnsRef = ref([...COLUMNS]);
    wrapper.unmount(); // #2784: the beforeEach mount — reassigning it leaked
    wrapper = mount(
      defineComponent({
        setup: () => {
          provideQueryaMotion();
          return () =>
            h(QuickChartView, {
              columns: columnsRef.value,
              rows: ROWS,
              revision: 1,
            });
        },
      }),
      { attachTo: document.body },
    );
    await flushPromises();
    await nextTick();
    const rendersAfterMount = setOptionCalls.length;
    expect(rendersAfterMount).toBeGreaterThanOrEqual(1);

    // A brand-new columns array = a new result set: watch #1 recomputes
    // the defaults and renders (the revision-only skip must not eat it).
    setOptionCalls.length = 0;
    columnsRef.value = [...COLUMNS];
    await nextTick();
    await flushPromises();
    expect(setOptionCalls.length).toBeGreaterThanOrEqual(1);
    wrapper.unmount();
  });
});
