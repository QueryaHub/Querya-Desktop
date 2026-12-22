<script setup lang="ts">
/**
 * M3 switch port — Flutter `material.Switch` (preferences_controls.dart):
 * 52×32 track, 16px thumb off / 24px thumb on, thumb slides with the
 * motion tokens (Motion=Off collapses it like every other transition).
 *
 * Colours follow the M3 scheme the Flutter switch draws from: off =
 * container-muted track + outline thumb, on = primary track +
 * on-primary thumb.
 */
const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    disabled?: boolean;
    /** Spoken label when the row copy is not associated by a <label>. */
    ariaLabel?: string;
  }>(),
  { disabled: false, ariaLabel: undefined },
);

const emit = defineEmits<{ "update:modelValue": [boolean] }>();

function toggle() {
  if (props.disabled) return;
  emit("update:modelValue", !props.modelValue);
}
</script>

<template>
  <button
    type="button"
    role="switch"
    :aria-checked="modelValue"
    :aria-label="ariaLabel"
    :disabled="disabled"
    class="q-switch"
    :class="{ on: modelValue }"
    @click="toggle"
  >
    <span class="q-switch__thumb" aria-hidden="true" />
  </button>
</template>

<style scoped>
.q-switch {
  appearance: none;
  box-sizing: border-box;
  flex: 0 0 auto;
  width: 52px;
  height: 32px;
  padding: 0;
  /* Glass track (#2652): the hairline step of the border scale (#2635)
     + a muted frost fill; the highlight inset gives the track its frosted
     top edge, like the dialog card vibrancy (#2629). */
  border: 1px solid var(--q-border-hairline);
  border-radius: 999px;
  position: relative;
  cursor: pointer;
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  transition:
    background-color var(--q-motion-fast) var(--q-motion-ease-enter),
    border-color var(--q-motion-fast) var(--q-motion-ease-enter);
}

.q-switch.on {
  background: var(--q-primary);
  border-color: transparent;
  /* Accent track keeps the frost edge — the highlight reads on the accent. */
  box-shadow: var(--q-vibrancy-edge);
}

.q-switch__thumb {
  position: absolute;
  top: 50%;
  inset-inline-start: 4px;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  transform: translateY(-50%);
  background: var(--q-muted-foreground);
  /* Frosted-knob edge (#2660): the inset highlight is the card's own
     sheen language — the ON toggle stops reading as a flat kit solid. */
  box-shadow: inset 0 1px 0 var(--q-glass-highlight);
  transition:
    inset-inline-start var(--q-motion-fast) var(--q-motion-ease-enter),
    width var(--q-motion-fast) var(--q-motion-ease-enter),
    height var(--q-motion-fast) var(--q-motion-ease-enter),
    background-color var(--q-motion-fast) var(--q-motion-ease-enter);
}

/* 52 - 2×1 border - 4 inset - 24 thumb = 22 from the padding edge. */
.q-switch.on .q-switch__thumb {
  inset-inline-start: 22px;
  width: 24px;
  height: 24px;
  background: var(--q-primary-foreground);
}

.q-switch:disabled {
  opacity: 0.5;
  cursor: default;
}

/* The focus ring rides the global :where(button) rule in base.css (#2726)
   — the switch IS a button; same inset recipe. */
</style>