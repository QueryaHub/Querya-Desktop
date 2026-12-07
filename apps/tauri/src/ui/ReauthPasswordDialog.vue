<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";

/**
 * Re-auth prompt for a connection whose stored credentials were rejected
 * (#2133, Flutter parity): the password goes into the session cache and
 * the connect retries. Modelled on NewFolderDialog.
 */
const props = defineProps<{ open: boolean; connectionName: string }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{
  close: [];
  submit: [password: string];
}>();

const password = ref("");
const error = ref<string | null>(null);
const input = ref<HTMLInputElement | null>(null);

watch(
  () => props.open,
  async (v) => {
    if (!v) return;
    password.value = "";
    error.value = null;
    await nextTick();
    input.value?.focus();
  },
);

function onSubmit() {
  if (!password.value) {
    error.value = "Enter the password";
    return;
  }
  emit("submit", password.value);
  emit("close");
}

function onKey(e: KeyboardEvent) {
  // Escape only — Enter belongs to the form (#2140 pattern).
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}
</script>

<template>
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="reauth-dialog"
    @click.self="emit('close')"
    @keydown="onKey"
  >
    <div
      class="dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="`Re-authenticate ${connectionName}`"
    >
      <form @submit.prevent="onSubmit">
        <h2>Re-authenticate</h2>
        <p class="hint">
          {{ connectionName }} rejected the saved password. Enter it again to
          reconnect.
        </p>
        <label class="field">
          <span>Password</span>
          <input
            ref="input"
            v-model="password"
            type="password"
            autocomplete="current-password"
          />
        </label>
        <p v-if="error" class="err">{{ error }}</p>
        <footer>
          <QueryaButton
            variant="ghost"
            size="lg"
            type="button"
            @click="emit('close')"
          >
            Cancel
          </QueryaButton>
          <QueryaButton variant="primary" size="lg" type="submit">
            Reconnect
          </QueryaButton>
        </footer>
      </form>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: grid;
  place-items: center;
}

.dialog {
  width: min(360px, 92vw);
  padding: 18px 18px 14px;
  border-radius: 12px;
  border: 1px solid var(--q-border);
  background: var(--q-surface);
  color: var(--q-foreground);
  box-shadow: 0 12px 40px color-mix(in srgb, #000 30%, transparent);
}

h2 {
  margin: 0 0 4px;
  font-size: 15px;
  font-weight: 650;
}

.hint {
  margin: 0 0 14px;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.field input {
  height: 32px;
  border-radius: 6px;
  border: 1px solid var(--q-border);
  background: var(--q-sidebar-bg);
  color: var(--q-foreground);
  padding: 0 10px;
  font: inherit;
}

.err {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--q-destructive);
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
</style>