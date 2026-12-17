<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";
import { QueryaIcon } from "./icons";
import {
  parseConnectionUrlInput,
  type ParsedConnection,
} from "../api/connectionUrl";

/**
 * #2101: the New-connection-from-URL dialog — the Flutter
 * `new_connection_url_dialog.dart` port. Paste a database URI, watch the
 * parse preview (`TYPE • canonical name`, the #1257 naming rules); Create
 * emits the parsed row and the dialog closes — the store's connect helper
 * surfaces its own failures in the status bar, the same dismiss-first
 * contract the NewConnectionDialog forms follow.
 */
const open = defineModel<boolean>("open", { required: true });
const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => open.value, overlayRef);
const emit = defineEmits<{
  create: [payload: ParsedConnection];
}>();

const url = ref("");
const urlEl = ref<HTMLInputElement | null>(null);
const parsed = ref<{ row: ParsedConnection | null; error: string | null }>({
  row: null,
  error: null,
});
/** Flutter `_touched`: an empty field errors only once it was typed in. */
const touched = ref(false);

function reparse() {
  parsed.value = parseConnectionUrlInput(url.value);
}

watch(url, () => {
  touched.value = true;
  reparse();
});

watch(open, async (v) => {
  if (!v) return;
  url.value = "";
  touched.value = false;
  parsed.value = { row: null, error: null };
  await nextTick();
  urlEl.value?.focus();
});

const row = computed(() => parsed.value.row);
const error = computed(() =>
  touched.value ? parsed.value.error : null,
);
const isSuccess = computed(() => row.value != null && error.value == null);

/**
 * A server row needs a host to dial and sqlite its file path — the
 * hostless-URI case previews as `<Type> (URI)` but does not create.
 */
const canCreate = computed(
  () => row.value != null && (row.value.host ?? "").trim().length > 0,
);

function dismiss() {
  open.value = false;
}

function onCreate() {
  touched.value = true;
  reparse();
  const r = parsed.value.row;
  if (!r || !canCreate.value) return;
  // Flutter: Navigator.pop once the save gate accepted. The Tauri dialogs
  // dismiss first and the store surfaces its own connect failures.
  dismiss();
  emit("create", r);
}

function onKey(e: KeyboardEvent) {
  if (!open.value) return;
  if (e.key === "Escape") {
    e.preventDefault();
    dismiss();
  } else if (e.key === "Enter") {
    // Enter confirms; a focused button/link already handles Enter
    // natively — firing the primary action too would double-run it
    // (#2140, the NewConnectionDialog rule).
    const target = e.target as HTMLElement | null;
    if (target?.closest("button")) return;
    e.preventDefault();
    onCreate();
  }
}

onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => window.removeEventListener("keydown", onKey, true));
</script>

<template>
  <Transition name="q-overlay">
  <!-- Teleport outside #app zoom so backdrop-filter (bokeh) can sample the UI. -->
  <Teleport to="body">
    <div
      v-if="open"
      ref="overlayRef"
      class="overlay q-modal-scrim"
      data-testid="new-connection-url-dialog"
      @click.self="dismiss"
    >
      <div
        class="dialog q-dialog-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ncu-title"
      >
        <header class="hdr">
          <h2 id="ncu-title">New connection from URL</h2>
          <p class="sub">
            Create a connection by pasting a database URI (e.g.
            postgresql://user:pass@host:5432/db).
          </p>
        </header>

        <div class="body">
          <div
            class="url-row"
            :class="{ ok: isSuccess, err: error != null }"
            data-testid="ncu-url-row"
          >
            <QueryaIcon
              class="url-ico"
              :name="
                error != null
                  ? 'error'
                  : isSuccess
                    ? 'checkCircle'
                    : 'link'
              "
              :size="18"
            />
            <input
              ref="urlEl"
              v-model="url"
              type="text"
              placeholder="database://user:pass@host:port/db"
              spellcheck="false"
              autocomplete="off"
              data-testid="ncu-url"
            />
          </div>
          <p v-if="error" class="err" data-testid="ncu-error">
            {{ error }}
          </p>
          <div v-else-if="row" class="preview" data-testid="ncu-preview">
            <QueryaIcon name="taskAlt" :size="16" />
            <span data-testid="ncu-preview-text">
              {{ row.type.toUpperCase() }} • {{ row.name }}
            </span>
          </div>
        </div>

        <footer>
          <QueryaButton variant="ghost" size="lg" @click="dismiss">
            Cancel
          </QueryaButton>
          <QueryaButton
            variant="primary"
            size="lg"
            :disabled="!canCreate"
            data-testid="ncu-create"
            @click="onCreate"
          >
            Create
          </QueryaButton>
        </footer>
      </div>
    </div>
  </Teleport>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: center;
  padding: 4vh 4vw;
}

.dialog {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  /* Flutter's dialogConstraints maxWidth 580 / minWidth 420. */
  width: min(580px, 100%);
  min-width: min(420px, 100%);
}

.hdr {
  flex: 0 0 auto;
  padding: 20px 24px 8px;
  display: flex;
  flex-direction: column;
}

h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.sub {
  margin: 6px 0 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--q-muted-foreground);
}

.body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px 24px 8px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* The input rides a status container — the border colours the parse
   state (Flutter: error destructive / success primary / idle border@40%). */
.url-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 12px;
  border-radius: var(--q-radius-md);
  border: 1px solid var(--q-border-strong);
  background: color-mix(in srgb, var(--q-muted-foreground) 8%, transparent);
}

.url-row:focus-within {
  border-color: color-mix(in srgb, var(--q-primary) 55%, transparent);
}

.url-row.ok {
  border-color: color-mix(in srgb, var(--q-primary) 80%, transparent);
}

.url-row.err {
  border-color: color-mix(in srgb, var(--q-destructive) 80%, transparent);
}

.url-row.ok .url-ico {
  color: var(--q-primary);
}

.url-row.err .url-ico {
  color: var(--q-destructive);
}

.url-row .url-ico {
  color: var(--q-muted-foreground);
}

.url-row input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-size: 13px;
  height: 32px;
  outline: none;
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--q-destructive);
}

/* The parsed-row chip — TYPE • canonical name (Flutter's success panel). */
.preview {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-primary) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-primary) 30%, transparent);
  color: var(--q-primary);
  font-size: 12px;
  font-weight: 500;
}

.preview span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

footer {
  flex: 0 0 auto;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 14px 24px;
  border-top: 1px solid var(--q-border-hairline);
}
</style>