<script setup lang="ts">
/**
 * #2390: the Theme Studio — the theme-wave's editor slice. Live color edits
 * of a `querya.theme.v1` draft (Flutter `theme_editor_dialog.dart` parity)
 * with the store's apply-without-persist preview contract (#2439): every
 * edit debounces into `themeStore.previewTheme`, Done/close rides
 * `endPreview` (the pre-preview selection returns), and Export writes the
 * FULL-token v1 JSON through the save dialog + `write_text_file` (#2099).
 *
 * The draft source follows the Flutter loader: a scanned queryaCustom entry
 * edits its manifest (full fidelity); everything else drafts from the
 * applied theme and exports as an `"<id>-edited"` copy.
 */
import { onMounted, onUnmounted, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";
import { useThemeStore } from "../stores/theme";
import { usePreferencesStore } from "../stores/preferences";
import { useQueryaMotion } from "../motion";
import { readStoredTheme, themeFadeDuration } from "../theme/queryaTheme";
import {
  colorAlpha,
  formatQueryaThemeColor,
  formatVsCodeColor,
  parseQueryaThemeColor,
  withAlphaByte,
} from "../theme/parser/color";
import {
  queryaThemeDarkDefault,
  queryaThemeLightDefault,
} from "../theme/parser/queryaTheme";
import type { ThemeEntry } from "../api/themes";
import { themesRead } from "../api/themes";
import {
  STUDIO_FIELDS,
  loadThemeStudioDraft,
  studioDraftToTheme,
  studioExportId,
  studioExportJson,
  studioFieldHex,
  studioSetFieldHex,
  type ThemeStudioDraft,
  type ThemeStudioField,
} from "../theme/themeStudio";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

const themeStore = useThemeStore();
const prefs = usePreferencesStore();
const motion = useQueryaMotion();

const draft = ref<ThemeStudioDraft | null>(null);
const loading = ref(false);
const saving = ref(false);
const error = ref<string | null>(null);
const savedMsg = ref<string | null>(null);

/** The UI sections — both editor and workbench fields live in the v1
 * `editor_colors` map; the split is presentation only. */
const groups = [
  { id: "interface", title: "Interface" },
  { id: "editor", title: "Editor" },
  { id: "workbench", title: "Workbench chrome" },
] as const;

function fieldsOf(group: (typeof groups)[number]["id"]): ThemeStudioField[] {
  return STUDIO_FIELDS.filter((f) => f.group === group);
}

function selectedEntry(): ThemeEntry | null {
  const id = themeStore.selectedId;
  if (id == null) return null;
  return themeStore.scan?.themes.find((t) => t.id === id) ?? null;
}

/** Flutter `ThemeEditorLoader.fromController` + the initial preview. */
async function loadDraft() {
  loading.value = true;
  error.value = null;
  savedMsg.value = null;
  try {
    const theme =
      themeStore.appliedTheme ??
      (readStoredTheme() === "light"
        ? queryaThemeLightDefault
        : queryaThemeDarkDefault);
    const loaded = await loadThemeStudioDraft({
      entry: selectedEntry(),
      theme,
      read: themesRead,
    });
    // Closed mid-load (Flutter `if (!mounted) return`): the preview never
    // starts and the draft never mounts — endPreview already ran (or had
    // nothing to restore).
    if (!props.open) return;
    draft.value = loaded;
    previewNow();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

// ── Preview (the #2439 apply-without-persist contract) ────────────────
// Flutter's 150ms debounce: a keystroke burst previews once. The preview
// never persists — endPreview restores whatever was applied before.
let previewTimer: ReturnType<typeof setTimeout> | null = null;

function previewNow() {
  const d = draft.value;
  if (d == null) return;
  themeStore.previewTheme(studioDraftToTheme(d), studioExportId(d), 0);
}

function schedulePreview() {
  if (previewTimer != null) clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    previewTimer = null;
    previewNow();
  }, 150);
}

function closePreviewTimer() {
  if (previewTimer != null) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
}

// ── Edits ─────────────────────────────────────────────────────────────
/** The native color input: opaque `#rrggbb` only — alpha rides the hex box. */
function swatchValue(field: ThemeStudioField): string {
  const hex = draft.value == null ? null : studioFieldHex(draft.value, field);
  if (hex == null) return "#000000";
  try {
    return formatVsCodeColor(parseQueryaThemeColor(hex)).slice(0, 7);
  } catch {
    return "#000000";
  }
}

/** The alpha byte of a draft hex, null when absent/unparseable. */
function alphaOf(hex: string | null): number | null {
  if (hex == null) return null;
  try {
    return colorAlpha(parseQueryaThemeColor(hex));
  } catch {
    return null;
  }
}

function onSwatch(field: ThemeStudioField, e: Event) {
  const d = draft.value;
  if (d == null) return;
  const value = (e.target as HTMLInputElement).value;
  const prevAlpha = alphaOf(studioFieldHex(d, field));
  try {
    let c = parseQueryaThemeColor(value);
    // The native color input is opaque-only: a translucent token keeps its
    // alpha byte instead of silently going solid.
    if (prevAlpha != null && prevAlpha < 0xff) {
      c = withAlphaByte(c, prevAlpha);
    }
    studioSetFieldHex(d, field, formatQueryaThemeColor(c));
    error.value = null;
    savedMsg.value = null;
    schedulePreview();
  } catch {
    // Unparseable swatch values cannot come from a color input — the hex
    // box stays the authoritative editor.
  }
}

function onHex(field: ThemeStudioField, e: Event) {
  const d = draft.value;
  if (d == null) return;
  const raw = (e.target as HTMLInputElement).value;
  // The :value binding echoes the draft back through a change event after
  // the re-render — an echo of the current value is not an edit.
  if (raw === studioFieldHex(d, field)) return;
  if (studioSetFieldHex(d, field, raw)) {
    error.value = null;
    savedMsg.value = null;
    schedulePreview();
  } else {
    error.value = `Invalid color "${raw}" for ${field.label}.`;
    // Snap the box back: a failed edit must not leave stale DOM text
    // masquerading as the draft value.
    (e.target as HTMLInputElement).value = studioFieldHex(d, field) ?? "";
  }
}

// ── Export (save-to-querya.theme.v1) ───────────────────────────────────
async function exportTheme() {
  const d = draft.value;
  if (d == null || saving.value) return;
  saving.value = true;
  error.value = null;
  try {
    const json = studioExportJson(d); // round-trip-validated on the wire
    const path = await save({
      defaultPath: `${studioExportId(d)}.json`,
      filters: [{ name: "Querya theme", extensions: ["json"] }],
    });
    if (path == null) return; // the save dialog's Cancel
    // The #2099 save-export writer — the same wire the result-grid export
    // rides; a save inside the themes folder joins the next scan refresh.
    await invoke("write_text_file", { path, contents: json });
    // A save into the themes folder shows up on the next scan refresh; a
    // refresh ALREADY in flight predates the write and misses the new file
    // (refreshScan no-ops while scanning) — the voice says so instead of
    // implying the catalog updated. Capture `scanning` BEFORE the await:
    // an in-flight scan can finish during it, and its result would then lie
    // (the scan predates the write either way — #2469).
    const wasScanning = themeStore.scanning;
    await themeStore.refreshScan();
    savedMsg.value = wasScanning
      ? `Saved ${path}. A catalog refresh is already in flight — press Refresh themes if it doesn't appear.`
      : `Saved ${path}.`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    saving.value = false;
  }
}

// ── Lifecycle ─────────────────────────────────────────────────────────
function close() {
  emit("close");
}

// `immediate`: the App-mounted instance starts closed (the close branch is
// a no-op then); a mount with open=true must load without a toggle.
watch(
  () => props.open,
  async (open) => {
    if (open) {
      await loadDraft();
      return;
    }
    // Done / Escape / scrim: the timer and the preview contract close
    // together (Flutter dispose → endEditorPreview).
    closePreviewTimer();
    draft.value = null;
    if (themeStore.previewActive) {
      themeStore.endPreview(
        themeFadeDuration(motion.level.value, prefs.state.animateThemeChanges),
      );
    }
  },
  { immediate: true },
);

function onKey(e: KeyboardEvent) {
  // C127: window-level Escape with an open guard — the focus trap is
  // Tab-only, and the overlay @keydown misses clicks on non-focusable
  // copy (the hint text).
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    close();
  }
}
onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => {
  window.removeEventListener("keydown", onKey, true);
  // #2731: close() clears the debounced preview, but an UNMOUNT without a
  // close (the first teardown change) would let a scheduled previewNow
  // fire on a dead component — the timer rides with the component.
  closePreviewTimer();
});
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="theme-studio"
    @click.self="close"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-label="Theme Studio"
    >
      <h2>Theme Studio</h2>
      <p class="hint">
        Fine-tune color tokens with live preview — Export theme… saves
        <code>querya.theme.v1</code>.
      </p>
      <p v-if="error" class="err" role="alert" data-testid="studio-error">
        {{ error }}
      </p>
      <p
        v-else-if="savedMsg"
        class="ok"
        role="status"
        data-testid="studio-saved"
      >
        {{ savedMsg }}
      </p>
      <p v-if="loading" class="hint" data-testid="studio-loading">Loading…</p>
      <template v-else-if="draft">
        <p class="info-pill" data-testid="studio-info">
          {{
            draft.readOnlySource
              ? `Editing copy of "${draft.name}" — export to save.`
              : `Editing "${draft.name}" — changes preview live.`
          }}
        </p>
        <div class="fields" data-testid="studio-fields">
          <section v-for="g in groups" :key="g.id" class="field-group">
            <h3 class="group-title">{{ g.title }}</h3>
            <label
              v-for="f in fieldsOf(g.id)"
              :key="f.key"
              class="color-row"
              :for="`studio-hex-${g.id}-${f.key}`"
            >
              <span class="color-label">{{ f.label }}</span>
              <input
                type="color"
                class="swatch"
                :value="swatchValue(f)"
                :data-testid="`studio-swatch-${g.id}-${f.key}`"
                :aria-label="`${f.label} color picker`"
                @input="onSwatch(f, $event)"
              />
              <input
                :id="`studio-hex-${g.id}-${f.key}`"
                type="text"
                class="hex"
                :value="studioFieldHex(draft, f) ?? ''"
                :placeholder="'—'"
                :data-testid="`studio-hex-${g.id}-${f.key}`"
                spellcheck="false"
                @change="onHex(f, $event)"
              />
            </label>
          </section>
        </div>
      </template>
      <footer>
        <QueryaButton
          variant="secondary"
          size="lg"
          data-testid="studio-reset"
          :disabled="loading || draft == null"
          @click="loadDraft"
        >
          Reset from current
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="lg"
          data-testid="studio-export"
          :disabled="loading || draft == null || saving"
          @click="exportTheme"
        >
          {{ saving ? "Saving…" : "Export theme…" }}
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          data-testid="studio-done"
          @click="close"
        >
          Done
        </QueryaButton>
      </footer>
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
  width: min(560px, 94vw);
  max-height: 86vh;
  padding: 18px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.hint {
  margin: 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.hint code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--q-destructive);
}

.ok {
  margin: 0;
  font-size: 12px;
  color: var(--q-success, var(--q-muted-foreground));
}

.info-pill {
  margin: 0;
  padding: 8px 12px;
  font-size: 12px;
  color: var(--q-muted-foreground);
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-surface) 60%, transparent);
}

.fields {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 10px 12px;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-md);
}

.field-group {
  display: flex;
  flex-direction: column;
}

.group-title {
  margin: 0 0 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.color-row {
  display: grid;
  grid-template-columns: 1fr auto 92px;
  align-items: center;
  gap: 10px;
  padding: 3px 0;
  font-size: 13px;
}

.color-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.swatch {
  width: 28px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-control);
  background: none;
  cursor: pointer;
}

.hex {
  height: 26px;
  padding: 0 6px;
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border);
  background: var(--q-sidebar-bg, transparent);
  color: var(--q-foreground);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>