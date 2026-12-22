//! #2630 render bench — the cost of expanding ONE tree node and of
//! scrolling a large groupings subtable. Run: `pnpm vitest bench`.
//! jsdom timings are a scope proxy (no real frame clock): the numbers
//! measure how much work a toggle/scroll re-renders, which is exactly
//! the "1 row, not the whole tree" contract of the issue.
import { describe, it } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick, reactive } from "vue";
import type { TreeUiNode } from "../stores/objectTree";
import SqlObjectTreeNodes from "./SqlObjectTreeNodes.vue";
import GridGroupingsView from "./GridGroupingsView.vue";

function node(
  id: string,
  name: string,
  kind: TreeUiNode["kind"],
  children: TreeUiNode["children"],
  expandable: boolean,
): TreeUiNode {
  return {
    id,
    name,
    kind,
    parent_id: null,
    expandable,
    expanded: false,
    children,
  } as TreeUiNode;
}

function loaded(items: TreeUiNode[]): TreeUiNode["children"] {
  return { s: "loaded", items };
}

/* ── Tree: one 1000-table schema level, toggle one row ─────────────── */
describe("tree expand — one node of a 1000-row level (#2630)", () => {
  setActivePinia(createPinia());
  const tables = Array.from({ length: 1000 }, (_, i) =>
    node(`t:${i}`, `table_${i}`, "table", loaded([]), false),
  );
  // reactive() — production nodes come from the pinia store; a plain
  // array would track nothing and the toggle would re-render nothing.
  const roots: TreeUiNode[] = reactive([
    node(
      "g:public",
      "Public",
      "folder",
      loaded(
        Array.from({ length: 20 }, (_, i) =>
          node(`c:${i}`, `col_${i}`, "column", loaded([]), false),
        ),
      ),
      true,
    ),
    ...tables,
  ]);
  // The toggled row (the reactive PROXY — mutating the raw object
  // tracks nothing): a group with 20 loaded columns behind it — the
  // expand mounts a nested level while 299 sibling rows must stay put.
  const group = roots[0]!;
  let wrapper: ReturnType<typeof mount> | null = null;

  // vitest 5: `bench` is a test-context fixture (register + .run()), no
  // longer a top-level export — #2734 wave 1.
  it("toggle expand of one row", async ({ bench }) => {
    await bench("toggle expand of one row", async () => {
      if (!wrapper) {
        wrapper = mount(SqlObjectTreeNodes, {
          props: {
            nodes: roots,
            connectionId: "c1",
            selectedObject: null,
            depth: 0,
          },
        });
        await nextTick();
      }
      group.expanded = !group.expanded;
      await nextTick();
    }).run();
  });
});

/* ── Grid: mount + scroll a 5000-row groupings subtable ─────────────── */
describe("groupings subtable — a 5000-row group (#2630)", () => {
  setActivePinia(createPinia());
  const rows = Array.from({ length: 5000 }, (_, i) => ["g0", `v${i}`]);
  let wrapper: ReturnType<typeof mount> | null = null;
  let el: HTMLElement | null = null;

  async function mounted() {
    if (!wrapper) {
      wrapper = mount(GridGroupingsView, {
        props: { columns: ["k", "v"], rows },
      });
      await nextTick();
      await wrapper
        .get('[data-testid="groupings-group-header"]')
        .trigger("click");
      await nextTick();
      el = wrapper.get('[data-testid="groupings-subgrid"]').element as HTMLElement;
    }
  }

  it("mount + expand the 5000-row group", async ({ bench }) => {
    await bench("mount + expand the 5000-row group", async () => {
      const w = mount(GridGroupingsView, {
        props: { columns: ["k", "v"], rows },
      });
      await nextTick();
      await w.get('[data-testid="groupings-group-header"]').trigger("click");
      await nextTick();
      w.unmount();
    }).run();
  });

  it("scroll the subtable one viewport", async ({ bench }) => {
    await bench("scroll the subtable one viewport", async () => {
      await mounted();
      el!.scrollTop += 220;
      el!.dispatchEvent(new Event("scroll"));
      await nextTick();
    }).run();
  });
});