<script setup lang="ts">
import { computed } from "vue";
import { storeToRefs } from "pinia";
import { useShellStore } from "../stores/shell";
import { useShellStatusStore } from "../stores/shellStatus";
import { useUpdatesStore } from "../stores/updates";
import QueryaDivider from "./QueryaDivider.vue";
import { QueryaIcon } from "./icons";

const emit = defineEmits<{
  openPreferences: [];
  openAbout: [];
}>();

const shell = useShellStore();
const status = useShellStatusStore();
const updates = useUpdatesStore();
const {
  connectionName,
  connectionHost,
  isBusy,
  statusMessage,
  rowCount,
  columnCount,
  lastQueryMs,
  isReadOnly,
} = storeToRefs(status);

const connected = computed(() => !!connectionName.value);

const durationLabel = computed(() => {
  if (lastQueryMs.value == null) return null;
  if (lastQueryMs.value < 1000) return `${lastQueryMs.value} ms`;
  return `${(lastQueryMs.value / 1000).toFixed(2)} s`;
});

const countsLabel = computed(() => {
  if (rowCount.value == null && columnCount.value == null) return null;
  const r = rowCount.value ?? "—";
  const c = columnCount.value ?? "—";
  return `${r} × ${c}`;
});

/** Spoken form of the visible counts — «12 × 3» carries no verbal context
 * for a screen reader (#2143). Mirrors countsLabel's null/one-side rules. */
const countsSpeech = computed(() => {
  const parts: string[] = [];
  if (rowCount.value != null) parts.push(`${rowCount.value} rows`);
  if (columnCount.value != null) parts.push(`${columnCount.value} columns`);
  return parts.length ? parts.join(" × ") : null;
});

/** Spoken form of the duration label — «45 ms» reads as two loose letters. */
const durationSpeech = computed(() => {
  const ms = lastQueryMs.value;
  if (ms == null) return null;
  if (ms < 1000) return `${ms} milliseconds`;
  return `${(ms / 1000).toFixed(2)} seconds`;
});

const updateChip = computed(() => {
  const result = updates.lastCheck;
  return result && result.kind === "available" ? `Update ${result.version}` : null;
});
</script>

<template>
  <footer class="status-bar" data-testid="status-bar">
    <div class="left">
      <button
        type="button"
        class="icon-btn"
        data-testid="status-sidebar-toggle"
        :aria-pressed="shell.sidebarOpen"
        :aria-label="shell.sidebarOpen ? 'Hide sidebar' : 'Show sidebar'"
        :title="shell.sidebarOpen ? 'Hide sidebar (Ctrl+B)' : 'Show sidebar (Ctrl+B)'"
        @click="shell.toggleSidebar()"
      >
        <QueryaIcon name="sidebar" :size="14" />
      </button>
      <QueryaDivider vertical />
      <span
        class="dot"
        :class="{ on: connected }"
        aria-hidden="true"
      />
      <template v-if="connected">
        <span class="name">{{ connectionName }}</span>
        <span v-if="connectionHost" class="host">{{ connectionHost }}</span>
        <span v-if="isReadOnly" class="badge">RO</span>
      </template>
      <span v-else class="muted">No connection</span>
      <!-- Persistent live region: the Working…/message swap replaces the
           node instead of mounting a new live region, so screen readers
           hear the transition (#2143). -->
      <span class="status-live" role="status" aria-live="polite">
        <span v-if="isBusy" class="busy">Working…</span>
        <span v-else-if="statusMessage" class="msg">{{ statusMessage }}</span>
      </span>
    </div>
    <div class="right">
      <span
        v-if="durationLabel || countsLabel"
        class="metrics"
        aria-live="polite"
      >
        <span v-if="durationLabel" class="mono" aria-hidden="true">{{
          durationLabel
        }}</span>
        <span v-if="durationLabel" class="sr-only">{{ durationSpeech }}</span>
        <span v-if="countsLabel" class="mono" aria-hidden="true">{{
          countsLabel
        }}</span>
        <span v-if="countsLabel" class="sr-only">{{ countsSpeech }}</span>
      </span>
      <button
        v-if="updateChip"
        type="button"
        class="update-chip"
        data-testid="status-update-chip"
        :title="`${updateChip} — open About`"
        @click="emit('openAbout')"
      >
        <QueryaIcon name="refresh" :size="12" />
        <span>{{ updateChip }}</span>
      </button>
      <button
        type="button"
        class="icon-btn"
        data-testid="status-preferences"
        title="Preferences (Ctrl+,)"
        aria-label="Preferences"
        @click="emit('openPreferences')"
      >
        <QueryaIcon name="settings" :size="14" />
      </button>
    </div>
  </footer>
</template>

<style scoped>
.status-bar {
  flex: 0 0 var(--q-statusbar-h);
  height: var(--q-statusbar-h);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--q-space-3);
  padding: 0 10px;
  background: var(--q-surface);
  border-top: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  font-size: 11px;
  color: var(--q-foreground);
  user-select: none;
  z-index: 15;
}

.left,
.right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.update-chip {
  display: flex;
  align-items: center;
  gap: 4px;
  /* 24px minimum hit target (#2143); the bar is 26px tall. */
  height: 24px;
  padding: 0 8px;
  border: 1px solid
    color-mix(in srgb, var(--q-primary) 35%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--q-primary) 12%, transparent);
  color: var(--q-primary);
  font-size: 11px;
  cursor: pointer;
}

.update-chip:hover {
  background: color-mix(in srgb, var(--q-primary) 20%, transparent);
}

.left {
  flex: 1;
}

.right {
  flex: 0 0 auto;
}

.icon-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  /* 24px minimum hit target — the 18px box was below the desktop floor
     (#2143); the 14px icon keeps its size inside the larger box. */
  width: 24px;
  height: 24px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
  padding: 0;
}

.icon-btn[aria-pressed="true"] {
  color: var(--q-primary);
}

.icon-btn:hover {
  background: var(--q-accent);
  color: var(--q-foreground);
}

.dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--q-muted-foreground) 40%, transparent);
  flex: 0 0 auto;
}

.dot.on {
  background: var(--q-success);
}

.name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 10rem;
}

.host,
.muted,
.msg,
.busy {
  color: var(--q-muted-foreground);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.badge {
  font-size: 10px;
  font-weight: 600;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--q-accent);
  /* muted-foreground on accent measured ≈3.8:1 — the accent-foreground
     token clears 4.5:1 in both themes (#2143). */
  color: var(--q-accent-foreground);
}

.mono {
  font-family: var(--q-font-mono);
  color: var(--q-muted-foreground);
  font-variant-numeric: tabular-nums;
}

/* Live-region wrapper: generates no box so the busy/message spans stay
   direct flex children of .left (layout unchanged, announcement gained). */
.status-live {
  display: contents;
}

/* Metrics cluster keeps the 8px rhythm the old .right gap provided. */
.metrics {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}
</style>
