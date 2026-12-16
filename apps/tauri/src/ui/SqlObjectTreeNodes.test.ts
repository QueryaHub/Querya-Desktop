//! #2624 (Жучка) — the beautiful tree: ONLY non-empty nodes. A group
//! whose children loaded empty hides entirely; the database/schema
//! level keeps at most one muted hint when it is empty as a whole.
import { createPinia, setActivePinia } from "pinia";
import { mount } from "@vue/test-utils";
import { nextTick, reactive } from "vue";
import { beforeEach, describe, expect, it } from "vitest";
import type { TreeUiNode } from "../stores/objectTree";
import SqlObjectTreeNodes from "./SqlObjectTreeNodes.vue";

function node(
  id: string,
  name: string,
  kind: TreeUiNode["kind"],
  children: TreeUiNode["children"],
  expandable = true,
): TreeUiNode {
  return {
    id,
    name,
    kind,
    parent_id: null,
    expandable,
    expanded: children.s === "loaded",
    children,
  } as TreeUiNode;
}

function loaded(items: TreeUiNode[]): TreeUiNode["children"] {
  return { s: "loaded", items };
}

function mountTree(nodes: TreeUiNode[]) {
  return mount(SqlObjectTreeNodes, {
    props: { nodes, connectionId: "c1", selectedObject: null, depth: 0 },
  });
}

describe("SqlObjectTreeNodes — empty groups hide (#2624)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("hides a group whose children loaded empty", () => {
    const views = node("s:views", "Views", "view", loaded([]));
    const tables = node("s:tables", "Tables", "table", loaded([]), false);
    const wrapper = mountTree([views, tables]);
    expect(wrapper.text()).not.toContain("Views");
    // an unexpanded empty group is still discoverable (idle children)
    const idle = node("s:fn", "Functions", "function", { s: "idle" });
    expect(mountTree([idle]).text()).toContain("Functions");
  });

  it("keeps ONE muted hint for a schema empty as a whole", () => {
    const schema = node("db:analytics:schema", "analytics", "schema", loaded([]));
    const wrapper = mountTree([schema]);
    const hints = wrapper.findAll('[data-testid="tree-empty-hint"]');
    expect(hints).toHaveLength(1);
    expect(hints[0]!.text()).toBe("Schema is empty");
    expect(wrapper.text()).not.toContain("Database is empty");
  });

  it("bubbles the hint up: a database whose every group is empty", () => {
    const views = node("a:views", "Views", "view", loaded([]));
    const db = node("db:analytics", "analytics", "database", loaded([views]));
    const wrapper = mountTree([db]);
    expect(wrapper.text()).toContain("analytics");
    expect(wrapper.text()).not.toContain("Views");
    expect(wrapper.findAll('[data-testid="tree-empty-hint"]')).toHaveLength(1);
  });

  it("renders a non-empty group with its kids and no hint", () => {
    const leaf = node("a:users", "users", "table", loaded([]), false);
    const folder = node("a:tables", "Tables", "folder", loaded([leaf]));
    const wrapper = mountTree([folder]);
    expect(wrapper.text()).toContain("Tables");
    expect(wrapper.text()).toContain("users");
    expect(wrapper.findAll('[data-testid="tree-empty-hint"]')).toHaveLength(0);
  });
});
/* ── #2630 — row-level memo: the v-memo deps must cover every mutation
 * the store makes in place, so a re-render never strands a stale row. ── */
describe("SqlObjectTreeNodes — row memo (#2630)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("expanding one node shows its kids and leaves siblings rendered", async () => {
    const kids = [node("c:1", "col_one", "column", loaded([]), false)];
    const parent = reactive(
      node("g:public", "Public", "folder", loaded(kids), true),
    );
    // The helper pre-expands loaded nodes — start collapsed to watch
    // the expand render its kids.
    parent.expanded = false;
    const sibling = node("v:logs", "Logs", "view", loaded([]), false);
    const wrapper = mountTree(reactive([parent, sibling]));
    expect(wrapper.text()).not.toContain("col_one");
    parent.expanded = true;
    await nextTick();
    expect(wrapper.text()).toContain("col_one");
    expect(wrapper.text()).toContain("Logs");
    parent.expanded = false;
    await nextTick();
    expect(wrapper.text()).not.toContain("col_one");
  });

  it("moves the selection highlight when the selected object changes", async () => {
    const a = node("t:a", "alpha", "table", loaded([]), false);
    const b = node("t:b", "beta", "table", loaded([]), false);
    const wrapper = mountTree(reactive([a, b]));
    const select = (objectId: string, name: string) =>
      wrapper.setProps({
        selectedObject: { connectionId: "c1", name, kind: "table", objectId },
      });
    await select("t:b", "beta");
    expect(wrapper.findAll(".node-row.selected")).toHaveLength(1);
    expect(wrapper.get(".node-row.selected").text()).toContain("beta");
    await select("t:a", "alpha");
    expect(wrapper.get(".node-row.selected").text()).toContain("alpha");
  });

  it("re-renders a row when the store replaces the node object", async () => {
    const a = node("t:a", "alpha", "table", loaded([]), false);
    const wrapper = mountTree(reactive([a]));
    await wrapper.setProps({ nodes: reactive([{ ...a, name: "alpha_v2" }]) });
    expect(wrapper.text()).toContain("alpha_v2");
  });

  it("swaps a reshaped children array (redis reshape parity)", async () => {
    const k1 = node("k:1", "key_one", "key", loaded([]), false);
    const k2 = node("k:2", "key_two", "key", loaded([]), false);
    const parent = reactive(
      node("db:0", "0", "database", loaded([k1]), true),
    );
    parent.expanded = true;
    const wrapper = mountTree(reactive([parent]));
    expect(wrapper.text()).toContain("key_one");
    parent.children = loaded([k2]);
    await nextTick();
    expect(wrapper.text()).toContain("key_two");
    expect(wrapper.text()).not.toContain("key_one");
  });
});
