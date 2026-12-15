<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";

const props = defineProps<{ open: boolean }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{
  close: [];
  launchDemo: [];
  openPreferences: [];
}>();

const slides = [
  {
    title: "Welcome to Querya",
    body: "A lightweight desktop client for SQL and NoSQL — built around Fluid Motion and Liquid Glass.",
  },
  {
    title: "Servers sidebar",
    body: "Browse connections on the left. Expand a server to see tables and views, then click an object to open its Data grid.",
  },
  {
    title: "Command palette",
    body: "Press Ctrl/Cmd+P to run any app command. Ctrl/Cmd+K jumps straight to a table or view.",
  },
  {
    title: "Preferences",
    body: "Ctrl/Cmd+, opens Preferences — theme, Fluid Motion, editor, data grid limits, and more.",
  },
  {
    title: "Demo playground",
    body: "Try the offline Demo catalog to explore the UI without connecting to a real database.",
  },
  {
    title: "You’re set",
    body: "Launch Demo, open a SQLite file, or create a connection when you’re ready.",
  },
];

const index = ref(0);
const isLast = computed(() => index.value >= slides.length - 1);
const slide = computed(() => slides[index.value]!);

watch(
  () => props.open,
  (v) => {
    if (v) index.value = 0;
  },
);

function next() {
  if (isLast.value) {
    emit("close");
    return;
  }
  index.value += 1;
}

function back() {
  index.value = Math.max(0, index.value - 1);
}

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  } else if (e.key === "ArrowRight" || e.key === "Enter") {
    // Enter on a focused button is that button's native click — advancing
    // again would double-step the tour (#2140).
    const target = e.target as HTMLElement | null;
    if (e.key === "Enter" && target?.closest("button, a")) return;
    e.preventDefault();
    next();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    back();
  }
}

onMounted(() => window.addEventListener("keydown", onKey));
onUnmounted(() => window.removeEventListener("keydown", onKey));
</script>

<template>
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="welcome-tour"
    @click.self="emit('close')"
  >
    <div
      class="card q-glass-card"
      role="dialog"
      aria-modal="true"
      :aria-label="slide.title"
    >
      <header class="head">
        <p class="step">{{ index + 1 }} / {{ slides.length }}</p>
        <button type="button" class="x" aria-label="Close" @click="emit('close')">
          ✕
        </button>
      </header>
      <h2>{{ slide.title }}</h2>
      <p class="body">{{ slide.body }}</p>
      <div class="dots" aria-hidden="true">
        <span
          v-for="(_, i) in slides"
          :key="i"
          class="dot"
          :class="{ on: i === index }"
        />
      </div>
      <footer class="foot">
        <QueryaButton
          v-if="index === slides.length - 2 || isLast"
          variant="ghost"
          size="md"
          @click="emit('launchDemo'); emit('close')"
        >
          Launch Demo
        </QueryaButton>
        <div class="spacer" />
        <QueryaButton v-if="index > 0" variant="ghost" size="md" @click="back">
          Back
        </QueryaButton>
        <QueryaButton variant="primary" size="md" @click="next">
          {{ isLast ? "Done" : "Next" }}
        </QueryaButton>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  z-index: 2200;
  place-items: center;
  padding: 24px;
}

.card {
  width: min(440px, 100%);
  border-radius: 14px;
  /* Glass overlay (#2612 wave 2a): background/backdrop ride
     `.q-glass-card`; the card keeps its own radius and border side. */
  border: 1px solid var(--q-glass-border);
  padding: 18px 20px 16px;
}

.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}

.step {
  margin: 0;
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-family: var(--q-font-mono);
}

.x {
  appearance: none;
  border: 0;
  background: transparent;
  width: 28px;
  height: 28px;
  border-radius: var(--q-radius-sm);
  color: var(--q-muted-foreground);
  cursor: pointer;
}

.x:hover {
  background: var(--q-accent);
  color: var(--q-foreground);
}

h2 {
  margin: 0 0 8px;
  font-size: 18px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.body {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--q-muted-foreground);
  min-height: 4.5rem;
}

.dots {
  display: flex;
  gap: 6px;
  margin: 16px 0;
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--q-border);
}

.dot.on {
  background: var(--q-primary);
}

.foot {
  display: flex;
  align-items: center;
  gap: 8px;
}

.spacer {
  flex: 1;
}

</style>
