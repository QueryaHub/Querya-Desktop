//! #2624 (Жучка) — the beautiful tree: ONLY non-empty nodes. A group
//! whose children loaded empty hides entirely; the database/schema
//! level keeps at most one muted hint when it is empty as a whole.
import { createPinia, setActivePinia } from "pinia";
import { mount } from "@vue/test-utils";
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