<script setup lang="ts">
import { computed, ref } from "vue";
import {
  type SelectedObject,
  isRelationObjectKind,
  isSelectableTreeNode,
} from "../stores/shellNav";
import { useObjectTreeStore, type TreeUiNode } from "../stores/objectTree";
import { useConnectionsStore } from "../stores/connections";
import { QueryaIcon, iconForObjectNode, type QueryaIconName } from "./icons";
import QueryaButton from "./QueryaButton.vue";
import { capNodes, TREE_ROW_CAP } from "./treeSlice";
import {
  TREE_ICON_DB,
  TREE_ICON_ERROR,
  TREE_ICON_EXPAND,
  TREE_ICON_GROUP,
  TREE_ICON_LEAF,
} from "./treeTokens";

const props = defineProps<{
  nodes: TreeUiNode[];
  connectionId: string;
  selectedObject: SelectedObject | null;
  depth: number;
}>();

/**
 * Mount cap per tree level (#2046): a 1000-table schema expands to a
 * bounded slice until the user asks for the rest. A replaced node list
 * (filter / refresh) resets the state — "show all" must not leak into a
 * different result set.
 */
const tree = useObjectTreeStore();
const conns = useConnectionsStore();

const showAll = ref(false);

/* #2624 (Жучка): a beautiful tree shows ONLY non-empty nodes — a group
 * whose children loaded empty hides entirely (its row vanishes once the
 * emptiness is proven), and the database/schema level is the single
 * exception that keeps one muted hint instead. Consistent with the
 * redis active-only wire filter: empty renders nowhere. */
function provenEmpty(node: TreeUiNode): boolean {
  const kids = node.children;
  return (
    node.expandable &&
    kids.s === "loaded" &&
    kids.items.length === 0 &&
    node.kind !== "database" &&
    node.kind !== "schema"
  );
}

/** The kids that survive the empty-group filter — one predicate for the
 * mount cap and for the empty-hint rule below.
 * #2705: the filtered array is memoised on the children identity PLUS a
 * signature of every kid's proven-empty state — the template calls this
 * 2-3× per expanded row per re-render (v-else-if condition, showsEmptyHint,
 * the nested component's :nodes), and a kid loading empty later must still
 * invalidate the cache (the items array identity alone would not). The
 * signature pass allocates nothing; only a real state change re-filters. */
const NO_KIDS: TreeUiNode[] = [];
const kidsCache = new WeakMap<TreeUiNode[], TreeUiNode[]>();

function visibleKids(node: TreeUiNode): TreeUiNode[] {
  const kids = node.children;
  if (kids.s !== "loaded") return NO_KIDS;
  const items = kids.items;
  let count = 0;
  for (const c of items) if (!provenEmpty(c)) count++;
  const hit = kidsCache.get(items);
  if (hit != null && hit.length === count) {
    // Verify order-preserving membership — a kid whose OWN children
    // loaded (proving it empty) swaps items without changing identity,
    // so the cached array must be checked, not trusted. No allocation.
    let i = 0;
    let stale = false;
    for (const c of items) {
      if (provenEmpty(c)) continue;
      if (hit[i++] !== c) {
        stale = true;
        break;
      }
    }
    if (!stale) return hit;
  }
  const visible: TreeUiNode[] = new Array(count);
  let i = 0;
  for (const c of items) if (!provenEmpty(c)) visible[i++] = c;
  kidsCache.set(items, visible);
  return visible;
}

function showsEmptyHint(node: TreeUiNode): boolean {
  return (
    (node.kind === "database" || node.kind === "schema") &&
    node.children.s === "loaded" &&
    visibleKids(node).length === 0
  );
}

const capped = computed(() =>
  capNodes(
    props.nodes.filter((n) => !provenEmpty(n)),
    showAll.value,
  ),
);

/** #2630 — the memo dep for a node's children: the loaded items array
 * identity (undefined on every other state), so a reshape / refresh /
 * retry that swaps the array re-renders this row. */
function memoKids(node: TreeUiNode): TreeUiNode[] | undefined {
  return node.children.s === "loaded" ? node.children.items : undefined;
}
const hiddenCount = computed(() =>
  capped.value.hidden > 0 ? capped.value.hidden : 0,
);

const emit = defineEmits<{
  toggle: [node: TreeUiNode, e: MouseEvent];
  selectRelation: [node: TreeUiNode];
}>();

function isSelectable(node: TreeUiNode): boolean {
  // C50: one predicate, owned by shellNav — the panel and this tree no
  // longer carry private copies of the kind set.
  return isSelectableTreeNode(node);
}

/**
 * Leaf rows — everything below the schema / folder rows. Flutter paints
 * leaf lists with the leafList indent, the fixed 28px row extent and the
 * leaf glyph (pg_tree.dart:888-935); group rows size naturally with their
 * vertical padding (querya_connection_tree_row.dart:63).
 */
function isLeafKind(kind: TreeUiNode["kind"]): boolean {
  /* "database" rows are expandable group rows (#2109 — PG database level),
   * never leaves. #2109 review: the "schemas" group row
   * (_PgSchemasNode, connections_panel_pg_tree.dart:313) is a group row
   * too, and the tool rows (extension / foreign_data) carry group chrome
   * like the rows they sit beside (_PgDbToolRow,
   * connections_panel_pg_tree.dart:239-268) — not the leafList indent. */
  return (
    kind !== "schema" &&
    kind !== "folder" &&
    kind !== "database" &&
    kind !== "schemas" &&
    kind !== "extension" &&
    kind !== "foreign_data"
  );
}

/** PG database-level tool rows (Extensions / Foreign data) — Flutter
 * _PgDbToolRow: group-row chrome + a decorative trailing chevron. */
function isToolRow(node: TreeUiNode): boolean {
  return node.kind === "extension" || node.kind === "foreign_data";
}

/**
 * Database rows carry the database chrome (connections_panel_pg_tree.dart:141-155:
 * 14px glyph primary@0.7, 12px foreground label, verticalPadding 4). PG
 * ships an explicit "database" kind (#2109); MySQL still routes database
 * rows through the "schema" kind, so the connection driver decides there
 * (mysql.dart:458-470), and Postgres schema roots keep the schema chrome
 * (pg_tree.dart:513-518: 13px glyph primary@0.6).
 */
function isDatabaseRow(node: TreeUiNode): boolean {
  if (node.kind === "database") return true;
  return (
    node.kind === "schema" &&
    conns.byId.get(props.connectionId)?.driver === "mysql"
  );
}

/** Per-kind row chrome classes — folder rows muted, schema / database
 * rows foreground with tinted glyphs (the WIP muted ALL group rows;
 * Flutter differs per kind). #2109 review: the tool rows and the
 * "Schemas (N)" group row take the muted group chrome too
 * (connections_panel_pg_tree.dart:239-268, 313-330). */
/* #2705: shared frozen class arrays — the old literals allocated a fresh
   array per row per render for the same three shapes. */
const GROUP_CLASSES: string[] = ["group"];
const DB_ROW_CLASSES: string[] = ["db-row"];
const SCHEMA_ROW_CLASSES: string[] = ["schema-row"];
const PLAIN_CLASSES: string[] = [];

function nodeMainClasses(node: TreeUiNode): string[] {
  if (node.kind === "folder" || node.kind === "schemas" || isToolRow(node)) {
    return GROUP_CLASSES;
  }
  if (node.kind === "schema" || node.kind === "database") {
    return isDatabaseRow(node) ? DB_ROW_CLASSES : SCHEMA_ROW_CLASSES;
  }
  return PLAIN_CLASSES;
}

/** The glyph carries the kind — Flutter rows never paint a kind tag. */
function glyphName(node: TreeUiNode): QueryaIconName {
  return isDatabaseRow(node)
    ? "database"
    : iconForObjectNode(node.kind, node.name);
}

function glyphSize(node: TreeUiNode): number {
  if (isDatabaseRow(node)) return TREE_ICON_DB; // treeConnection — 14
  if (
    node.kind === "schema" ||
    node.kind === "folder" ||
    node.kind === "schemas" ||
    isToolRow(node)
  ) {
    return TREE_ICON_GROUP; // treeGroup — 13
  }
  return TREE_ICON_LEAF; // treeLeaf — 12
}

/** TreeLoadError Retry — back to idle, then re-fetch. The store action
 * resolves the ORIGINAL node by id (#2063 review). */
function retryChildren(node: TreeUiNode) {
  void tree.retryNode(props.connectionId, node.id);
}

/** Every focusable row button inside the whole tree (root + nested) —
 * arrow navigation walks this DOM-order list from any depth (#2142). */
function treeFocusables(li: HTMLElement): HTMLElement[] {
  const tree = li.closest(".tree");
  if (!tree) return [];
  return Array.from(tree.querySelectorAll<HTMLElement>(".node-main:not([disabled])"));
}

function onNodeKey(e: KeyboardEvent, node: TreeUiNode) {
  const li = e.currentTarget as HTMLElement;
  // Keydown bubbles and every ancestor li carries this handler: the
  // deepest li owns the press, ancestors bail — otherwise one ArrowDown
  // walks the focus list twice (#2142 review).
  if (li.querySelector(".kids")?.contains(e.target as Node)) return;
  const focusables = treeFocusables(li);
  if (!focusables.length) return;
  const active = document.activeElement as HTMLElement | null;
  const idx = active ? focusables.indexOf(active) : -1;
  const chev = li.querySelector<HTMLElement>(".chev");
  switch (e.key) {
    case "ArrowDown":
      e.preventDefault();
      focusables[Math.min(idx + 1, focusables.length - 1)]?.focus();
      break;
    case "ArrowUp":
      e.preventDefault();
      focusables[Math.max(idx - 1, 0)]?.focus();
      break;
    case "ArrowRight":
      if (!node.expandable) break;
      e.preventDefault();
      if (!node.expanded) {
        chev?.click();
      } else if (idx >= 0 && idx + 1 < focusables.length) {
        focusables[idx + 1]!.focus();
      }
      break;
    case "ArrowLeft":
      e.preventDefault();
      if (node.expandable && node.expanded) {
        chev?.click();
      } else if (idx > 0) {
        focusables[idx - 1]!.focus();
      }
      break;
    case "Enter":
      // #2650 — folder/schema rows are not selectable (their main button
      // is disabled, so a native Enter click never fires): Enter expands
      // them. Selectable relations keep Enter = select.
      if (node.expandable && !node.expanded && !isSelectable(node)) {
        e.preventDefault();
        chev?.click();
      }
      break;
    case "Home":
      e.preventDefault();
      focusables[0]?.focus();
      break;
    case "End":
      e.preventDefault();
      focusables[focusables.length - 1]!.focus();
      break;
  }
}

function isSelected(
  node: TreeUiNode,
  connectionId: string,
  selected: SelectedObject | null,
): boolean {
  if (!selected || selected.connectionId !== connectionId) return false;
  if (selected.objectId) return selected.objectId === node.id;
  return (
    isRelationObjectKind(node.kind) &&
    selected.name === node.name &&
    selected.kind === node.kind
  );
}

/* ── Expand / collapse height morph — QueryaAnimatedExpand parity ──────
 * Flutter morphs the children height over motionDuration(treeExpand) =
 * standard (200ms) with treeExpandCurve = enter (easeOutCubic), clipped
 * like Clip.hardEdge, and SKIPS the morph when the estimated child count
 * exceeds 24 or motion is off (querya_animated_expand.dart:38-60,
 * querya_motion.dart:25,44). The duration is read back from
 * --q-motion-standard so the Reduced (halved) / Off (zero) toggles in
 * motion.css collapse it exactly like Flutter's effectiveDuration. */

/** QueryaAnimatedExpand.skipSizeAnimationAbove / kConnectionTreeEagerThreshold. */
const TREE_ANIM_SKIP_ABOVE = 24;

/** #2667 — the token read was per-row (getComputedStyle forces a style
 * flush per call; 3.1% self-time on the expand frame). The value only
 * moves when the motion level does — `applyDom` writes `data-motion` on
 * every change, so the attribute is the invalidation key. */
let durationCache: { motion: string; ms: number } | null = null;

function expandDurationMs(): number {
  const motion = document.documentElement.dataset.motion ?? "";
  if (durationCache && durationCache.motion === motion) return durationCache.ms;
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue("--q-motion-standard")
    .trim();
  const n = Number.parseFloat(raw);
  const ms = Number.isNaN(n) ? 200 : raw.endsWith("ms") ? n : n * 1000;
  durationCache = { motion, ms };
  return ms;
}

function skipKidsMorph(node: TreeUiNode): boolean {
  const kids = node.children;
  return (
    expandDurationMs() <= 0 ||
    (kids.s === "loaded" && kids.items.length > TREE_ANIM_SKIP_ABOVE)
  );
}

/** #2667 — the hooks used to measure per row: every scrollHeight/
 * offsetHeight read interleaved with a height write forced its own
 * layout (~20 ms of the 62 ms expand frame, probe/diagnose-2667.mjs).
 * Jobs queue during the patch; ONE rAF flush does all reads before all
 * writes — a single layout pass for the whole batch, and the read phase
 * doubles as the commit that lets each transition start from 0 (the old
 * per-row `void offsetHeight` reflow). */
type MorphJob = { el: HTMLElement; enter: boolean; done: () => void };
const morphJobs: MorphJob[] = [];
let morphRaf = 0;

function scheduleMorphFlush() {
  if (morphRaf) return;
  morphRaf = requestAnimationFrame(() => {
    morphRaf = 0;
    const jobs = morphJobs.splice(0, morphJobs.length);
    if (!jobs.length) return;
    // Reads first — enter targets the content height, leave collapses
    // from the CURRENT height (an interrupted enter leaves a mid-morph
    // inline height; Flutter AnimatedSize parity).
    const heights = jobs.map((j) =>
      j.enter ? j.el.scrollHeight : j.el.offsetHeight,
    );
    // A fresh leave starts from `auto` (settleKids cleared the inline
    // height), and auto→0 does not interpolate — pin the MEASURED height
    // transition-off first so the collapse animates H→0 instead of
    // snapping. One reflow between the pin and the animated write.
    jobs.forEach((j, i) => {
      if (!j.enter) {
        j.el.style.transition = "none";
        j.el.style.height = `${heights[i]}px`;
      }
    });
    void document.documentElement.offsetHeight;
    jobs.forEach((j, i) => {
      j.el.style.transition =
        "height var(--q-motion-standard) var(--q-motion-ease-enter)";
      j.el.style.height = j.enter ? `${heights[i]}px` : "0px";
      settleKids(j.el, j.done);
    });
  });
}

function onKidsEnter(el: Element, done: () => void, node: TreeUiNode) {
  if (skipKidsMorph(node)) return done();
  const html = el as HTMLElement;
  html.style.overflow = "hidden"; // Clip.hardEdge parity
  html.style.height = "0px";
  morphJobs.push({ el: html, enter: true, done });
  scheduleMorphFlush();
}

function onKidsLeave(el: Element, done: () => void, node: TreeUiNode) {
  if (skipKidsMorph(node)) return done();
  const html = el as HTMLElement;
  html.style.overflow = "hidden";
  morphJobs.push({ el: html, enter: false, done });
  scheduleMorphFlush();
}

/** Clear the inline morph styles once the transition lands; the timeout
 * guards a zero-height morph, which never fires transitionend. The event
 * guard ignores transitions that bubble from descendants or belong to a
 * different property — only this element's own `height` settles the morph
 * (#2063 review). */
function settleKids(html: HTMLElement, done: () => void) {
  let settled = false;
  const finish = (ev?: TransitionEvent) => {
    if (settled) return;
    if (ev && (ev.target !== html || ev.propertyName !== "height")) return;
    settled = true;
    html.style.transition = "";
    html.style.height = "";
    html.style.overflow = "";
    done();
  };
  html.addEventListener("transitionend", finish as EventListener, {
    once: true,
  });
  window.setTimeout(() => finish(), expandDurationMs() + 60);
}
</script>

<template>
  <!-- #2630 — row-level memo: the store mutates node fields IN PLACE, so
       one node's expand re-runs this component's render for the whole
       level; v-memo keeps every row whose inputs did not change out of
       the patch — "expand one node re-renders ONE row, not the tree".
       Deps: node identity (refresh / redis reshape swap node objects),
       the mutated expand + children fields, and the selection (it is a
       prop the nested levels receive — skipping a row would strand its
       subtree with a stale highlight). -->
  <li
    v-for="node in capped.visible"
    :key="node.id"
    v-memo="[node, node.expanded, node.children.s, memoKids(node), selectedObject]"
    class="node"
    role="treeitem"
    :aria-level="depth + 1"
    :aria-expanded="node.expandable ? node.expanded : undefined"
    :aria-selected="isSelected(node, connectionId, selectedObject) || undefined"
    :style="{ '--depth': depth }"
    @keydown="onNodeKey($event, node)"
  >
    <div
      class="node-row"
      :class="{
        leaf: isLeafKind(node.kind),
        selected: isSelected(node, connectionId, selectedObject),
      }"
      :data-tip="node.name.length >= 28 ? node.name : undefined"
      data-tip-pos="bottom-start"
    >
      <button
        v-if="node.expandable"
        type="button"
        class="chev"
        :aria-expanded="node.expanded"
        :aria-label="`${node.expanded ? 'Collapse' : 'Expand'} ${node.name}`"
        @click="emit('toggle', node, $event)"
      >
        <QueryaIcon class="chev-glyph" name="chevronRight" :size="TREE_ICON_EXPAND" />
      </button>
      <span v-else class="chev-spacer" />
      <button
        type="button"
        class="node-main"
        :class="nodeMainClasses(node)"
        :disabled="!isSelectable(node)"
        @click="isSelectable(node) && emit('selectRelation', node)"
      >
        <QueryaIcon class="glyph" :name="glyphName(node)" :size="glyphSize(node)" />
        <!-- Tooltip when the label is long enough to truncate
             (querya_connection_tree_row.dart:30,40 — _tooltipMinLength 28). -->
        <span class="name">{{ node.name }}</span>
        <!-- #2624 — the driver's metadata badge (key type, doc count,
             key count): data on the node, never a per-driver row fork. -->
        <span v-if="node.badge" class="badge">{{ node.badge }}</span>
      </button>
      <!-- #2109 — Flutter's _PgDbToolRow trails a muted expandClosed
           chevron (connections_panel_pg_tree.dart:248-253): decorative —
           the row opens its detail pane on tap, it never expands. -->
      <QueryaIcon
        v-if="isToolRow(node)"
        class="tool-chev"
        name="chevronRight"
        :size="TREE_ICON_EXPAND"
      />
    </div>
    <Transition
      :css="false"
      @enter="(el, done) => onKidsEnter(el, done, node)"
      @leave="(el, done) => onKidsLeave(el, done, node)"
    >
      <ul v-if="node.expanded" class="kids" role="group">
        <li v-if="node.children.s === 'loading'" class="loading-row">
          <span class="spinner" aria-hidden="true" />
          Loading…
        </li>
        <li v-else-if="node.children.s === 'error'" class="error-row">
          <span class="err-title">
            <QueryaIcon class="err-ico" name="error" :size="TREE_ICON_ERROR" />
            <span class="err-title-text">Could not load</span>
          </span>
          <span class="err-msg">{{ node.children.message }}</span>
          <QueryaButton
            class="err-retry"
            variant="ghost"
            size="md"
            @click="retryChildren(node)"
          >
            Retry
          </QueryaButton>
        </li>
        <SqlObjectTreeNodes
          v-else-if="
            node.children.s === 'loaded' &&
            visibleKids(node).length &&
            !showsEmptyHint(node)
          "
          :nodes="node.children.items"
          :connection-id="connectionId"
          :selected-object="selectedObject"
          :depth="depth + 1"
          @toggle="(n, e) => emit('toggle', n, e)"
          @select-relation="(n) => emit('selectRelation', n)"
        />
        <!-- #2624 (Жучка): ONE muted hint, database/schema level only,
             and only when the whole thing is empty — every other empty
             group hid entirely above. -->
        <li
          v-else-if="showsEmptyHint(node)"
          class="empty-db-row"
          data-testid="tree-empty-hint"
        >
          {{ node.kind === "schema" ? "Schema is empty" : "Database is empty" }}
        </li>
      </ul>
    </Transition>
  </li>
  <li v-if="hiddenCount > 0" class="col muted" data-testid="tree-show-more">
    <button type="button" class="more" @click="showAll = true">
      Show {{ hiddenCount }} more… ({{ TREE_ROW_CAP }}+{{ hiddenCount }})
    </button>
  </li>
</template>

<style scoped>
/* Tree metrics/colors come from the shared --q-tree-* tokens
 * (styles/tokens.css, Flutter QueryaTreeTokens parity #2063); icon
 * pixel sizes from ui/treeTokens.ts (QueryaIconSizes parity). */

.node {
  list-style: none;
  /* #2667 — the sidebar shows ~25 of a fully-expanded tree's rows (the
     gate expands all five: ~500 mounted). content-visibility skips
     layout/paint/style for the off-screen ones; `auto` keeps the last
     rendered size for the scrollbar estimate, the fallback is the row
     extent token. The height morph measures on-screen rows only. */
  content-visibility: auto;
  contain-intrinsic-size: auto var(--q-tree-row-h);
}

/* #2632: rows carrying the house tooltip shed paint containment
   (#2293 H11) — the bubble hangs below the 28px row and must not be
   clipped; layout containment (the half that matters for row hover
   repaints) stays. */
.node-row[data-tip] {
  contain: layout;
}

.node-row {
  display: flex;
  align-items: center;
  gap: 2px;
  /* Flutter QueryaTreeTokens.indent — 16px per level (was 10px). */
  padding-inline-start: calc(var(--depth, 0) * var(--q-tree-indent));
  border-radius: var(--q-tree-row-radius);
  /* Selection / hover cross-fade — Flutter _selectionChrome AnimatedContainer
   * (querya_connection_tree_row.dart:328-356): motionDuration(fast) 120ms +
   * standardCurve. --q-motion-fast / --q-motion-ease mirror those tokens,
   * and Reduced / Off collapse the duration through motion.css. */
  transition: background var(--q-motion-fast) var(--q-motion-ease),
    box-shadow var(--q-motion-fast) var(--q-motion-ease);
}

/* LEAF rows only — kConnectionTreeRowExtent 28 is the leaf list's
 * itemExtent (connections_panel.dart:124 → pg_tree.dart:894,
 * mysql.dart:719, sqlite.dart:483); schema / folder rows render at natural
 * height with their vertical padding. Leaf lists also sit leafList − indent
 * past their group row (pg_tree.dart:890 QueryaTreeIndentGuide(leading:
 * leafList − indent)), which lands them at the leafList 26px indent. */
.node-row.leaf {
  padding-inline-start: calc(
    var(--depth, 0) * var(--q-tree-indent) + var(--q-tree-leaf-list) -
      var(--q-tree-indent)
  );
  min-height: var(--q-tree-row-h);
}

/* Hover + selection live on the whole row (chevron + glyph + name):
 * Flutter's QueryaConnectionTreeRow paints one InkWell / selection
 * chrome around the entire row, not just the label. Hover primary@0.07,
 * selected fill primary@0.12 + 1px border primary@0.35, label w600.
 * The border is an inset shadow so selection never shifts the row. */
.node-row:hover {
  background: var(--q-tree-row-hover);
}

.node-row.selected {
  background: var(--q-tree-row-selected);
  box-shadow: inset 0 0 0 1px var(--q-tree-row-selected-border);
}

/* C49: .selected outlives .hover at equal specificity — mirror the
   sidebar and give the selected row its own hover step. */
.node-row.selected:hover {
  background: color-mix(in srgb, var(--q-primary) 16%, transparent);
}

/* Keyboard-focus tint — InkWell focusColor primary@0.14
 * (querya_connection_tree_row.dart:130). Deliberately AFTER .selected in
 * source order: the Material ink draws over the selection decoration. */
.node-row:focus-within {
  background: var(--q-tree-row-focus);
}

.chev,
.chev-spacer {
  width: 18px;
  height: 18px;
  flex: 0 0 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  cursor: pointer;
  padding: 0;
}

.chev-spacer {
  cursor: default;
}

/* #2109 — the tool rows' trailing chevron: same 18px slot and muted
 * colour as the leading chevron (connections_panel_pg_tree.dart:248-253
 * — QueryaIcons.expandClosed, mutedForeground, treeExpand size). */
.tool-chev {
  flex: 0 0 18px;
  width: 18px;
  color: var(--q-muted-foreground);
}

/* AnimatedRotation parity: one chevron_right glyph rotating 90° on
 * toggle — Flutter never swaps the icon, it rotates (treeExpand
 * 200ms, easeOutCubic = --q-motion-ease-enter). Motion Reduced / Off
 * collapse the duration through the --q-motion-* vars. */
.chev-glyph {
  transition: transform var(--q-motion-standard) var(--q-motion-ease-enter);
}

.chev[aria-expanded="true"] .chev-glyph {
  transform: rotate(90deg);
}

.node-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px; /* Flutter Gap(6) icon → label */
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  /* Leaf + folder row labels are 11px (pg_tree.dart:844-849, 931-934);
   * schema / database rows are 12px (.schema-row / .db-row below). */
  font-size: 11px;
  text-align: start;
  /* Leaf-row verticalPadding 2 (pg_tree.dart:935); group rows override. */
  padding: 2px var(--q-space-1);
  border-radius: var(--q-tree-row-radius);
  cursor: pointer;
}

.node-main:disabled {
  cursor: default;
}

/* Leaf glyph: 12px primary@0.5 (QueryaTreeTokens.leafIconColor; the
 * size arrives via the icon prop). */
.glyph {
  color: var(--q-tree-leaf-icon);
}

/* Folder rows (Tables / Views / …): 13px muted glyph + muted 11px label
 * (pg_tree.dart:844-849), verticalPadding 3 = QueryaConnectionTreeRow
 * default (querya_connection_tree_row.dart:63). */
.node-main.group {
  padding: 3px var(--q-space-1);
}

.node-main.group .glyph {
  color: var(--q-muted-foreground);
}

.node-main.group .name {
  color: var(--q-muted-foreground);
}

/* Schema rows — foreground 12px label + 13px glyph primary@0.6
 * (pg_tree.dart:513-518), verticalPadding 3 (row default). */
.node-main.schema-row {
  padding: 3px var(--q-space-1);
  font-size: 12px;
}

.node-main.schema-row .glyph {
  color: var(--q-tree-schema-icon);
}

/* Database rows (PG "database" kind #2109; MySQL roots still ride the
 * "schema" kind — the driver decides): foreground 12px + 14px glyph
 * primary@0.7, verticalPadding 4 (connections_panel_pg_tree.dart:141-155,
 * mysql.dart:458-470). */
.node-main.db-row {
  padding: var(--q-space-1) var(--q-space-1);
  font-size: 12px;
}

.node-main.db-row .glyph {
  color: var(--q-tree-db-icon);
}

/* Selected row: glyph turns primary and the label goes w600
 * (QueryaConnectionTreeRow._selectionChrome + label copyWith). After the
 * per-kind rules so selection always wins the glyph tint. */
.node-row.selected .glyph {
  color: var(--q-primary);
}

.node-row.selected .name {
  font-weight: 600;
  color: var(--q-foreground);
}

/* Unselected labels keep the caller's weight — 400
 * (querya_connection_tree_row.dart:166-175, w600 only on selection). */
.name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* #2624 — the driver metadata badge (key type, doc count): muted,
 * tabular, never wrapping — the name keeps the ellipsis priority. */
.badge {
  flex: 0 0 auto;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--q-muted-foreground);
  white-space: nowrap;
}

/* Indent guides — Flutter QueryaTreeIndentGuide: one 1px line per
 * ancestor band, guideInset inside each band, borderSubtle @ 0.15.
 * The gradient tile is (depth + 1) bands wide, so exactly depth + 1
 * lines paint across the whole children block — including the
 * loading / error / empty rows below. */
.kids {
  list-style: none;
  margin: 0;
  padding: 0;
  background-image: repeating-linear-gradient(
    to right,
    var(--q-tree-guide) 0 1px,
    transparent 1px var(--q-tree-indent)
  );
  background-position: var(--q-tree-guide-inset) 0;
  background-size: calc((var(--depth, 0) + 1) * var(--q-tree-indent)) 100%;
  background-repeat: no-repeat;
}

/* #2754: the gradient tile has no logical direction, so the RTL mirror
   of the padding-inline-start indent rides an explicit override — the
   tile anchors to the inline end and paints leftward. Dormant until a
   locale #2 sets dir=rtl. */
[dir="rtl"] .kids {
  background-image: repeating-linear-gradient(
    to left,
    var(--q-tree-guide) 0 1px,
    transparent 1px var(--q-tree-indent)
  );
  background-position: right var(--q-tree-guide-inset) top;
}

/* ConnectionTreeLoadingRow.nested — spinner 10px stroke 1.5 + Gap(6) +
 * "Loading…" 12px muted, padding left 24 / top+bottom 2
 * (connection_tree_loading_row.dart:9-52; QueryaTreeTokens
 * loadingPaddingNested). The connection variant (12px spinner, left 28,
 * vp 4) renders at the tree root in ConnectionsPanel. */
.loading-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-block: 2px;
  padding-inline: var(--q-space-1);
  padding-inline-start: var(--q-tree-error-nested);
  font-size: 12px;
  color: var(--q-muted-foreground);
}

/* QueryaSpinner parity — CircularProgressIndicator: accent-coloured arc
 * on a faint track, stroke 1.5 (querya_spinner.dart:57-66). */
.spinner {
  width: var(--q-tree-spinner-nested);
  height: var(--q-tree-spinner-nested);
  border: var(--q-tree-spinner-stroke) solid color-mix(in srgb, var(--q-primary) 35%, transparent);
  border-top-color: var(--q-primary);
  border-radius: 999px;
  animation: tree-spin 0.7s linear infinite;
  flex: 0 0 auto;
}

@keyframes tree-spin {
  to {
    transform: rotate(360deg);
  }
}

/* TreeLoadError port (tree_load_error.dart:39-88) — error icon 14
 * destructive + 12px destructive title, 11px muted message, ghost Retry;
 * errorPaddingNested = left 24 / top 4 / bottom 8
 * (querya_tree_tokens.dart:53-63). */
.error-row {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  padding-block: var(--q-space-1) var(--q-space-2);
  padding-inline: var(--q-space-1);
  padding-inline-start: var(--q-tree-error-nested);
}

.err-title {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--q-destructive);
  font-size: 12px;
}

/* Title: maxLines 2 + ellipsis (tree_load_error.dart:57-66). */
.err-title-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.err-msg {
  margin-top: 6px; /* Gap(6) after the title row */
  font-size: 11px; /* detailFontSize */
  line-height: 1.35;
  color: var(--q-muted-foreground);
}

.err-retry {
  margin-top: 6px; /* SizedBox(height: 6) before the Retry button */
}

/* "Database is empty" — 12px muted, left 12 / top 4 / bottom 4
 * (connections_panel_sqlite.dart:338-344). */
.empty-db-row {
  padding-block: var(--q-space-1);
  padding-inline: var(--q-space-1);
  padding-inline-start: var(--q-space-3);
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.col {
  /* "Show N more" extends the capped leaf list — align it with the leaf
   * rows one band in (--depth is inherited from the group's node; the
   * leafList − indent offset matches .node-row.leaf). */
  padding-block: 2px;
  padding-inline: var(--q-space-2);
  padding-inline-start: calc(
    (var(--depth, 0) + 1) * var(--q-tree-indent) + var(--q-tree-leaf-list) -
      var(--q-tree-indent)
  );
  font-size: 11px;
}

.muted {
  color: var(--q-muted-foreground);
}

.more {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-primary);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  padding: 2px var(--q-space-2);
  border-radius: var(--q-tree-row-radius);
}

.more:hover {
  background: var(--q-tree-row-hover);
}
</style>