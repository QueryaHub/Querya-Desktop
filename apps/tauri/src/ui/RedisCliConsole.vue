<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from "vue";
import { redisExec } from "../api/redis";
import { useConnectionsStore } from "../stores/connections";
import { useConfirmStore } from "../stores/confirm";
import { useShellStatusStore } from "../stores/shellStatus";
import { QueryaIcon } from "./icons";
import {
  checkCliDangerousCommand,
  completeCommandPrefix,
  completeKeyPrefix,
  HISTORY_CAP,
  parseCliCommand,
  SUGGESTION_CAP,
} from "./redisCli";

/**
 * The Redis CLI console (#2089) — Flutter `RedisCliWorkspace` parity:
 * command execution with redis-cli-style output, Tab completion (command
 * names on the first token, scanned key names after it), ArrowUp/Down
 * history persisted per connection, and the dangerous-command confirm
 * through the shared #2104 confirm store + ConfirmDialog.
 */
const props = defineProps<{
  connectionId: string;
  /** The db the console targets on open — a typed `SELECT n` moves it. */
  db: number;
  /** `host:port` — the header chip and the connect banner. */
  endpoint: string;
  /** Scanned key names — the key-name completion source. */
  keys: readonly string[];
}>();
const emit = defineEmits<{ close: [] }>();

const confirmStore = useConfirmStore();
const connections = useConnectionsStore();

type CliEntry = {
  id: number;
  command: string;
  database: number;
  output: string;
  isError: boolean;
  latencyMs: number | null;
};

const entries = ref<CliEntry[]>([]);
const entriesEl = ref<HTMLElement | null>(null);
const inputEl = ref<HTMLInputElement | null>(null);
const inputText = ref("");
const suggestions = ref<string[]>([]);
/** Which list the suggestion chips complete — commands or key names. */
const suggestionMode = ref<"command" | "key">("command");
const executing = ref(false);
/** The console's own db (Flutter `_currentDb`): SELECT tracks it and
 * every later command re-selects against it (#1569's shared-socket
 * answer — the browser panes pass their own db per call). */
const cliDb = ref(props.db);

let entrySeq = 0;
function pushEntry(entry: Omit<CliEntry, "id">) {
  entries.value.push({ ...entry, id: ++entrySeq });
}

/* ─── History (Flutter `_loadHistory`/`_saveHistory` parity) ─────────── */

const historyKey = `redis_cli_history_${props.connectionId}`;
const history = ref<string[]>([]);
let historyIndex = -1;
let draftCommand = "";

function loadHistory() {
  try {
    const raw = localStorage.getItem(historyKey);
    if (!raw) return;
    const decoded: unknown = JSON.parse(raw);
    if (Array.isArray(decoded)) {
      history.value = decoded.map((entry) => String(entry));
    }
  } catch {
    // A corrupt slot degrades to empty history — never blocks the console.
  }
}

function recordHistory(raw: string) {
  const last = history.value[history.value.length - 1];
  if (last === raw) return;
  history.value.push(raw);
  if (history.value.length > HISTORY_CAP) {
    history.value = history.value.slice(-HISTORY_CAP);
  }
  try {
    localStorage.setItem(historyKey, JSON.stringify(history.value));
  } catch {
    // Storage full or blocked: history stays in memory for this session.
  }
}

/** ArrowUp/Down walk (Flutter `_handleHistoryNavigation` parity — the
 * in-progress draft is preserved and restored at the bottom of the
 * walk). */
function navigateHistory(up: boolean) {
  if (history.value.length === 0) return;
  if (up) {
    if (historyIndex === -1) draftCommand = inputText.value;
    if (historyIndex < history.value.length - 1) {
      historyIndex += 1;
      inputText.value = history.value[history.value.length - 1 - historyIndex]!;
    }
  } else if (historyIndex > 0) {
    historyIndex -= 1;
    inputText.value = history.value[history.value.length - 1 - historyIndex]!;
  } else if (historyIndex === 0) {
    historyIndex = -1;
    inputText.value = draftCommand;
  }
  void nextTick(caretToEnd);
}

function caretToEnd() {
  const el = inputEl.value;
  if (el) el.setSelectionRange(el.value.length, el.value.length);
}

/* ─── Tab completion (command names, then key names) ─────────────────── */

/** Swaps the token being typed for `match`. Command completion keeps a
 * trailing space (Flutter `_handleTabCompletion`); a completed key is
 * the whole argument, so it does not. */
function replaceLastToken(
  text: string,
  token: string,
  match: string,
  trailing: string,
): string {
  const at = text.lastIndexOf(token);
  const head = at < 0 ? text : text.slice(0, at);
  return `${head}${match}${trailing}`;
}

function completeToken() {
  const text = inputText.value;
  if (text === "") return;
  const tokens = parseCliCommand(text);
  if (tokens.length === 0) return;
  // The first token completes command names (Flutter parity); anything
  // after it completes the scanned key names (the issue's ask).
  const completingKey = tokens.length > 1;
  const token = completingKey ? tokens[tokens.length - 1]! : tokens[0]!;
  const matches = completingKey
    ? completeKeyPrefix(token, props.keys, SUGGESTION_CAP)
    : completeCommandPrefix(token);
  if (matches.length === 0) {
    suggestions.value = [];
    return;
  }
  if (matches.length === 1) {
    inputText.value = replaceLastToken(text, token, matches[0]!, completingKey ? "" : " ");
    suggestions.value = [];
  } else {
    suggestionMode.value = completingKey ? "key" : "command";
    suggestions.value = matches.slice(0, SUGGESTION_CAP);
  }
  void nextTick(caretToEnd);
}

function applySuggestion(suggestion: string) {
  const text = inputText.value;
  const tokens = parseCliCommand(text);
  if (tokens.length === 0) return;
  inputText.value = replaceLastToken(
    text,
    tokens[tokens.length - 1]!,
    suggestion,
    suggestionMode.value === "command" ? " " : "",
  );
  suggestions.value = [];
  inputEl.value?.focus();
  caretToEnd();
}

/* ─── Execution ──────────────────────────────────────────────────────── */

const HELP_TEXT =
  "Querya Redis CLI Console\n" +
  "Supported: any RESP command (GET, SET, HGETALL, XADD, EVAL, etc.)\n" +
  "Navigation: Up/Down for command history\n" +
  "Autocomplete: Tab completes command names and scanned key names\n" +
  'Commands: "clear" (clear screen), "help" (this help)';

function onInputKeydown(e: KeyboardEvent) {
  if (e.key === "ArrowUp") {
    e.preventDefault();
    navigateHistory(true);
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    navigateHistory(false);
  } else if (e.key === "Tab") {
    e.preventDefault();
    completeToken();
  } else if (e.key === "Enter") {
    e.preventDefault();
    void submit();
  }
}

async function submit() {
  const raw = inputText.value.trim();
  if (raw === "" || executing.value) return;
  suggestions.value = [];
  historyIndex = -1;
  draftCommand = "";
  inputText.value = "";

  // Client-side commands (Flutter `_submitCommand` parity).
  const lower = raw.toLowerCase();
  if (lower === "clear") {
    entries.value = [];
    return;
  }
  if (lower === "help") {
    pushEntry({
      command: raw,
      database: cliDb.value,
      output: HELP_TEXT,
      isError: false,
      latencyMs: null,
    });
    return;
  }

  recordHistory(raw);

  const args = parseCliCommand(raw);
  if (args.length === 0) return;

  const dangerous = checkCliDangerousCommand(args, cliDb.value);
  if (dangerous) {
    // The shared #2104 confirm store — one dialog app-wide, no second
    // modal here.
    const ok = await confirmStore.confirm({
      title: dangerous.title,
      message: dangerous.message,
      preview: raw,
      confirmLabel: "Run anyway",
    });
    if (!ok) {
      pushEntry({
        command: raw,
        database: cliDb.value,
        output: "(cancelled: operation aborted by user)",
        isError: false,
        latencyMs: null,
      });
      return;
    }
  }

  executing.value = true;
  try {
    const result = await redisExec(props.connectionId, args, cliDb.value);
    // SELECT tracking — only after a non-error reply (review round): a
    // rejected `SELECT 99` must not move the console off its db, and a
    // loose parseInt would accept `3abc` as 3. The server-side socket
    // and the tracked db then agree on every later command.
    if (
      args[0]!.toUpperCase() === "SELECT" &&
      args.length > 1 &&
      /^\d+$/.test(args[1]!) &&
      !result.isError
    ) {
      cliDb.value = Number.parseInt(args[1]!, 10);
    }
    pushEntry({
      command: raw,
      database: cliDb.value,
      output: result.output,
      isError: result.isError,
      latencyMs: result.latencyMs,
    });
  } catch (err) {
    // #2577: a dead tunnel un-marks the row and its error replaces the
    // opaque driver message.
    const msg = await connections.surfaceDriverError(
      err,
      props.connectionId,
    );
    pushEntry({
      command: raw,
      database: cliDb.value,
      output: `(error) ${msg}`,
      isError: true,
      latencyMs: null,
    });
  } finally {
    executing.value = false;
  }
}

/* ─── Chrome ─────────────────────────────────────────────────────────── */

const copiedId = ref(0);
let copyTimer: number | undefined;

async function copyOutput(entry: CliEntry) {
  try {
    // The old `if (!navigator.clipboard) return;` guard only muted the
    // missing API — a denied permission rejected past it silently (#2570).
    await navigator.clipboard.writeText(entry.output);
  } catch {
    // The same voice ConfirmDialog/DdlDialog use (#2471/#2533/#2565).
    useShellStatusStore().setError("Clipboard unavailable");
    return;
  }
  copiedId.value = entry.id;
  window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => (copiedId.value = 0), 2000);
}

watch(
  () => entries.value.length,
  async () => {
    await nextTick();
    const el = entriesEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  },
);

onMounted(() => {
  loadHistory();
  // Flutter `_addInitialBanner` parity.
  pushEntry({
    command: "INFO",
    database: cliDb.value,
    output:
      `Connected to Redis at ${props.endpoint} (db${cliDb.value}).\n` +
      "Type any Redis command (e.g. GET, HGETALL, INFO, PING). " +
      "Tab for autocomplete. Type \"clear\" to clear.",
    isError: false,
    latencyMs: null,
  });
});
</script>

<template>
  <div class="cli-console" data-testid="redis-cli-console">
    <header class="cli-head">
      <QueryaIcon name="terminal" :size="18" class="head-ico" />
      <span class="head-title">Redis CLI Console</span>
      <span class="head-conn">{{ endpoint }} [db{{ cliDb }}]</span>
      <span class="head-spacer" />
      <button
        type="button"
        class="btn"
        data-testid="redis-cli-clear"
        @click="entries = []"
      >
        Clear
      </button>
      <button
        type="button"
        class="btn"
        data-testid="redis-cli-close"
        @click="emit('close')"
      >
        Close CLI
      </button>
    </header>

    <div ref="entriesEl" class="cli-entries" data-testid="redis-cli-entries">
      <div v-for="entry in entries" :key="entry.id" class="entry">
        <div class="entry-head">
          <span class="entry-prompt">db{{ entry.database }} &gt;</span>
          <span class="entry-command">{{ entry.command }}</span>
          <span
            v-if="entry.latencyMs !== null"
            class="entry-latency"
            data-testid="entry-latency"
            >{{ entry.latencyMs }} ms</span
          >
          <button
            type="button"
            class="entry-copy"
            :aria-label="
              copiedId === entry.id
                ? 'Copied'
                : `Copy the output of ${entry.command}`
            "
            data-testid="entry-copy"
            @click="copyOutput(entry)"
          >
            <QueryaIcon name="copy" :size="13" />
            <span v-if="copiedId === entry.id" class="copied">Copied</span>
          </button>
        </div>
        <pre
          class="entry-output"
          :class="{
            error: entry.isError,
            nil: !entry.isError && entry.output.startsWith('(nil)'),
          }"
          >{{ entry.output }}</pre
        >
      </div>
    </div>

    <div
      v-if="suggestions.length"
      class="cli-suggestions"
      data-testid="redis-cli-suggestions"
    >
      <button
        v-for="s in suggestions"
        :key="s"
        type="button"
        class="suggestion"
        data-testid="cli-suggestion"
        @click="applySuggestion(s)"
      >
        {{ s }}
      </button>
    </div>

    <div class="cli-input-row">
      <span class="cli-prompt" data-testid="cli-prompt">db{{ cliDb }} &gt;</span>
      <input
        ref="inputEl"
        v-model="inputText"
        class="cli-input"
        data-testid="redis-cli-input"
        placeholder="Enter Redis command (Tab to autocomplete)..."
        spellcheck="false"
        autocomplete="off"
        @keydown="onInputKeydown"
      />
      <button
        type="button"
        class="btn primary"
        data-testid="redis-cli-run"
        :disabled="executing"
        @click="submit"
      >
        {{ executing ? "Running…" : "Run" }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.cli-console {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--q-editor-bg);
  color: var(--q-foreground);
}

/* Header toolbar — Flutter RedisCliWorkspace's 40px bar: terminal icon,
 * title, `host:port [dbN]` chip, Clear / Close CLI. */
.cli-head {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 16px;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--q-foreground) 6%, transparent);
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
}

.head-ico {
  color: var(--q-primary);
}

.head-title {
  font-size: 13px;
  font-weight: 600;
}

.head-conn {
  padding: 2px 6px;
  border-radius: 4px;
  font-family: var(--q-font-mono);
  font-size: 11px;
  color: var(--q-muted-foreground);
  background: color-mix(in srgb, var(--q-foreground) 10%, transparent);
}

.head-spacer {
  flex: 1;
}

.btn {
  font: inherit;
  font-size: 12px;
  border: none;
  border-radius: 4px;
  padding: 4px 10px;
  cursor: pointer;
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
  color: var(--q-foreground);
}

.btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.btn.primary {
  background: var(--q-primary);
  color: var(--q-primary-foreground);
  font-weight: 600;
}

.cli-entries {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px;
}

/* Flutter `_buildEntryItem` — one bordered card per execution. */
.entry {
  margin-bottom: 10px;
  padding: 8px;
  border-radius: 6px;
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
}

.entry-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.entry-prompt {
  font-family: var(--q-font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--q-primary);
  white-space: nowrap;
}

.entry-command {
  flex: 1;
  min-width: 0;
  font-family: var(--q-font-mono);
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.entry-latency {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: 3px;
  font-family: var(--q-font-mono);
  font-size: 10px;
  color: var(--q-muted-foreground);
  background: color-mix(in srgb, var(--q-foreground) 10%, transparent);
}

.entry-copy {
  appearance: none;
  border: 0;
  padding: 2px;
  background: transparent;
  color: var(--q-muted-foreground);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.copied {
  font-size: 10px;
}

.entry-output {
  margin: 0;
  font-family: var(--q-font-mono);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--q-foreground);
}

/* The Flutter entry colors: errors destructive, `(nil)` amber
 * (redis_cli_workspace.dart:883-886). */
.entry-output.error {
  color: var(--q-danger);
}

.entry-output.nil {
  color: #f97316;
}

/* Suggestion chips (Tab autocomplete) — Flutter's primary@0.15 chip. */
.cli-suggestions {
  display: flex;
  gap: 6px;
  padding: 6px 12px;
  flex-shrink: 0;
  overflow-x: auto;
  border-top: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  background: color-mix(in srgb, var(--q-foreground) 5%, transparent);
}

.suggestion {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 4px;
  font-family: var(--q-font-mono);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  color: var(--q-primary);
  background: color-mix(in srgb, var(--q-primary) 15%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-primary) 35%, transparent);
}

.cli-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  flex-shrink: 0;
  border-top: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
}

.cli-prompt {
  font-family: var(--q-font-mono);
  font-size: 13px;
  font-weight: 600;
  color: var(--q-primary);
  white-space: nowrap;
}

.cli-input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 13px;
  font-family: var(--q-font-mono);
  padding: 6px 8px;
  border-radius: 4px;
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  background: var(--q-editor-bg);
  color: var(--q-foreground);
}

.cli-input:focus {
  outline: 1px solid var(--q-primary);
  outline-offset: -1px;
}
</style>