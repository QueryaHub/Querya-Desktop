<script setup lang="ts">
import { ref } from "vue";
import { formatConnectionError } from "../api/connection";
import { useFocusTrap } from "./useFocusTrap";
import {
  profilesBackupDatabase,
  profilesRetryOpen,
  profilesSafeMode,
  profilesUnlockDatabase,
} from "../api/recovery";
import QueryaButton from "./QueryaButton.vue";
import QueryaIcon from "./icons/QueryaIcon.vue";

/**
 * #2107: the startup recovery screen — Flutter
 * `QueryaStartupRecoveryApp` parity. Shown when the profile database
 * (querya.db) fails to open on startup: inspect the error, retry, remove
 * stale locks (unlock / clear WAL), back the file up, or start in safe
 * mode. The three open actions hand startup back via `recovered`; the
 * backup only reports where the snapshot landed.
 */
defineProps<{ error: string }>();
const emit = defineEmits<{ recovered: [] }>();

/* #2729: the one modal of the 25 without a focus trap — the screen owns
   the whole window, so the trap is always open and its open-focus lands
   on the primary action (Retry). */
const rootRef = ref<HTMLElement | null>(null);
useFocusTrap(() => true, rootRef);

const busy = ref(false);
const status = ref<{ message: string; isError: boolean } | null>(null);

function setStatus(message: string, isError = false) {
  status.value = { message, isError };
}

async function onRetry() {
  busy.value = true;
  setStatus("Attempting to open database...");
  try {
    await profilesRetryOpen();
    setStatus("Database opened successfully!");
    emit("recovered");
  } catch (err) {
    setStatus(`Retry failed: ${formatConnectionError(err)}`, true);
  } finally {
    busy.value = false;
  }
}

async function onUnlock() {
  busy.value = true;
  setStatus("Removing WAL and lock files...");
  try {
    await profilesUnlockDatabase();
    setStatus("Database opened successfully!");
    emit("recovered");
  } catch (err) {
    setStatus(
      `Unlock attempted, but database failed to open: ${formatConnectionError(err)}`,
      true,
    );
  } finally {
    busy.value = false;
  }
}

async function onBackup() {
  busy.value = true;
  setStatus("Creating timestamped backup...");
  try {
    const backupPath = await profilesBackupDatabase();
    setStatus(`Backup saved to: ${backupPath}`);
  } catch (err) {
    setStatus(`Backup failed: ${formatConnectionError(err)}`, true);
  } finally {
    busy.value = false;
  }
}

async function onSafeMode() {
  busy.value = true;
  setStatus("Switching to clean safe profile...");
  try {
    await profilesSafeMode();
    setStatus("Safe mode ready. Launching Querya...");
    emit("recovered");
  } catch (err) {
    setStatus(`Failed to enter safe mode: ${formatConnectionError(err)}`, true);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div
    ref="rootRef"
    class="recovery"
    data-testid="startup-recovery"
    role="dialog"
    aria-modal="true"
    aria-label="Database Recovery"
  >
    <div class="card q-dialog-card" data-testid="recovery-card">
      <header>
        <QueryaIcon name="error" :size="32" class="recovery-icon" label="Recovery" />
        <h1>Database Recovery</h1>
      </header>
      <p class="hint">
        Querya could not open the profile database (querya.db) on startup. This
        can happen after a crash, concurrent lock, file permission conflict, or
        SQLite database corruption.
      </p>
      <pre class="error" data-testid="recovery-error">{{ error }}</pre>
      <div
        v-if="status"
        class="status"
        :class="status.isError ? 'status--error' : 'status--ok'"
        data-testid="recovery-status"
        role="status"
      >
        {{ status.message }}
      </div>
      <footer>
        <QueryaButton
          variant="primary"
          size="lg"
          :disabled="busy"
          data-testid="recovery-retry"
          @click="onRetry"
        >
          Retry Opening
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="lg"
          :disabled="busy"
          data-testid="recovery-unlock"
          @click="onUnlock"
        >
          Unlock Database (Clear WAL)
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="lg"
          :disabled="busy"
          data-testid="recovery-backup"
          @click="onBackup"
        >
          Export / Backup querya.db
        </QueryaButton>
        <QueryaButton
          variant="ghost"
          size="lg"
          :disabled="busy"
          data-testid="recovery-safe-mode"
          @click="onSafeMode"
        >
          Start in Safe Mode
        </QueryaButton>
      </footer>
    </div>
  </div>
</template>

<style scoped>
/* Flutter querya_startup_recovery_app: a full-screen centered card with the
   destructive border — the app chrome stays behind it until an action opens
   the database. */
.recovery {
  position: fixed;
  inset: 0;
  z-index: var(--q-z-overlay);
  display: grid;
  place-items: center;
  padding: 32px;
  overflow: auto;
  background: var(--q-canvas);
  color: var(--q-foreground);
}

.card {
  width: min(640px, 100%);
  padding: 28px;
  border-color: var(--q-danger);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

header {
  display: flex;
  align-items: center;
  gap: 12px;
}

h1 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}

.recovery-icon {
  color: var(--q-danger);
}

.hint {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--q-muted-foreground);
}

.error {
  margin: 0;
  padding: 12px;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-muted) 30%, transparent);
  font-family: var(--q-font-mono);
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}

.status {
  padding: 10px 12px;
  border-radius: var(--q-radius-control);
  font-size: 13px;
  font-weight: 500;
}

.status--ok {
  color: var(--q-primary);
  background: color-mix(in srgb, var(--q-primary) 15%, transparent);
}

.status--error {
  color: var(--q-danger);
  background: color-mix(in srgb, var(--q-danger) 15%, transparent);
}

footer {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 8px;
}
</style>