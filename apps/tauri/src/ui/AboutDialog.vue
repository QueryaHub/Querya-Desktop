<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useUpdatesStore } from "../stores/updates";
import QueryaButton from "./QueryaButton.vue";

const PROJECT_URL = "https://github.com/QueryaHub/Querya-Desktop";

const props = defineProps<{ open: boolean }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{ close: [] }>();

const version = ref("…");
const stack = ref("tauri2-vue3");

// #2106: portable state for the badge (Flutter parity: the
// PreferencesAboutSection PORTABLE badge). `null` until fetched — a failed
// portable_info leaves the badge hidden instead of blocking the dialog.
const portable = ref<{ portable: boolean; dataDir: string } | null>(null);

const updates = useUpdatesStore();

const updateLabel = computed(() => {
  const result = updates.lastCheck;
  if (!result) return "";
  if (result.kind === "up-to-date") return `Up to date (${result.currentVersion})`;
  if (result.kind === "available") return `Version ${result.version} is available`;
  return `Update feed unavailable: ${result.detail}`;
});

watch(
  () => props.open,
  async (v) => {
    if (!v) return;
    try {
      const info = await invoke<{ version: string; stack: string }>("app_info");
      version.value = info.version;
      stack.value = info.stack;
    } catch {
      // A failed app_info must not fabricate a version (#2136).
      version.value = "unknown";
    }
    try {
      portable.value = await invoke<{ portable: boolean; dataDir: string }>(
        "portable_info",
      );
    } catch {
      portable.value = null;
    }
  },
);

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
    data-testid="about-dialog"
    @click.self="emit('close')"
  >
    <div class="card q-dialog-card" role="dialog" aria-modal="true" aria-label="About Querya">
      <span class="mark" aria-hidden="true" />
      <h2>Querya</h2>
      <p class="ver">Version {{ version }}</p>
      <p class="desc">A lightweight desktop SQL/NoSQL client.</p>
      <!-- #2106: the Flutter PORTABLE badge — the badge itself, the title
           and the "where the data lives" line all mirror
           PreferencesAboutSection (secrets stay in the OS keyring). -->
      <div v-if="portable?.portable" class="portable" data-testid="about-portable">
        <span class="portable-badge">PORTABLE</span>
        <p class="portable-title">Portable Mode Active</p>
        <p class="portable-desc">
          Data, themes and extensions are stored in the local QueryaData
          folder next to the binary. Connection passwords remain protected
          in the OS keyring.
        </p>
        <p class="portable-path" data-testid="about-portable-path">
          {{ portable.dataDir }}
        </p>
      </div>
      <p class="meta">
        {{ stack }} · Fluid + Liquid Glass · MIT License ·
        <!-- The opener plugin's first consumer (#2056) — links open in the
             system browser instead of the webview. -->
        <button type="button" class="link" @click="openUrl(PROJECT_URL)">
          Project home
        </button>
      </p>
      <p v-if="updates.lastCheck" class="update" data-testid="about-update-status">
        {{ updateLabel }}
      </p>
      <QueryaButton
        variant="secondary"
        size="sm"
        :disabled="updates.checking"
        @click="updates.runCheck(version)"
      >
        {{ updates.checking ? "Checking…" : "Check for updates" }}
      </QueryaButton>
      <QueryaButton variant="primary" size="md" @click="emit('close')">
        OK
      </QueryaButton>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-toast);
  place-items: center;
  padding: 24px;
}

.card {
  width: min(380px, 100%);
  padding: 28px 24px 20px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  /* Content-sized (#2629/ToSDialog pattern, #2636): a long portable path
     or update log scrolls inside the card instead of leaving the frame. */
  max-height: 92vh;
  overflow-y: auto;
}

.mark {
  width: 48px;
  height: 48px;
  border-radius: 999px;
  background: var(--q-primary);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--q-primary) 25%, transparent);
  margin-bottom: 6px;
}

h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.ver,
.desc,
.meta {
  margin: 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.meta {
  font-family: var(--q-font-mono);
  font-size: 11px;
  margin-top: 4px;
}

.update {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

/* Portable badge (#2106) — info-tone pill, Flutter QueryaBadge.status
   shape; the card is centered, the block is left-aligned like Flutter's. */
.portable {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: var(--q-radius-md);
  border: 1px solid color-mix(in srgb, var(--q-primary) 30%, transparent);
  background: color-mix(in srgb, var(--q-muted-foreground) 10%, transparent);
  text-align: left;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}

.portable-badge {
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--q-primary) 16%, transparent);
  color: var(--q-primary);
}

.portable-title {
  margin: 2px 0 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--q-foreground);
}

.portable-desc {
  margin: 0;
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.portable-path {
  margin: 0;
  font-family: var(--q-font-mono);
  font-size: 10px;
  color: var(--q-muted-foreground);
  overflow-wrap: anywhere;
}

.link {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: var(--q-primary);
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.card :deep(.q-btn) {
  margin-top: 12px;
  min-width: 88px;
}
</style>
