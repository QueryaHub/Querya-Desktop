<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import {
  filterCommands,
  type AppCommand,
} from "../commands/registry";

const props = defineProps<{
  open: boolean;
  commands: AppCommand[];
}>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

const emit = defineEmits<{ close: [] }>();

const query = ref("");
const selected = ref(0);
const input = ref<HTMLInputElement | null>(null);

const hits = computed(() => filterCommands(props.commands, query.value));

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
  const cmd = hits.value[selected.value];
  if (!cmd) return;
  emit("close");
  cmd.run();
}

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  } else if (e.key === "ArrowDown") {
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
      <ul class="list" role="listbox" id="palette-listbox">
        <li v-if="!hits.length" class="empty">No matching commands</li>
        <li
          v-for="(cmd, i) in hits"
          :key="cmd.id"
          :id="`palette-opt-${cmd.id}`"
          :data-idx="i"
          role="option"
          class="item"
          :class="{ on: i === selected }"
          :aria-selected="i === selected"
          @mouseenter="selected = i"
          @click="runSelected()"
        >
          <span class="title">{{ cmd.title }}</span>
          <span v-if="cmd.subtitle" class="sub">{{ cmd.subtitle }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: grid;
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
  border-bottom: 1px solid
    color-mix(in srgb, var(--q-border) 70%, transparent);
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
  align-items: baseline;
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

.title {
  color: var(--q-foreground);
  font-weight: 500;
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
