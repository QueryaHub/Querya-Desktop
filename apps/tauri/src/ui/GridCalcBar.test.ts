//! #2083: the calc-bar footer — Flutter DataGridCalcBar parity: the
//! visibility rule, the stat badges and click-to-copy.
import { createPinia, setActivePinia } from "pinia";
import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import GridCalcBar from "./GridCalcBar.vue";
import { useShellStatusStore } from "../stores/shellStatus";
import {
  computeGridCalcStats,
  emptyGridCalcStats,
  toSummaryString,
} from "./glide/gridCalc";

const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };

beforeEach(() => {
  clipboard.writeText.mockClear();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    value: clipboard,
    configurable: true,
  });
});

function bar(stats = emptyGridCalcStats) {
  return mount(GridCalcBar, { props: { stats } });
}

describe("GridCalcBar (#2083)", () => {
  it("hides for an empty selection", () => {
    expect(bar().find("[data-testid='grid-calc-bar']").exists()).toBe(false);
  });

  it("hides a single non-numeric cell (Flutter visible rule)", () => {
    const wrapper = bar(computeGridCalcStats(["abc"]));
    expect(wrapper.find("[data-testid='grid-calc-bar']").exists()).toBe(false);
  });

  it("shows Count/Distinct/NULLs plus the numeric aggregates", () => {
    const stats = computeGridCalcStats(["1", "2", "3", "NULL", "x"]);
    const wrapper = bar(stats);
    expect(wrapper.find("[data-testid='grid-calc-bar']").exists()).toBe(true);
    expect(wrapper.get("[data-testid='calc-badge-count']").text()).toBe(
      "Count: 5",
    );
    expect(wrapper.get("[data-testid='calc-badge-distinct']").text()).toBe(
      "Distinct: 4",
    );
    expect(wrapper.get("[data-testid='calc-badge-nulls']").text()).toBe(
      "NULLs: 1",
    );
    expect(wrapper.get("[data-testid='calc-badge-sum']").text()).toBe("Sum: 6");
    expect(wrapper.get("[data-testid='calc-badge-avg']").text()).toBe("Avg: 2");
    expect(wrapper.get("[data-testid='calc-badge-min']").text()).toBe("Min: 1");
    expect(wrapper.get("[data-testid='calc-badge-max']").text()).toBe("Max: 3");
    expect(wrapper.get("[data-testid='calc-badge-median']").text()).toBe(
      "Median: 2",
    );
  });

  it("shows a single numeric cell (hasNumericStats)", () => {
    const wrapper = bar(computeGridCalcStats(["7"]));
    expect(wrapper.get("[data-testid='calc-badge-sum']").text()).toBe("Sum: 7");
  });

  it("clicking a badge copies its value; Copy Stats copies the summary", async () => {
    const stats = computeGridCalcStats(["1", "2", "3"]);
    const wrapper = bar(stats);
    await wrapper.get("[data-testid='calc-badge-sum']").trigger("click");
    expect(clipboard.writeText).toHaveBeenCalledWith("6");
    await wrapper.get("[data-testid='calc-copy-stats']").trigger("click");
    expect(clipboard.writeText).toHaveBeenCalledWith(toSummaryString(stats));
  });

  /// #2570: a denied clipboard permission is the named voice via the shell
  /// status store (the #2565 parity) — the old `void` left the rejection
  /// unhandled with no UI signal.
  it("a clipboard rejection names the voice", async () => {
    setActivePinia(createPinia());
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: {
        writeText: vi.fn(async () => {
          throw new Error("denied");
        }),
      },
      configurable: true,
    });
    const wrapper = bar(computeGridCalcStats(["1", "2", "3"]));
    await wrapper.get("[data-testid='calc-badge-sum']").trigger("click");
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
  });
});
