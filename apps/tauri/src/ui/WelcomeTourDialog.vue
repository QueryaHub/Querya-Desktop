<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { GlassButton, GlassPageControl } from "@bitoflab/liquid-glass-vue";
import { useFocusTrap } from "./useFocusTrap";
import {
  effectiveGlassTheme,
  readTokenColor,
  subscribeGlassTheme,
} from "./glass/glassBridge";
import "./glass/glassShowcase.css";

const props = defineProps<{ open: boolean }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef, undefined, () => emit("close"));
const emit = defineEmits<{
  close: [];
  launchDemo: [];
  openPreferences: [];
}>();

/* #2778 — a slide's action rides a field, not the visible title copy:
   the openPreferences button used to key on `title === "Preferences"`,
   which a title edit silently orphaned. */
type TourSlide = { title: string; body: string; action?: "preferences" };

const slides: TourSlide[] = [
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
    action: "preferences",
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
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    // The page control steps its own pages on arrows — the dialog
    // handler must not double-step when focus is inside it (#2626).
    const target = e.target as HTMLElement | null;
    if (target?.closest?.(".lg-pagecontrol")) return;
    e.preventDefault();
    if (e.key === "ArrowRight") next();
    else back();
  } else if (e.key === "Enter") {
    // Enter on a focused button is that button's native click — advancing
    // again would double-step the tour (#2140).
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a")) return;
    e.preventDefault();
    next();
  }
}

onMounted(() => window.addEventListener("keydown", onKey));
onUnmounted(() => window.removeEventListener("keydown", onKey));

/* Theme bridge — the same rule as the showcase/spike (#2626 re-seats the
   welcome controls on the kit): data-theme drives the package theme, and
   the prominent tint reads the house primary (the canvas colour parser
   does not resolve var(), so the token resolves to a concrete colour). */
const theme = ref(effectiveGlassTheme());
const unsubTheme = subscribeGlassTheme((next) => {
  theme.value = next;
});
const tint = computed(() => {
  void theme.value;
  return readTokenColor("--q-primary", "#0e7490");
});
onUnmounted(unsubTheme);
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="welcome-tour"
    @click.self="emit('close')"
  >
    <div
      class="card q-glass-card q-glass-kit"
      role="dialog"
      aria-modal="true"
      :aria-label="slide.title"
    >
      <header class="head">
        <p class="step">{{ index + 1 }} / {{ slides.length }}</p>
        <button
          type="button"
          class="x"
          aria-label="Close"
          data-testid="welcome-tour-close"
          @click="emit('close')"
        >
          ✕
        </button>
      </header>
      <h2>{{ slide.title }}</h2>
      <p class="body">{{ slide.body }}</p>
      <!-- Kit page control + buttons (#2626 scope-note): the house look
           lands through the glassShowcase.css remap, bitoflab provides the
           lens only. The close ✕ stays house chrome — e2e keys on
           `welcome-tour-close` (#2717 m13). -->
      <GlassPageControl
        v-model="index"
        :count="slides.length"
        class="dots"
        label="Tour slides"
      />
      <footer class="foot">
        <!-- #2686 m5 — the slide advertises Ctrl/Cmd+,, so offer the
             button the orphan openPreferences emit was waiting for.
             #2778 — keyed on the slide's action field, not the title copy. -->
        <GlassButton
          v-if="slide.action === 'preferences'"
          variant="glass"
          size="sm"
          @click="emit('openPreferences'); emit('close')"
        >
          Open Preferences
        </GlassButton>
        <GlassButton
          v-if="index === slides.length - 2 || isLast"
          variant="glass"
          size="sm"
          @click="emit('launchDemo'); emit('close')"
        >
          Launch Demo
        </GlassButton>
        <div class="spacer" />
        <GlassButton v-if="index > 0" variant="glass" size="sm" @click="back">
          Back
        </GlassButton>
        <GlassButton variant="prominent" size="sm" :tint="tint" @click="next">
          {{ isLast ? "Done" : "Next" }}
        </GlassButton>
      </footer>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-overlay);
  place-items: center;
  padding: 24px;
}

.card {
  width: min(440px, 100%);
  border-radius: var(--q-radius-surface);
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
  font-weight: var(--q-weight-title);
  letter-spacing: -0.02em;
}

.body {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--q-muted-foreground);
  min-height: 4.5rem;
}

/* The page control is the kit's (#2626) — the house `.dot` spans are
   gone; only the rhythm stays. The component root is inline-flex, so the
   centring rides width:fit-content + margin:auto (scoped outranks
   `.lg-pagecontrol` via the attribute selector). */
.dots {
  width: fit-content;
  margin: var(--q-space-4) auto;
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
