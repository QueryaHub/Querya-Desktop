<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";

/**
 * #2629: the terms-of-service surface. Official builds render the ToS here;
 * the dev build keeps the blank placeholder ("This Space Intentionally
 * Blank"). The card is CONTENT-SIZED — the body scrolls past its max-height
 * instead of the frame stretching to fill the window (the dev-blank finding).
 */
const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ accept: []; close: [] }>();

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
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="tos-dialog"
    @click.self="emit('close')"
  >
    <div
      class="shell"
      role="dialog"
      aria-modal="true"
      aria-label="Terms of service"
    >
      <div class="tos-body" data-testid="tos-body">
        <h2 class="q-dialog-title">This Space Intentionally Blank</h2>
        <p class="tos-note">
          In official builds this space will show the terms of service.
        </p>
      </div>
      <footer class="tos-footer">
        <QueryaButton variant="ghost" type="button" @click="emit('close')">
          Cancel
        </QueryaButton>
        <QueryaButton variant="primary" type="button" @click="emit('accept')">
          Accept
        </QueryaButton>
      </footer>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
/* Centred card (#2629) — the overlay delta every dialog repeats. */
.overlay {
  z-index: calc(var(--q-z-dialog) + 50);
  place-items: center;
}

.shell {
  width: min(560px, 92vw);
}

/* Content-sized: the card hugs the copy; long ToS text scrolls INSIDE this
   band instead of stretching the frame (#2629 finding 1). */
.tos-body {
  overflow-y: auto;
  max-height: 60vh;
  display: flex;
  flex-direction: column;
  gap: var(--q-space-2);
}

.tos-body h2 {
  margin: 0;
}

.tos-note {
  margin: 0;
  font-size: var(--q-text-sm);
  line-height: 1.45;
  color: var(--q-muted-foreground);
}

.tos-footer {
  display: flex;
  justify-content: flex-end;
  gap: var(--q-space-2);
}
</style>