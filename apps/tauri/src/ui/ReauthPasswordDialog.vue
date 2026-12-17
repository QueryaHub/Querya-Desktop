<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";

/**
 * Re-auth prompt for a connection whose stored credentials were rejected
 * (#2133, Flutter parity): the password goes into the session cache and
 * the connect retries. Modelled on NewFolderDialog.
 */
/* C150: the store routes the retry by credential, but the hint used to
   claim a rejected DB password even when the bastion secret failed. */
const props = defineProps<{
  open: boolean;
  connectionName: string;
  credential?: "db" | "ssh";
}>();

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
  // C127: window-level Escape with an open guard — an overlay @keydown
  // misses clicks that land on non-focusable copy (the hint text).
  if (!props.open) return;
  // Escape only — Enter belongs to the form (#2140 pattern).
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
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
    data-testid="reauth-dialog"
    @click.self="emit('close')"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      :aria-label="`Re-authenticate ${connectionName}`"
    >
      <form @submit.prevent="onSubmit">
        <h2>Re-authenticate</h2>
        <p class="hint">
          <template v-if="credential === 'ssh'">
            {{ connectionName }}'s bastion rejected the saved SSH secret.
            Enter it to reconnect.
          </template>
          <template v-else>
            {{ connectionName }} rejected the saved password. Enter it again
            to reconnect.
          </template>
        </p>
        <label class="field">
          <span>{{ credential === "ssh" ? "SSH secret" : "Password" }}</span>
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
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: center;
}

.dialog {
  width: min(360px, 92vw);
  padding: 18px 18px 14px;
}

h2 {
  margin: 0 0 4px;
  font-size: 16px;
  font-weight: 600;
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
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-strong);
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