<script setup lang="ts">
/**
 * Per-connection object search for the sidebar tree (#2074, Flutter parity:
 * Ctrl+F search + filtered/total count). The store already computes
 * `filteredRootsFor`; this box feeds it (debounced) and renders the count.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useObjectTreeStore, type TreeUiNode } from "../stores/objectTree";

const props = defineProps<{ connectionId: string }>();
const tree = useObjectTreeStore();

const input = ref<HTMLInputElement | null>(null);
const draft = ref(tree.stateOf(props.connectionId).filter);

// Debounce the store filter — the tree clone must not re-run per keystroke.
let timer: ReturnType<typeof setTimeout> | null = null;
watch(draft, (value) => {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    tree.setFilter(props.connectionId, value);
  }, 150);
});

function clear() {
  draft.value = "";
  if (timer !== null) clearTimeout(timer);
  tree.setFilter(props.connectionId, "");
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.stopPropagation();
    clear();
  }
}

function countAll(nodes: TreeUiNode[]): number {
  let n = nodes.length;
  for (const node of nodes) {
    if (node.children.s === "loaded") n += countAll(node.children.items);
  }
  return n;
}

function countMatches(nodes: TreeUiNode[], q: string): number {
  let n = 0;
  for (const node of nodes) {
    if (node.name.toLowerCase().includes(q)) n += 1;
    if (node.children.s === "loaded") n += countMatches(node.children.items, q);
  }
  return n;
}

const roots = computed(() => tree.stateOf(props.connectionId).roots);
const q = computed(() => draft.value.trim().toLowerCase());
const matched = computed(() =>
  q.value ? countMatches(roots.value, q.value) : 0,
);
const total = computed(() => countAll(roots.value));

// Ctrl/Cmd+F focuses this box; with several trees expanded the first mounted
// listener wins (the `defaultPrevented` guard stops the rest).
function onGlobalKeydown(e: KeyboardEvent) {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
  if (e.defaultPrevented) return;
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
    return;
  }
  e.preventDefault();
  input.value?.focus();
  input.value?.select();
}

onMounted(() => window.addEventListener("keydown", onGlobalKeydown));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onGlobalKeydown);
  if (timer !== null) clearTimeout(timer);
});
</script>

<template>
  <span class="tree-search">
    <span
      v-if="q"
      class="count"
      data-testid="tree-search-count"
      :aria-label="`${matched} of ${total} objects match`"
      >{{ matched }} / {{ total }}</span
    >
    <input
      ref="input"
      v-model="draft"
      class="search"
      type="search"
      placeholder="Search…"
      aria-label="Search objects"
      data-testid="tree-search"
      @keydown="onKeydown"
    />
  </span>
</template>

<style scoped>
.tree-search {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  margin: 0 8px;
}

.count {
  flex: none;
  font-family: var(--q-font-mono);
  font-size: 10px;
  color: var(--q-muted-foreground);
}

.search {
  flex: 1;
  min-width: 0;
  height: 22px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--q-border) 70%, transparent);
  background: var(--q-surface);
  color: var(--q-foreground);
  padding: 0 6px;
  font: inherit;
  font-size: 11px;
}
</style>