<script setup lang="ts">
/**
 * #2593: the glass spike's dev-only demo surface — @bitoflab/liquid-glass-vue
 * GlassSurface + GlassButton + one overlay (GlassToast), wired to the Querya
 * theme/motion system through `glassBridge`. Reachable from the command
 * palette in dev mode only; no production screen consumes it (the adoption
 * wave decides per surface).
 */
import { computed, onMounted, onUnmounted, ref } from "vue";
import {
  GlassButton,
  GlassSurface,
  GlassToast,
  glassSettings,
} from "@bitoflab/liquid-glass-vue";
import QueryaButton from "../QueryaButton.vue";
import { useFocusTrap } from "../useFocusTrap";
import { subscribeThemeChanges } from "../glide/queryaGlideTheme";
import { useQueryaMotion } from "../../motion";
import {
  effectiveGlassTheme,
  frostForMotionLevel,
  glassLensSupported,
  readTokenColor,
} from "./glassBridge";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}
onMounted(() => window.addEventListener("keydown", onKey));
onUnmounted(() => window.removeEventListener("keydown", onKey));

/* Theme bridge — data-theme light/dark (system → OS preference) drives the
   package's theme prop; subscribeThemeChanges is the glide precedent for
   watching the attribute + the OS media query. */
const motion = useQueryaMotion();
const theme = ref(effectiveGlassTheme());
const unsubTheme = subscribeThemeChanges(() => {
  theme.value = effectiveGlassTheme();
});
onUnmounted(unsubTheme);

/* The demo's frost state IS the sink: `glassSettings.frost` (the value the
   package reads every frame) is the single source of truth, so caption,
   slider and render can never drift apart (security review). It starts at
   the package's 0.35 — the first impression is GLASS, not a flattened card
   (#2593 review). The motion bridge is a labelled state below: Full → 0.35,
   Reduced/Off → 0 (the glass.css lesson, #1845) with an Apply button, so a
   reviewer can watch the glass flatten on demand instead of the demo
   mirroring the app's motion setting on boot. */
const frost = computed({
  get: () => glassSettings.frost,
  set: (value: number) => {
    glassSettings.frost = value;
  },
});
const bridgeFrost = computed(() =>
  frostForMotionLevel(motion.level.value),
);
function applyBridgeFrost() {
  frost.value = bridgeFrost.value;
}

/* The prominent button's tint reads our palette — the canvas colour parser
   does not resolve var(), so the token is read to a concrete colour. The
   computed keys on `theme` so a light↔dark switch re-resolves it. */
const tint = computed(() => {
  void theme.value;
  return readTokenColor("--q-primary", "#22d3ee");
});

const lensWebgl = glassLensSupported();

/* The overlay demo — the shell's toast, glassed. */
const toastOpen = ref(false);
const toastMessage = ref("Glass toast — the shell's feedback overlay");
function showToast() {
  toastMessage.value = `Prominent button tinted ${tint.value} · frost ${frost.value.toFixed(2)}`;
  toastOpen.value = true;
}
</script>

<template>
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="glass-spike-dialog"
    @click.self="emit('close')"
  >
    <div
      class="shell"
      role="dialog"
      aria-modal="true"
      aria-label="Glass spike"
    >
      <p class="eyebrow">
        Glass spike — @bitoflab/liquid-glass-vue 0.5.0 ·
        {{ lensWebgl ? "WebGL2 lens" : "CSS fallback (backdrop-filter)" }}
      </p>

      <GlassSurface class="spike-surface" :theme="theme">
        <div class="spike-body">
          <div class="spike-row">
            <GlassButton @click="showToast">Glass button</GlassButton>
            <GlassButton variant="prominent" :tint="tint" @click="showToast">
              Prominent
            </GlassButton>
            <div class="q-glass spike-house" aria-hidden="true">
              <span>.q-glass (house)</span>
            </div>
          </div>

          <p class="spike-note spike-lens-note">
            The tinted patches under the buttons are the lens' refraction
            backdrop — the WebGL2 lens bends them; over the bare canvas the
            glass would show nothing to refract.
          </p>

          <label class="spike-frost">
            <span>demo frost (glassSettings.frost) — {{ frost.toFixed(2) }}</span>
            <input
              v-model.number="frost"
              type="range"
              min="0"
              max="1"
              step="0.05"
            />
          </label>

          <p class="spike-note">
            theme <code>{{ theme }}</code> (from <code>data-theme</code>)
          </p>

          <!-- The motion bridge as a labelled state (#2593 review): the
               mapping is shown, Apply flattens the glass on demand. -->
          <p class="spike-note spike-motion" data-testid="glass-motion-state">
            motion <code>{{ motion.level.value }}</code> → bridge frost
            <code>{{ bridgeFrost.toFixed(2) }}</code>
            <QueryaButton
              variant="ghost"
              size="sm"
              :disabled="Math.abs(frost - bridgeFrost) < 0.005"
              @click="applyBridgeFrost"
            >
              Apply {{ bridgeFrost.toFixed(2) }}{{ bridgeFrost === 0 ? " (flat — glass.css lesson)" : "" }}
            </QueryaButton>
          </p>

          <GlassToast
            v-model:open="toastOpen"
            position="bottom"
            :duration="2600"
          >
            {{ toastMessage }}
          </GlassToast>
        </div>
      </GlassSurface>

      <div class="footer">
        <QueryaButton variant="ghost" size="sm" @click="emit('close')">
          Close
        </QueryaButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  z-index: 2200;
  place-items: center;
  padding: 24px;
}

.spike-surface {
  border-radius: 14px;
  min-height: 260px;
  /* Theme bridge, CSS half: the package's own palette (iOS blue, grey glass)
     is remapped onto the Querya tokens, so even the no-WebGL fallback path
     paints house colours. The scoped attribute beats `.lg-theme-*`. */
  --lg-accent: var(--q-primary);
  --lg-text: var(--q-foreground);
  --lg-text-2: var(--q-muted-foreground);
  --lg-glass-bg: var(--q-glass-bg);
  --lg-glass-bg-thick: var(--q-glass-bg-strong);
}

.spike-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 20px;
  /* The GlassToast lands in this reserved bottom band (the surface overlay
     anchors it there) — without the band it ate the caption row (#2593
     review). */
  padding-bottom: 76px;
}

/* The demo backdrop: the lens refracts the content BEHIND the glass, so over
   the bare canvas the refraction is invisible — a token-tinted gradient gives
   the WebGL2 lens something to bend (#2593 eyeball test). */
.spike-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 16px;
  border-radius: 12px;
  background:
    radial-gradient(
      140px 70px at 18% 30%,
      color-mix(in srgb, var(--q-primary) 55%, transparent),
      transparent 72%
    ),
    radial-gradient(
      160px 80px at 72% 65%,
      color-mix(in srgb, var(--q-warning) 45%, transparent),
      transparent 72%
    );
}

.spike-house {
  padding: 8px 14px;
  font-size: 12px;
  color: var(--q-foreground);
}

.spike-frost {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--q-muted-foreground);
  max-width: 320px;
}

.spike-note {
  margin: 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.spike-lens-note {
  max-width: 46ch;
}

.spike-motion {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.spike-note code {
  font-family: var(--q-font-mono);
}

.footer {
  display: flex;
  justify-content: flex-end;
}
</style>