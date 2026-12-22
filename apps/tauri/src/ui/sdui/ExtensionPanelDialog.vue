<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "../useFocusTrap";
import {
  extHostCall,
  extHostStop,
  mountExtensionPanel,
} from "../../api/extensions";
/** #2301: a mount failure may carry the child's stderr tail. */
type MountFailure = Error & { stderrTail?: string[] };
// #2587 (non-session, вне класса): the dialog's failures are the extension
// HOST session's (mount/ping of a child process keyed by extensionId, with
// its own teardown) — not a connections-store row's driver session, so
// there is no connected=true row for a dead tunnel to leave un-marked.
import { formatConnectionError } from "../../api/connection";
import { useConfirmStore } from "../../stores/confirm";
import { useShellStatusStore } from "../../stores/shellStatus";
import {
  type SduiActionEvent,
  type SduiDiagnostic,
  type SduiPanelNode,
} from "../../sdui";
import QueryaButton from "../QueryaButton.vue";
import SduiPanelRenderer from "./SduiPanelRenderer.vue";

const props = defineProps<{ open: boolean; extensionId: string }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef, undefined, () => emit("close"));
const emit = defineEmits<{ close: [] }>();

const loading = ref(false);
const error = ref<string | null>(null);
/** #2303: the descriptor's degradation trail (skipped nodes, enum
 * fallbacks) — rendered as a compact parser warning. */
const diagnostics = ref<SduiDiagnostic[]>([]);
const diagnosticsSummary = computed(() => {
  const parts = diagnostics.value
    .slice(0, 3)
    .map((d) => `${d.path}: ${d.message}`);
  const rest = diagnostics.value.length - parts.length;
  const tail = rest > 0 ? ` +${rest} more` : "";
  return `Parser: ${parts.join(" · ")}${tail}`;
});
/** #2301: the child's recent stderr lines, rendered under the error. */
const stderrTail = ref<string[]>([]);
const descriptor = ref<SduiPanelNode | null>(null);
const sessionId = ref<string | null>(null);
const lastAction = ref<string | null>(null);

/// #2310 U13: the status-bar error THIS dialog reported — the next boot
/// clears it, so a stale "crashed/killed" does not outlive the flow.
let reportedStatusError = false;

/// Stop one session and report its outcome — the SINGLE path for both
/// teardown and the replaced-boot collection (#2302 review): a zombie
/// boot's outcome gets the same treatment as the live session's.
/// `stale` = a NEWER boot owns the dialog: the outcome still tears the
/// session down, but its status-bar error must not land over the live
/// boot's state (#2310 review round 2).
async function stopSession(id: string, { stale = false } = {}) {
  const outcome = await extHostStop(id).catch(() => undefined);
  if (stale) return;
  if (outcome?.kind === "killed") {
    // A kill-on-timeout is a distinguishable state (#2134) — say so on
    // the status bar instead of swallowing it.
    useShellStatusStore().setError(
      // The timeout lives in Rust (SHUTDOWN_TIMEOUT) — no number here
      // to lie when it changes (#2310 U13).
      "Extension did not answer in time — killed",
    );
    reportedStatusError = true;
  } else if (outcome?.kind === "crashed") {
    // #2299: the child died on its own terms — report the exit status.
    const how =
      outcome.signal != null
        ? `signal ${outcome.signal}`
        : `code ${outcome.code ?? "?"}`;
    useShellStatusStore().setError(`Extension crashed (${how})`);
    reportedStatusError = true;
  }
}

async function teardown() {
  const id = sessionId.value;
  sessionId.value = null;
  descriptor.value = null;
  if (id) await stopSession(id);
}

let bootGeneration = 0;
/** Component lifetime — a boot resolving AFTER unmount must not write
 * state into a dead component nor leave its session running (#2302
 * review). */
let unmounted = false;

async function boot() {
  // #2302: every boot is a generation. A replaced boot (open→close→open
  // or a fast re-open) collects its OWN session instead of writing stale
  // state over the live one — the U2 root cause was the shared constant
  // session id, now keyed by the generation.
  const generation = ++bootGeneration;
  // #2310 U13: a new boot takes over the status bar — clear the previous
  // boot's reported error (and only that one).
  if (reportedStatusError && useShellStatusStore().status.phase === "error") {
    useShellStatusStore().clear();
  }
  reportedStatusError = false;
  loading.value = true;
  error.value = null;
  stderrTail.value = [];
  diagnostics.value = [];
  lastAction.value = null;
  try {
    const mounted = await mountExtensionPanel(
      props.extensionId,
      `${props.extensionId}-g${generation}`,
      // #2563: the sandbox consent dialog — mountExtensionPanel calls
      // this ONLY when the Rust gate is pending (a DIRECT launch of a
      // `network: none` manifest). The shared confirm dialog carries
      // it; cancelling falls back to the R1-R3 sandbox_note (the tail
      // renders under the error, and the session keeps its note).
      () =>
        useConfirmStore().confirm({
          title: "Run without OS sandbox?",
          message:
            "This extension declares network: none, but this launch path " +
            "(Windows, or a Linux probe failure) does not enforce it — the " +
            "extension may access your user session beyond the manifest " +
            "policy. Only continue if you trust this extension package.",
          confirmLabel: "Run without OS sandbox",
          holdSeconds: 0,
        }),
    );
    if (unmounted || generation !== bootGeneration) {
      // Replaced mid-mount or the component unmounted: the new boot (or
      // nobody) owns the dialog. Take this session down through the SAME
      // outcome path as teardown so nothing lingers, silently or not.
      await stopSession(mounted.sessionId, { stale: true });
      return;
    }
    sessionId.value = mounted.sessionId;
    descriptor.value = mounted.descriptor;
    diagnostics.value = mounted.diagnostics ?? [];
  } catch (err) {
    if (unmounted || generation !== bootGeneration) return;
    error.value = formatConnectionError(err);
    // #2301: the diagnostics the mount captured — render them with the
    // error, not after teardown swallowed the session.
    stderrTail.value = (err as MountFailure).stderrTail ?? [];
    await teardown();
  } finally {
    if (generation === bootGeneration) loading.value = false;
  }
}

// `immediate`: the App-mounted instance starts closed (the teardown
// branch is a no-op then); a mount with open=true — the async chunk
// resolving after the shell already flipped `open` — must boot without a
// toggle (the ThemeStudioDialog pattern; the #2111 e2e hit it on a cold
// module registry).
watch(
  () => props.open,
  async (open) => {
    if (open) {
      await boot();
      // C125: closed mid-boot — the session mounted after teardown ran.
      if (!props.open) await teardown();
    } else {
      await teardown();
    }
  },
  { immediate: true },
);

onUnmounted(() => {
  unmounted = true;
  void teardown();
});

async function onAction(e: SduiActionEvent) {
  lastAction.value = `${e.nodeId}:${e.action}`;
  if (e.action === "ping" && sessionId.value) {
    try {
      const pong = await extHostCall(sessionId.value, "system.ping");
      lastAction.value = `system.ping → ${JSON.stringify(pong)}`;
    } catch (err) {
      lastAction.value = formatConnectionError(err);
    }
    return;
  }
  if (e.action === "dismiss") {
    emit("close");
  }
}


// The teardown half lives in the unmounted-flag hook above (#2310 U14:
// this block used to register a second, dead teardown).
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="extension-panel-dialog"
    @click.self="emit('close')"
  >
    <div
      class="shell"
      role="dialog"
      aria-modal="true"
      :aria-label="`Extension panel · ${props.extensionId}`"
    >
      <h2 class="eyebrow">Extension · {{ props.extensionId }}</h2>
      <p
        v-if="loading"
        class="status"
        role="status"
        aria-live="polite"
        data-testid="extension-panel-loading"
      >
        Starting extension…
      </p>
      <template v-else-if="error">
        <p
          class="status status--error"
          role="alert"
          data-testid="extension-panel-error"
        >
          {{ error }}
        </p>
        <pre
          v-if="stderrTail.length"
          class="stderr"
          data-testid="extension-panel-stderr"
          >{{ stderrTail.join("\n") }}</pre
        >
      </template>
      <SduiPanelRenderer
        v-else-if="descriptor"
        :descriptor="descriptor"
        @action="onAction"
      />
      <p
        v-if="diagnostics.length"
        class="diag"
        role="status"
        data-testid="extension-panel-diagnostics"
      >
        {{ diagnosticsSummary }}
      </p>
      <p
        v-if="lastAction"
        class="trace"
        role="status"
        aria-live="polite"
        data-testid="extension-panel-last-action"
      >
        {{ lastAction }}
      </p>
      <div class="footer">
        <QueryaButton variant="ghost" size="sm" @click="emit('close')">
          Close
        </QueryaButton>
      </div>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: center;
  padding: var(--q-space-6);
}

.shell {
  /* #2302: a long descriptor scrolls INSIDE the shell — Close stays
     reachable (sticky footer below). */
  max-height: min(80vh, 100%);
  overflow-y: auto;
}




.status {
  margin: 0;
  font-size: 13px;
}

.status--error {
  color: var(--q-danger);
}

.stderr {
  margin: 0;
  max-height: 140px;
  overflow: auto;
  padding: var(--q-space-2);
  border-radius: var(--q-radius-md);
  border: 1px solid var(--q-border-strong);
  background: var(--q-sidebar-bg);
  font-family: var(--q-font-mono);
  font-size: 11px;
  color: var(--q-muted-foreground);
  white-space: pre-wrap;
  word-break: break-word;
}

.diag {
  margin: 0;
  font-size: 11px;
  font-family: var(--q-font-mono);
  color: var(--q-muted-foreground);
  overflow-wrap: anywhere;
}


.footer {
  position: sticky;
  bottom: -20px;
  margin-bottom: -20px;
  padding-bottom: var(--q-space-5);
  background: var(--q-surface);
  display: flex;
  justify-content: flex-end;
}
</style>
