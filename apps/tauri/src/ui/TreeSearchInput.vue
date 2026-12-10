<script setup lang="ts">
/**
 * Per-connection object search for the sidebar tree (#2074, Flutter parity:
 * Ctrl+F search + filtered/total count). The store already computes
 * `filteredRootsFor`; this box feeds it (debounced) and renders the count.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useObjectTreeStore } from "../stores/objectTree";
import { countAll, countMatches } from "./treeSearch";

const props = defineProps<{ connectionId: string }>();
const tree = useObjectTreeStore();

const input = ref<HTMLInputElement | null>(null);
const draft = ref(tree.stateOf(props.connectionId).filter);

// Debounce the store filter — the tree clone must not re-run per keystroke.
// #2286 S3: the counter walks the whole tree too, so it rides the SAME
// debounce — typing costs one walk per pause, not per character.
const debouncedQ = ref("");
let timer: ReturnType<typeof setTimeout> | null = null;
watch(draft, (value) => {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    tree.setFilter(props.connectionId, value);
    debouncedQ.value = value.trim().toLowerCase();
  }, 150);
});

function clear() {
  draft.value = "";
  if (timer !== null) clearTimeout(timer);
  tree.setFilter(props.connectionId, "");
  debouncedQ.value = "";
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.stopPropagation();
    clear();
  }
}

// Audit C51: the counter logic lives in treeSearch.ts (unit-tested) —
// this component only feeds it.
// #2286 S9: peek, not stateOf — no store write during computed evaluation.
const roots = computed(
  () => tree.peek(props.connectionId)?.roots ?? [],
);
const matched = computed(() =>
  debouncedQ.value ? countMatches(roots.value, debouncedQ.value) : 0,
);
const total = computed(() => countAll(roots.value));

// Ctrl/Cmd+F focuses this box; with several trees expanded the first mounted
// listener wins (the `defaultPrevented` guard stops the rest).
function onGlobalKeydown(e: KeyboardEvent) {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
  if (e.defaultPrevented) return;
  // A text target owns the key — the SQL editor (CodeMirror contenteditable),
  // a grid cell or any input keeps its own find semantics (#2063 review,
  // mirrors the ConnectionsPanel gate; isContentEditable covers the
  // editor's contenteditable div, which tagName alone misses).
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.isContentEditable)
  ) {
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
      v-if="debouncedQ"
      class="count"
      data-testid="tree-search-count"
      :aria-label="`${matched} of ${total} loaded nodes match`"
      :title="`Matches among loaded nodes — expand a schema or re-run the query to widen the search`"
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