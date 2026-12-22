<script setup lang="ts">
import { computed } from "vue";
import { storeToRefs } from "pinia";
import { useShellStore } from "../stores/shell";
import { useShellNavStore } from "../stores/shellNav";
import { useConnectionsStore } from "../stores/connections";
import { useShellStatusStore } from "../stores/shellStatus";
import { useUpdatesStore } from "../stores/updates";
import { environmentChromeTint } from "../api/environment";
import { formatCount } from "../lib/format";
import { str } from "../lib/strings";
import QueryaButton from "./QueryaButton.vue";
import QueryaDivider from "./QueryaDivider.vue";
import EnvironmentBadge from "./EnvironmentBadge.vue";
import { QueryaIcon } from "./icons";

const emit = defineEmits<{
  openPreferences: [];
  openAbout: [];
}>();

const shell = useShellStore();
const nav = useShellNavStore();
const connections = useConnectionsStore();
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

/* #2462: the selected connection must be LIVE — a disconnected row keeps
   its name selected, but the dot and the name block belong to a session
   that actually exists. */
const connected = computed(() => {
  const id = nav.selectedConnectionId;
  return !!id && (connections.byId.get(id)?.connected ?? false);
});

/** #2105: the selected connection's environment tag — the compact badge
 * and the chrome tint read it (the Flutter status-bar parity,
 * querya_status_bar.dart:46). */
const activeEnvironment = computed(() => {
  const id = nav.selectedConnectionId;
  return id ? (connections.byId.get(id)?.environment ?? null) : null;
});

/** #2105: the chrome tint — production blends its accent @0.2 into the
 * surface, staging @0.1 (the `environmentChromeColor` parity); development
 * and untagged keep the bar as-is. */
const tintStyle = computed(() => {
  const tint = environmentChromeTint(activeEnvironment.value, "var(--q-glass-bg)");
  return tint ? { backgroundColor: tint } : {};
});

const durationLabel = computed(() => {
  if (lastQueryMs.value == null) return null;
  if (lastQueryMs.value < 1000) return `${lastQueryMs.value} ms`;
  return `${(lastQueryMs.value / 1000).toFixed(2)} s`;
});

/** Worded, like Flutter's `'$rowCount rows, $columnCount cols'` — the
 * visible text carries the verbal context the bare «R × C» lacked
 * (#2143), so no sr-only duplicate is needed. */
const countsLabel = computed(() => {
  const r = rowCount.value;
  const c = columnCount.value;
  if (r == null && c == null) return null;
  const cols = c == null ? "" : `, ${formatCount(c, str.column)}`;
  if (r == null) return formatCount(c!, str.column);
  return `${formatCount(r, str.row)}${cols}`;
});

const updateChip = computed(() => {
  const result = updates.lastCheck;
  return result && result.kind === "available" ? `Update ${result.version}` : null;
});
</script>

<template>
  <footer class="status-bar q-glass-bar" data-testid="status-bar" :style="tintStyle">
    <div class="left">
      <QueryaButton
        variant="ghost"
        size="sm"
        icon
        class="chrome-icon-btn"
        data-testid="status-sidebar-toggle"
        :aria-pressed="shell.sidebarOpen"
        :aria-label="shell.sidebarOpen ? 'Hide sidebar' : 'Show sidebar'"
        :data-tip="shell.sidebarOpen ? 'Hide sidebar (Ctrl+B)' : 'Show sidebar (Ctrl+B)'"
        data-tip-pos="top"
        @click="shell.toggleSidebar()"
      >
        <QueryaIcon name="sidebar" :size="14" />
      </QueryaButton>
      <QueryaDivider vertical />
      <span
        class="dot"
        :class="{ on: connected }"
        aria-hidden="true"
      />
      <template v-if="connected">
        <span class="name">{{ connectionName }}</span>
        <!-- #2105: the compact environment badge rides the connection
             name (the Flutter status bar, querya_status_bar.dart:121-126
             — name, Gap(6), badge, host). -->
        <EnvironmentBadge
          v-if="activeEnvironment"
          :environment="activeEnvironment"
          compact
        />
        <span v-if="connectionHost" class="host">{{ connectionHost }}</span>
        <span
          v-if="isReadOnly"
          class="ro-badge"
          data-tip="Read-only connection mode active"
          data-tip-pos="top"
        >
          <QueryaIcon name="lock" :size="12" />
          <span>Read-only</span>
        </span>
      </template>
      <span v-else class="muted">No connection</span>
      <!-- Persistent live region: the Working…/message swap replaces the
           node instead of mounting a new live region, so screen readers
           hear the transition (#2143). -->
      <span class="status-live" role="status" aria-live="polite">
        <!-- Flutter shows a 10px accent spinner while busy, not text; the
             sr-only copy keeps the #2143 live-region announcement. -->
        <template v-if="isBusy">
          <span class="spinner" aria-hidden="true" />
          <span class="sr-only">Working…</span>
        </template>
        <span v-else-if="statusMessage" class="msg">{{ statusMessage }}</span>
      </span>
    </div>
    <div class="right">
      <span
        v-if="durationLabel || countsLabel"
        class="metrics"
        aria-live="polite"
      >
        <span v-if="durationLabel" class="metric">
          <QueryaIcon name="timer" :size="12" />
          <span class="mono">{{ durationLabel }}</span>
        </span>
        <span v-if="countsLabel" class="metric">
          <QueryaIcon name="rows" :size="12" />
          <span class="mono">{{ countsLabel }}</span>
        </span>
      </span>
      <QueryaButton
        v-if="updateChip"
        variant="secondary"
        size="sm"
        class="update-chip"
        data-testid="status-update-chip"
        :data-tip="`${updateChip} — open About`"
        data-tip-pos="top-end"
        @click="emit('openAbout')"
      >
        <QueryaIcon name="refresh" :size="12" />
        <span>{{ updateChip }}</span>
      </QueryaButton>
      <QueryaButton
        variant="ghost"
        size="sm"
        icon
        class="chrome-icon-btn"
        data-testid="status-preferences"
        aria-label="Preferences"
        data-tip="Preferences (Ctrl+,)"
        data-tip-pos="top-end"
        @click="emit('openPreferences')"
      >
        <QueryaIcon name="settings" :size="14" />
      </QueryaButton>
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
  /* Glass chrome (#2612 wave 1) — material rides `.q-glass-bar`; the
     environment tint (#2105) paints over it inline, as on the title bar. */
  border-top: 1px solid var(--q-border-hairline);
  font-size: 11px;
  color: var(--q-foreground);
  user-select: none;
  z-index: var(--q-z-bar);
}

.left,
.right {
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
  min-width: 0;
}

/* #2725: the chip rides the kit secondary recipe (glass + hairline +
   vibrancy edge) — the accent tint below is a MODIFIER on top of it, the
   pill shape is the chip's identity. The icon buttons are kit ghost
   .q-btn--icon (28px, above the #2143 24px floor) — no local copies. */
.update-chip {
  border-color: color-mix(in srgb, var(--q-primary) 35%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--q-primary) 12%, transparent);
  color: var(--q-primary);
  font-size: 11px;
  padding: 0 var(--q-space-2);
}

/* .q-btn prefix outranks the kit's own secondary hover (one class more,
   so the accent step survives regardless of style-injection order). */
.q-btn.update-chip:hover:not(:disabled) {
  background: color-mix(in srgb, var(--q-primary) 20%, transparent);
}

.left {
  flex: 1;
}

.right {
  flex: 0 0 auto;
}

/* Kit ghost icon (#2725): the button IS the kit — the class only pulls
   the chrome icons back to the quiet muted colour and fits the kit's
   28px box into the 26px status bar (#2143 floor stays respected).
   The .q-btn companion outranks the kit's own .q-btn--icon.q-btn--sm
   width rule regardless of injection order. */
.chrome-icon-btn.q-btn {
  color: var(--q-muted-foreground);
  width: 24px;
  height: 24px;
}

.chrome-icon-btn.q-btn:hover {
  color: var(--q-foreground);
}

/* Pressed (sidebar open) keeps the old colour-only accent, not the kit's
   active tint — the status bar is quiet chrome. */
.chrome-icon-btn.q-btn[aria-pressed="true"] {
  color: var(--q-primary);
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
.msg {
  color: var(--q-muted-foreground);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Read-only badge — Flutter `lock_outline` 12px + «Read-only» 10px w600
   in the warning colour, no chip (querya_status_bar.dart). */
.ro-badge {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--q-warning);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}

/* QueryaSpinner parity — querya_spinner.dart:57-66: accent arc on a faint
   track, stroke 1.5; the status bar draws it at 10px while busy. */
.spinner {
  width: 10px;
  height: 10px;
  border: 1.5px solid color-mix(in srgb, var(--q-primary) 35%, transparent);
  border-top-color: var(--q-primary);
  border-radius: 999px;
  animation: q-status-spin 0.7s linear infinite;
  flex: 0 0 auto;
}

@keyframes q-status-spin {
  to {
    transform: rotate(360deg);
  }
}

.metric {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--q-muted-foreground);
}

.mono {
  font-family: var(--q-font-mono);
  font-size: 10px;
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
  gap: var(--q-space-2);
}
</style>
