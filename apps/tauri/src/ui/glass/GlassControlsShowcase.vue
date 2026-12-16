<script setup lang="ts">
/**
 * #2612 wave 2b: the controls-showcase — all 13 bitoflab kit controls on
 * glass material, one surface, both themes (the app's data-theme drives
 * the package theme through the shared glassBridge). Dev-only, like the
 * spike: it is the DONE-WHEN screenshot vehicle AND the bundle-delta
 * measurement (the first production-ish consumer of the vue entry, so
 * the 257 kB sheet lands in its async chunk). The house look lands via
 * `glassShowcase.css` (the `--lg-*` → `--q-*` token remap, scoped to
 * `.q-glass-kit`) — the spike-surface precedent, lifted to a shared file
 * so the re-seated ConnectionHome strip gets the same material.
 */
import { computed, onMounted, onUnmounted, ref } from "vue";
import {
  GlassCheckbox,
  GlassControlSlider,
  GlassForm,
  GlassFormField,
  GlassProgress,
  GlassRadioGroup,
  GlassRangeSlider,
  GlassSearchField,
  GlassSegmented,
  GlassSelect,
  GlassSlider,
  GlassSurface,
  GlassTabs,
  GlassTab,
  GlassToggle,
} from "@bitoflab/liquid-glass-vue";
import QueryaButton from "../QueryaButton.vue";
import { useFocusTrap } from "../useFocusTrap";
import { useQueryaMotion } from "../../motion";
import {
  effectiveGlassTheme,
  glassLensSupported,
  readTokenColor,
  subscribeGlassTheme,
} from "./glassBridge";
import "./glassShowcase.css";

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

/* Theme bridge — same rule as the spike: data-theme light/dark (system →
   OS preference) drives the package theme prop. */
const motion = useQueryaMotion();
const theme = ref(effectiveGlassTheme());
const unsubTheme = subscribeGlassTheme((next) => {
  theme.value = next;
});
onUnmounted(unsubTheme);

/* Tints read the house palette — the canvas colour parser does not resolve
   var(), so tokens resolve to concrete colours (#2593). */
const tint = computed(() => {
  void theme.value;
  return readTokenColor("--q-primary", "#22d3ee");
});
const successTint = computed(() => {
  void theme.value;
  return readTokenColor("--q-success", "#16a34a");
});

const lensWebgl = glassLensSupported();

/* Control state — every control gets a real value so both themes render
   filled/checked/selected states in the screenshots. */
const toggleOn = ref(true);
const checkOn = ref(true);
const checkMixed = ref(false);
const segmented = ref("sql");
const selectValue = ref("postgres");
const radio = ref("read-write");
const sliderValue = ref(42);
const rangeValue = ref<[number, number]>([20, 80]);
const ctlSliderValue = ref(0.65);
const progress = ref(35);
const searchValue = ref("postgres-prod");
const tabName = ref("overview");
const formName = ref("");
const formHost = ref("db.internal");

const selectOptions = [
  { label: "PostgreSQL", value: "postgres" },
  { label: "MySQL", value: "mysql" },
  { label: "SQLite", value: "sqlite" },
  { label: "MongoDB", value: "mongo" },
];

const radioOptions = [
  { label: "Read & write", value: "read-write" },
  { label: "Read only", value: "read-only" },
  { label: "Admin", value: "admin", description: "grants + roles" },
];
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="glass-controls-showcase"
    @click.self="emit('close')"
  >
    <div
      class="shell q-glass-kit"
      role="dialog"
      aria-modal="true"
      aria-label="Glass controls showcase"
    >
      <p class="eyebrow">
        Glass controls — 13 kit controls ·
        {{ lensWebgl ? "WebGL2 lens" : "CSS fallback (backdrop-filter)" }} ·
        theme {{ theme }} · motion {{ motion.level.value }}
      </p>

      <GlassSurface class="showcase-surface" :theme="theme">
        <div class="showcase-body">
          <!-- 1. GlassTabs + GlassTab (the line variant re-seats the
               ConnectionHome strip; the segmented variant is the kit's
               own few-tabs language) -->
          <section class="row" data-testid="showcase-tabs">
            <GlassTabs v-model="tabName" variant="line" label="Showcase tabs">
              <GlassTab name="overview" title="Overview" />
              <GlassTab name="sql" title="SQL" />
              <GlassTab name="erd" title="ER Diagram" :badge="3" />
            </GlassTabs>
          </section>

          <!-- 2. GlassSegmented (string options — the kit maps them to
               label+value) -->
          <section class="row">
            <GlassSegmented
              v-model="segmented"
              label="Dialect"
              :options="['sql', 'redis', 'mongo']"
            />
          </section>

          <!-- 3. GlassSelect -->
          <section class="row">
            <GlassSelect
              v-model="selectValue"
              label="Server"
              :options="selectOptions"
            />
          </section>

          <!-- 4. GlassToggle -->
          <section class="row">
            <GlassToggle v-model="toggleOn" label="Enable TLS" />
          </section>

          <!-- 5. GlassCheckbox (+ indeterminate state) -->
          <section class="row">
            <GlassCheckbox
              v-model="checkOn"
              :indeterminate="checkMixed"
              label="SSL mode"
            >
              Require SSL
            </GlassCheckbox>
          </section>

          <!-- 6. GlassRadioGroup (list variant) -->
          <section class="row row-list">
            <GlassRadioGroup
              v-model="radio"
              label="Access"
              variant="list"
              :options="radioOptions"
              :tint="tint"
            />
          </section>

          <!-- 7. GlassSlider -->
          <section class="row">
            <GlassSlider
              v-model="sliderValue"
              label="Pool size"
              :min="0"
              :max="100"
            />
          </section>

          <!-- 8. GlassRangeSlider -->
          <section class="row">
            <GlassRangeSlider
              v-model="rangeValue"
              label="Timeout range"
              :min="0"
              :max="100"
              :tint="successTint"
            />
          </section>

          <!-- 9. GlassControlSlider -->
          <section class="row">
            <GlassControlSlider
              v-model="ctlSliderValue"
              label="Brightness"
              :tint="tint"
              orientation="horizontal"
            />
          </section>

          <!-- 10. GlassProgress (determinate + the spinner variant) -->
          <section class="row row-progress">
            <GlassProgress :value="progress" :total="100" label="Schema scan" />
            <GlassProgress :value="null" label="Indeterminate" />
          </section>

          <!-- 11. GlassSearchField -->
          <section class="row">
            <GlassSearchField v-model="searchValue" label="Search schema" />
          </section>

          <!-- 12+13. GlassForm + GlassFormField (a required rule left
               empty shows the message path) -->
          <section class="row row-form">
            <GlassForm :background="false" class="showcase-form">
              <GlassFormField
                label="Connection name"
                name="name"
                :rules="[{ required: true, message: 'Name is required' }]"
              >
                <GlassSearchField v-model="formName" placeholder="prod-primary" />
              </GlassFormField>
              <GlassFormField
                label="Host"
                name="host"
                help="Hostname or Unix socket path"
              >
                <GlassSearchField v-model="formHost" placeholder="db.internal" />
              </GlassFormField>
            </GlassForm>
          </section>
        </div>
      </GlassSurface>

      <div class="footer">
        <QueryaButton variant="ghost" size="sm" @click="emit('close')">
          Close
        </QueryaButton>
      </div>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: 2200;
  place-items: center;
  padding: 24px;
}

.showcase-surface {
  border-radius: 14px;
}

.showcase-body {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 20px;
}

.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
}

/* The lens refracts the content BEHIND the glass; a token-tinted band
   gives it something to bend (spike-row precedent). */
.row-list,
.row-form {
  background:
    radial-gradient(
      160px 80px at 20% 40%,
      color-mix(in srgb, var(--q-primary) 45%, transparent),
      transparent 72%
    ),
    radial-gradient(
      180px 90px at 75% 60%,
      color-mix(in srgb, var(--q-warning) 38%, transparent),
      transparent 72%
    );
  border-radius: 12px;
  padding: 12px;
}

.row-list {
  padding: 12px;
}

.row-form {
  padding: 12px;
}

.showcase-form {
  width: 100%;
}

.row-progress {
  gap: 20px;
}

.eyebrow {
  margin: 0;
  font-size: var(--q-text-sm);
  color: var(--q-muted-foreground);
}

.footer {
  display: flex;
  justify-content: flex-end;
}
</style>