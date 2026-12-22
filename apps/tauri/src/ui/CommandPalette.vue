<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import { QueryaIcon } from "./icons";
import {
  filterCommands,
  objectPrefixQuery,
  type AppCommand,
} from "../commands/registry";

const props = defineProps<{
  open: boolean;
  commands: AppCommand[];
}>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef, undefined, () => emit("close"));

/** `openSwitcher` carries the text after the `#`/`@` prefix (#2099). */
const emit = defineEmits<{
  close: [];
  openSwitcher: [query: string];
}>();

const query = ref("");
const selected = ref(0);
const input = ref<HTMLInputElement | null>(null);

/** The `#`/`@` object prefix (Flutter `_objectPrefix`) — when set, the
 * list is replaced by the QuickSwitcher hand-off hint. */
const prefixRest = computed(() => objectPrefixQuery(query.value));

const hits = computed(() =>
  prefixRest.value !== null
    ? []
    : filterCommands(props.commands, query.value),
);

/** Flutter `CommandMatchHighlight` parity — bold/primary span on the first
 * case-insensitive query hit of the title.
 * #2709 — the lowercased title is stamped per command identity and the
 * lowercased query once per change; titleParts runs per row per keystroke,
 * so both toLowerCase calls used to run inside the render loop. */
type TitlePart = { text: string; hit: boolean };
const lowerTitleCache = new WeakMap<AppCommand, string>();
function lowerTitle(cmd: AppCommand): string {
  let t = lowerTitleCache.get(cmd);
  if (t === undefined) {
    t = cmd.title.toLowerCase();
    lowerTitleCache.set(cmd, t);
  }
  return t;
}
const lowerQuery = computed(() => query.value.trim().toLowerCase());
function titleParts(cmd: AppCommand): TitlePart[] {
  const text = cmd.title;
  const q = lowerQuery.value;
  if (!q) return [{ text, hit: false }];
  const i = lowerTitle(cmd).indexOf(q);
  if (i < 0) return [{ text, hit: false }];
  return [
    { text: text.slice(0, i), hit: false },
    { text: text.slice(i, i + q.length), hit: true },
    { text: text.slice(i + q.length), hit: false },
  ];
}

/** Flutter `_PrefixHint` label. */
const hintLabel = computed(() => {
  const rest = prefixRest.value?.trim() ?? "";
  return rest ? `Go to “${rest}”` : "Open Quick Switcher";
});

/** id of the highlighted option — the input's aria-activedescendant (#2141). */
const activeDescendant = computed(() => {
  const cmd = hits.value[selected.value];
  return cmd ? `palette-opt-${cmd.id}` : undefined;
});

// Keep the highlighted row visible: 50 hits inside a 320px max-height list
// scroll away from the selection otherwise (#2141). #2293 H12: only the
// KEYBOARD selection needs the scroll — hovering a hit fires this watch
// per row, and the querySelector+scrollIntoView pair was per mouse move.
let scrollActive = false;
watch(selected, async () => {
  if (!scrollActive) return;
  scrollActive = false;
  await nextTick();
  overlayRef.value
    ?.querySelector(`[data-idx="${selected.value}"]`)
    ?.scrollIntoView({ block: "nearest" });
});

watch(
  () => props.open,
  async (v) => {
    if (!v) return;
    query.value = "";
    selected.value = 0;
    await nextTick();
    input.value?.focus();
  },
);

watch(hits, () => {
  selected.value = 0;
  // #2293 review: the reset lands on the top row — consume any stale
  // armed flag so the next HOVER does not scroll.
  scrollActive = false;
});

function runSelected() {
  // The prefix hands off to the QuickSwitcher with the rest verbatim
  // (Flutter `_openQuickSwitcher`) — Enter or a hint click.
  if (prefixRest.value !== null) {
    const rest = prefixRest.value;
    emit("close");
    emit("openSwitcher", rest);
    return;
  }
  const cmd = hits.value[selected.value];
  if (!cmd) return;
  emit("close");
  cmd.run();
}

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    // #2293 review: arm the scroll only when the clamp actually moves —
    // a flag armed at the list edge would fire on the next HOVER.
    const next = Math.min(selected.value + 1, hits.value.length - 1);
    if (next !== selected.value) {
      scrollActive = true;
      selected.value = next;
    }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    const next = Math.max(selected.value - 1, 0);
    if (next !== selected.value) {
      scrollActive = true;
      selected.value = next;
    }
  } else if (e.key === "Enter") {
    e.preventDefault();
    runSelected();
  }
}

onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => window.removeEventListener("keydown", onKey, true));
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="command-palette"
    @click.self="emit('close')"
  >
    <div class="palette q-dialog-card" role="dialog" aria-modal="true" aria-label="Command palette">
      <input
        ref="input"
        v-model="query"
        class="query"
        type="search"
        placeholder="Type a command…"
        aria-label="Filter commands"
        aria-controls="palette-listbox"
        :aria-activedescendant="activeDescendant"
      />
      <ul id="palette-listbox" class="list" role="listbox">
        <li
          v-if="prefixRest !== null"
          class="item hint"
          role="option"
          aria-selected="true"
          @click="runSelected()"
        >
          <span class="title">{{ hintLabel }}</span>
        </li>
        <li v-else-if="!hits.length" class="empty">No matching commands</li>
        <template v-else>
          <li
            v-for="(cmd, i) in hits"
            :id="`palette-opt-${cmd.id}`"
            :key="cmd.id"
            :data-idx="i"
            role="option"
            class="item"
            :class="{ on: i === selected }"
            :aria-selected="i === selected"
            @mouseenter="selected = i"
            @click="runSelected()"
          >
            <span class="label">
              <QueryaIcon v-if="cmd.icon" :name="cmd.icon" :size="16" />
              <span class="title">
                <span
                  v-for="(part, pi) in titleParts(cmd)"
                  :key="pi"
                  :class="{ hit: part.hit }"
                  >{{ part.text }}</span
                >
              </span>
            </span>
            <span v-if="cmd.subtitle" class="sub">{{ cmd.subtitle }}</span>
          </li>
        </template>
      </ul>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: start center;
  padding-top: 12vh;
}

.palette {
  width: min(560px, 92vw);
  overflow: hidden;
}

.query {
  width: 100%;
  height: 44px;
  border: 0;
  border-bottom: 1px solid var(--q-border-strong);
  background: transparent;
  color: var(--q-foreground);
  padding: 0 16px;
  font: inherit;
  font-size: 14px;
  outline: none;
}

/* The input is focused programmatically, so :focus-visible never matches —
 * a plain :focus ring keeps the highlight visible (#2141). */
.query:focus {
  box-shadow: inset 0 0 0 2px
    color-mix(in srgb, var(--q-primary) 55%, transparent);
}

.list {
  list-style: none;
  margin: 0;
  padding: 6px;
  max-height: 320px;
  overflow: auto;
}

.item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border-radius: var(--q-radius-control);
  cursor: pointer;
  font-size: 13px;
}

.item.on,
.item:hover {
  background: color-mix(in srgb, var(--q-primary) 16%, transparent);
}

/* Icon + title share the left slot (#2099) — the icon never shifts the
 * title when a command carries no glyph. */
.label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

/* Flutter `_PrefixHint` — a centered hand-off row. */
.hint {
  justify-content: center;
  padding: 16px;
}

.title {
  color: var(--q-foreground);
  font-weight: 500;
}

/* Flutter `CommandMatchHighlight` — the query span reads primary/semibold. */
.hit {
  color: var(--q-primary);
  font-weight: 600;
}

.sub {
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-family: var(--q-font-mono);
}

.empty {
  padding: 16px;
  text-align: center;
  color: var(--q-muted-foreground);
  font-size: 12px;
}
</style>
