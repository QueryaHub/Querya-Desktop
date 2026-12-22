//! #2085: the Groupings / Pivot view — group headers with count chips,
//! expand/collapse sub-grids, aggregate chips, group-by level selects,
//! sort direction and the pivot-CSV copy (the
//! `data_grid_groupings_view.dart` behaviours).
import { createPinia, setActivePinia } from "pinia";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import GridGroupingsView from "./GridGroupingsView.vue";
import { useShellStatusStore } from "../stores/shellStatus";

const COLUMNS = ["region", "name", "amount"];
const ROWS = [
  ["us", "alice", "10"],
  ["eu", "bob", "20"],
  ["us", "cara", "30"],
  ["eu", "dan", "40"],
  ["us", "eve", "50"],
];

const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };

function view(props: Partial<{ columns: string[]; rows: string[][] }> = {}) {
  return mount(GridGroupingsView, {
    props: { columns: COLUMNS, rows: ROWS, ...props },
  });
}

function headerKeys(wrapper: ReturnType<typeof view>) {
  return wrapper
    .findAll('[data-testid="groupings-group-header"] .group-key')
    .map((n) => n.text());
}

describe("GridGroupingsView (#2085)", () => {
  beforeEach(() => {
    clipboard.writeText.mockClear();
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: clipboard,
      configurable: true,
    });
  });

  it("groups by the first column by default with count chips", () => {
    const wrapper = view();
    const headers = wrapper.findAll(
      '[data-testid="groupings-group-header"]',
    );
    // Default sort is count desc → us(3) before eu(2).
    expect(headerKeys(wrapper)).toEqual(["us", "eu"]);
    expect(
      headers[0]!.get('[data-testid="groupings-count-chip"]').text(),
    ).toBe("3 rows (60.0%)");
    // COUNT never shows an aggregate chip (Flutter parity).
    expect(headers[0]!.find('[data-testid="groupings-agg-chip"]').exists()).toBe(false);
    // Collapsed by default — no subgrid.
    expect(wrapper.find('[data-testid="groupings-subgrid"]').exists()).toBe(false);
  });

  it("counts a one-row group in the singular (#2600)", () => {
    const wrapper = view({ rows: [["us", "alice", "10"]] });
    const chip = wrapper.get('[data-testid="groupings-count-chip"]');
    expect(chip.text()).toBe("1 row (100.0%)");
  });

  it("expands and collapses a group's rows on header click", async () => {
    const wrapper = view();
    await wrapper
      .findAll('[data-testid="groupings-group-header"]')[0]!
      .trigger("click");
    const subgrid = wrapper.get('[data-testid="groupings-subgrid"]');
    expect(subgrid.findAll("tbody tr")).toHaveLength(3);
    expect(subgrid.text()).toContain("alice");
    await wrapper
      .findAll('[data-testid="groupings-group-header"]')[0]!
      .trigger("click");
    expect(wrapper.find('[data-testid="groupings-subgrid"]').exists()).toBe(false);
  });

  it("shows the aggregate chip after choosing SUM and a target column", async () => {
    const wrapper = view();
    await wrapper.get('[data-testid="groupings-agg-type"]').setValue("sum");
    await wrapper.get('[data-testid="groupings-agg-col"]').setValue("2");
    const chips = wrapper
      .findAll('[data-testid="groupings-agg-chip"]')
      .map((n) => n.text());
    expect(chips).toEqual(["SUM: 90.00", "SUM: 60.00"]);
  });

  it("regroups when the group-by column changes", async () => {
    const wrapper = view();
    await wrapper.get('[data-testid="groupings-group-col"]').setValue("2");
    // Grouping by the amount column: one row per bucket, ties keep the
    // first-seen order (count desc is stable).
    expect(headerKeys(wrapper)).toEqual(["10", "20", "30", "40", "50"]);
    // The expand state was dropped with the new grouping.
    expect(wrapper.find('[data-testid="groupings-subgrid"]').exists()).toBe(false);
  });

  it("toggles the sort direction", async () => {
    const wrapper = view();
    expect(headerKeys(wrapper)).toEqual(["us", "eu"]);
    await wrapper.get('[data-testid="groupings-sort-dir"]').trigger("click");
    // Ascending count: eu(2) before us(3).
    expect(headerKeys(wrapper)).toEqual(["eu", "us"]);
  });

  it("adds a second group level and nests the sub-groups", async () => {
    const wrapper = view();
    await wrapper.get('[data-testid="groupings-add-level"]').trigger("click");
    expect(
      wrapper.findAll('[data-testid^="groupings-group-col"]').length,
    ).toBe(2);
    // Expand "us" → nested name groups instead of raw rows.
    await wrapper
      .findAll('[data-testid="groupings-group-header"]')[0]!
      .trigger("click");
    expect(headerKeys(wrapper)).toEqual(["us", "alice", "cara", "eve", "eu"]);
    expect(wrapper.find('[data-testid="groupings-subgrid"]').exists()).toBe(false);
    // Expand a nested group → its raw rows.
    await wrapper
      .findAll('[data-testid="groupings-group-header"]')[1]!
      .trigger("click");
    const subgrid = wrapper.get('[data-testid="groupings-subgrid"]');
    expect(subgrid.text()).toContain("alice");
  });

  it("keeps a key containing / distinct from a nested path", async () => {
    // A joined-string expand key made the top-level "x/y" and the nested
    // "x" > "y" the same identity — expanding one expanded both.
    const wrapper = mount(GridGroupingsView, {
      props: {
        columns: COLUMNS,
        rows: [
          ["x/y", "a1", "1"],
          ["x", "y", "2"],
          ["x", "y", "3"],
        ],
      },
    });
    await wrapper.get('[data-testid="groupings-add-level"]').trigger("click");
    // Level 0: "x" (2 rows) then "x/y" (1 row).
    const headers = wrapper.findAll('[data-testid="groupings-group-header"]');
    expect(headerKeys(wrapper)).toEqual(["x", "x/y"]);
    await headers[0]!.trigger("click");
    const byKey = (key: string) =>
      wrapper
        .findAll('[data-testid="groupings-group-header"]')
        .find((h) => h.find(".group-key").text() === key)!;
    await byKey("x/y").trigger("click");
    // The joined-string identity made the nested "x" > "y" match the
    // top-level "x/y" — it auto-expanded into a subtable here. Now the
    // nested "y" stays collapsed until clicked.
    expect(headerKeys(wrapper)).toEqual(["x", "y", "x/y", "a1"]);
    expect(wrapper.findAll('[data-testid="groupings-subgrid"]')).toHaveLength(0);
    await byKey("a1").trigger("click");
    const subgrid = wrapper.get('[data-testid="groupings-subgrid"]');
    expect(subgrid.text()).toContain("a1");
  });

  it("copies the pivot summary to the clipboard", async () => {
    const wrapper = view();
    await wrapper.get('[data-testid="groupings-copy-csv"]').trigger("click");
    expect(clipboard.writeText).toHaveBeenCalledTimes(1);
    const csv = clipboard.writeText.mock.calls[0]![0] as string;
    expect(csv.startsWith("Group Key,Count,Percentage,Aggregate")).toBe(true);
    expect(csv).toContain('"us",3,60.00%,3.00');
  });

  it("shows the empty state without rows", () => {
    const wrapper = view({ rows: [] });
    expect(wrapper.text()).toContain("No data to group");
  });

  /// #2570: a denied clipboard permission is the named voice (the
  /// ConfirmDialog/DdlDialog/#2565 parity), not an unhandled rejection
  /// over a dead Copy button.
  it("a clipboard rejection names the voice instead of rejecting unhandled", async () => {
    setActivePinia(createPinia());
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: {
        writeText: vi.fn(async () => {
          throw new Error("denied");
        }),
      },
      configurable: true,
    });
    const wrapper = view();
    await wrapper.get('[data-testid="groupings-copy-csv"]').trigger("click");
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
  });
});

/* ── #2630 — the subtable is a scroll window, not the whole group ───── */
describe("GridGroupingsView — subtable windowing (#2630)", () => {
  const bigRows = Array.from({ length: 600 }, (_, i) => ["g0", `v${i}`]);

  async function expanded(rows: string[][]) {
    const wrapper = view({ rows });
    await wrapper
      .get('[data-testid="groupings-group-header"]')
      .trigger("click");
    return wrapper;
  }

  const dataRows = (wrapper: ReturnType<typeof view>) =>
    wrapper.findAll(
      '[data-testid="groupings-subgrid"] tbody tr:not(.win-pad)',
    );

  it("mounts only the window + overscan of a 600-row group", async () => {
    const wrapper = await expanded(bigRows);
    const rows = dataRows(wrapper);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(600);
    // The spacers carry the scroll extent; at scrollTop 0 the top one
    // collapses (padTop 0), so only the bottom spacer renders.
    expect(wrapper.findAll(".win-pad")).toHaveLength(1);
  });

  it("renders a group at the threshold in full", async () => {
    const wrapper = await expanded(bigRows.slice(0, 500));
    expect(dataRows(wrapper)).toHaveLength(500);
    expect(wrapper.findAll(".win-pad")).toHaveLength(0);
  });

  it("scrolling shifts the window", async () => {
    const wrapper = await expanded(bigRows);
    const el = wrapper.get('[data-testid="groupings-subgrid"]').element;
    el.scrollTop = 300 * 22; // row 300 → the window starts 20 rows before
    el.dispatchEvent(new Event("scroll"));
    await nextTick();
    const first = dataRows(wrapper)[0]!;
    expect(first.text()).toContain("v280");
  });

  it("collapsing drops the stale scroll window", async () => {
    const wrapper = await expanded(bigRows);
    const el = wrapper.get('[data-testid="groupings-subgrid"]').element;
    el.scrollTop = 300 * 22;
    el.dispatchEvent(new Event("scroll"));
    await nextTick();
    // Collapse + re-expand: the remounted subgrid starts at row 0.
    await wrapper
      .get('[data-testid="groupings-group-header"]')
      .trigger("click");
    await wrapper
      .get('[data-testid="groupings-group-header"]')
      .trigger("click");
    expect(dataRows(wrapper)[0]!.text()).toContain("v0");
  });
});

/* #2630 review round — the scroll-window cleanup scope: a group-by
 * change and a PARENT collapse both drop the nested windows. */
describe("GridGroupingsView — window cleanup scope (#2630)", () => {
  const bigRows = Array.from({ length: 600 }, (_, i) => ["g0", `v${i}`]);

  it("a group-by change drops the stale scroll window", async () => {
    const wrapper = mount(GridGroupingsView, {
      props: { columns: ["k", "v"], rows: bigRows },
    });
    await wrapper
      .get('[data-testid="groupings-group-header"]')
      .trigger("click");
    const el = wrapper.get('[data-testid="groupings-subgrid"]').element;
    el.scrollTop = 300 * 22;
    el.dispatchEvent(new Event("scroll"));
    await nextTick();
    // Regroup and come back WITHOUT a collapse toggle — the stale
    // `["g0"]|rows` window must not survive the expandedKeys reset.
    const col = wrapper.get('[data-testid="groupings-group-col"]');
    await col.setValue("1");
    await col.setValue("0");
    await wrapper
      .get('[data-testid="groupings-group-header"]')
      .trigger("click");
    const rows = wrapper.findAll(
      '[data-testid="groupings-subgrid"] tbody tr:not(.win-pad)',
    );
    expect(rows[0]!.text()).toContain("v0");
  });

  it("collapsing a group purges its nested subtables' windows", async () => {
    // Two levels: "a" → subgroups x (550 rows, windowed) / y (50).
    const nested = [
      ...Array.from({ length: 550 }, (_, i) => ["a", "x", `v${i}`]),
      ...Array.from({ length: 50 }, (_, i) => ["a", "y", `w${i}`]),
    ];
    const wrapper = mount(GridGroupingsView, {
      props: { columns: ["k", "s", "v"], rows: nested },
    });
    await wrapper
      .get('[data-testid="groupings-add-level"]')
      .trigger("click");
    const headers = () =>
      wrapper.findAll('[data-testid="groupings-group-header"]');
    await headers()[0]!.trigger("click"); // expand "a"
    await headers()[1]!.trigger("click"); // expand "x" → subtable
    const el = wrapper.get('[data-testid="groupings-subgrid"]').element;
    el.scrollTop = 300 * 22;
    el.dispatchEvent(new Event("scroll"));
    await nextTick();
    const rows = () =>
      wrapper.findAll(
        '[data-testid="groupings-subgrid"] tbody tr:not(.win-pad)',
      );
    expect(rows()[0]!.text()).toContain("v280");
    // Collapse the PARENT and re-expand it: the nested groups stay in
    // expandedKeys (pre-existing behaviour), and the nested scroll state
    // died with the parent (prefix purge, not exact-path only) — the
    // remounted subtable starts at row 0, not the stale row 280.
    await headers()[0]!.trigger("click");
    await headers()[0]!.trigger("click");
    expect(rows()[0]!.text()).toContain("v0");
  });
});
