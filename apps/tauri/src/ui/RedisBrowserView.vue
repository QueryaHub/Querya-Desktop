<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import {
  redisDel,
  redisExec,
  redisExpire,
  redisReadKey,
  redisScanPage,
  redisSet,
  type RedisExecOutput,
  type RedisKeyMeta,
  type RedisKeyView,
  type Ttl,
} from "../api/redis";
import { useShellNavStore } from "../stores/shellNav";
import { useConnectionsStore } from "../stores/connections";
import { useConfirmStore } from "../stores/confirm";
import { useRedisDbStore } from "../stores/redisDb";
import { QueryaIcon } from "./icons";
import RedisCliConsole from "./RedisCliConsole.vue";
import { useObjectTreeStore } from "../stores/objectTree";

const nav = useShellNavStore();
const connections = useConnectionsStore();
const redisDb = useRedisDbStore();
/** The shared #2104 confirm dialog — every destructive redis op below
 * (key delete, folder multi-delete, field/member remove) settles through
 * it; no second modal in this view. */
const confirmStore = useConfirmStore();
const { selectedConnectionId } = storeToRefs(nav);

/** The db this pane targets (#2270): the sidebar's pick when there is
 * one, the connection profile's own db otherwise — Flutter's
 * selectedRedisDb with the profile as its initial value. */
const activeDb = computed(() => {
  const id = selectedConnectionId.value;
  if (!id) return 0;
  /* #2624 security review: the pane's db is the db the tree shaped the
   * selected key under — the node id carries it (`redis:db:<n>:key:...`).
   * The toolbar pick stays the fallback for a selection-less pane. */
  const obj = nav.selectedObject;
  const treeDb =
    obj && obj.kind === "key"
      ? /^redis:db:(\d+):/.exec(obj.objectId ?? "")
      : null;
  if (treeDb) return Number(treeDb[1]);
  const conn = connections.byId.get(id);
  // The sqlite variant carries a path, no database (#2270). The `in`
  // check doubles as the narrowing — the extension variant's open driver
  // id defeats the literal comparison (#2448).
  const fallback =
    conn && !("path" in conn) ? Number(conn.database) || 0 : 0;
  return redisDb.selectedDb(id, fallback);
});

/* #2624 — the toolbar state (MATCH pattern, Flat/Tree, delimiter) lives
   in the redisDb store: the sidebar tree shapes its key leaves from it
   and this pane edits it. Scan re-runs the tree, never a local list. */
const treeStore = useObjectTreeStore();
const ui = computed(() => {
  const id = selectedConnectionId.value;
  return id ? redisDb.uiFor(id) : null;
});
const pattern = computed({
  get: () => ui.value?.pattern ?? "*",
  set: (v: string) => {
    const id = selectedConnectionId.value;
    if (id) redisDb.setPattern(id, v);
  },
});
const viewMode = computed({
  get: () => ui.value?.mode ?? "flat",
  set: (v: "flat" | "tree") => {
    const id = selectedConnectionId.value;
    if (id) redisDb.setMode(id, v);
  },
});
const delimiter = computed({
  get: () => ui.value?.delimiter ?? ":",
  set: (v: string) => {
    const id = selectedConnectionId.value;
    if (id) redisDb.setDelimiter(id, v);
  },
});
const treeLoading = computed(
  () =>
    (selectedConnectionId.value
      ? treeStore.peek(selectedConnectionId.value)?.loading
      : undefined) ?? false,
);
function rescan() {
  const id = selectedConnectionId.value;
  if (id) void treeStore.refresh(id);
}

/** CLI completion keys — one scan when the console opens (the key list
   itself lives in the sidebar tree now). */
const metas = ref<RedisKeyMeta[]>([]);
async function scanCliKeys() {
  const id = selectedConnectionId.value;
  if (!id) return;
  try {
    const page = await redisScanPage(id, {
      db: activeDb.value,
      cursor: 0,
      pattern: "*",
      count: 200,
    });
    metas.value = page.metas;
  } catch {
    metas.value = [];
  }
}

const keyError = ref<string | null>(null);
/* #2624 — the selected key is the tree's selection: the value pane
   reads it, nothing in this pane picks keys anymore. */
const selectedKey = computed(() => {
  const obj = nav.selectedObject;
  return obj && obj.kind === "key" ? obj.name : null;
});
const view = ref<RedisKeyView | null>(null);
const stringEdit = ref("");
const valueDirty = ref(false);
const saving = ref(false);
const loadingKey = ref(false);

/* #2088 writes — the hash/set/zset editors' add-bar inputs and the
   inline TTL form (the Flutter editors keep their controllers in state
   the same way). */
const hashField = ref("");
const hashValue = ref("");
const setMember = ref("");
const zsetMember = ref("");
const zsetScore = ref("");
const ttlEditing = ref(false);
/** The TTL input's model — `v-model` on a `type="number"` input casts a
 * parsed value to number (Vue's looseToNumber), empty stays "". */
const ttlSeconds = ref<string | number>("");

/* #2089: the CLI console body swap (RedisCliWorkspace parity); the
   view-mode segments and delimiter edit the redisDb store (above), so
   the sidebar tree reshapes with them. */
const showCli = ref(false);

/* ─── Breadcrumbs (Flutter _crumbs parity) ─────────────────────────────
   `db{N}` › the selected key › `CLI Console` — the connection's name
   already rides the ConnectionHome header, so the root crumb starts at
   the db. Only the root crumb is clickable (the Flutter keys crumb). */
type Crumb = { label: string; clickable: boolean };
const crumbs = computed<Crumb[]>(() => {
  const list: Crumb[] = [{ label: `db${activeDb.value}`, clickable: true }];
  if (selectedKey.value) {
    list.push({ label: selectedKey.value, clickable: false });
  }
  if (showCli.value) {
    list.push({ label: "CLI Console", clickable: false });
  }
  return list;
});

function onRootCrumb() {
  nav.clearObject();
  view.value = null;
  stringEdit.value = "";
  showCli.value = false;
}

/* ─── CLI console inputs ─────────────────────────────────────────────── */
const cliKeys = computed(() => metas.value.map((m) => m.key));
const connLabel = computed(() => {
  const id = selectedConnectionId.value;
  const conn = id ? connections.byId.get(id) : undefined;
  // The extension variant's open driver id defeats literal narrowing —
  // the `in` exclusion restores it (#2448).
  return conn && !("extensionId" in conn) && conn.driver === "redis"
    ? `${conn.host}:${conn.port}`
    : "";
});

const canSave = computed(
  () =>
    view.value?.keyType === "string" && valueDirty.value && !saving.value,
);

function ttlLabel(ttl: Ttl): string {
  // Flutter redis_key_editor.dart `_formatTtl` parity (#2088): the -1/-2
  // magic values carry their own copy — "Key missing" is the -2 wording
  // (the key vanished between SCAN and TTL), never the no-expiry one.
  // Math.round matches Dart's toStringAsFixed(0) for the non-negative
  // seconds below (both round .5 up — 90s renders "2m 30s" on both).
  if (ttl.kind === "noExpiry") return "No expiry";
  if (ttl.kind === "absent") return "Key missing";
  const secs = ttl.seconds;
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.round(secs / 60)}m ${secs % 60}s`;
  if (secs < 86400)
    return `${Math.round(secs / 3600)}h ${Math.round((secs % 3600) / 60)}m`;
  return `${Math.round(secs / 86400)}d ${Math.round((secs % 86400) / 3600)}h`;
}

/* #2088 TTL edit — the inline form behind the label (Flutter's "Set TTL"
   dialog: seconds in, 0 removes the expiry). The host applies
   EXPIRE/PERSIST and answers with the post-write TTL, so the label
   patches without a reload. */
function startTtlEdit() {
  const ttl = view.value?.ttl;
  ttlSeconds.value = ttl && ttl.kind === "seconds" ? String(ttl.seconds) : "";
  ttlEditing.value = true;
}

async function applyTtl() {
  const id = selectedConnectionId.value;
  const key = selectedKey.value;
  const raw = String(ttlSeconds.value).trim();
  const secs = Number(raw);
  // Flutter `_showTtlDialog`: int.tryParse — unparseable input is ignored.
  if (!id || !key || raw === "" || !Number.isInteger(secs) || secs < 0) return;
  keyError.value = null;
  try {
    const ttl = await redisExpire(id, key, secs, activeDb.value);
    if (view.value) view.value = { ...view.value, ttl };
    ttlEditing.value = false;
  } catch (err) {
    // #2577: a dead tunnel un-marks the row and its error replaces the
    // opaque driver message.
    keyError.value = await connections.surfaceDriverError(err, id);
  }
}

/* #2291: loadKeys generation token — the #2033 convention's one gap in
   this zone: a connection switch mid-scan used to paint the OLD
   connection's page over the new list. */
/* C45: key reads race when the selection moves — a run token keeps the
   newest response for the newest key. */
let keyGen = 0;

/** Reads one key into the value pane. The tree's selection drives it —
 * `keyGen` drops a stale response when the selection moves. */
async function loadKey(key: string) {
  const id = selectedConnectionId.value;
  if (!id) return;
  const gen = ++keyGen;
  valueDirty.value = false;
  ttlEditing.value = false; // #2088: the inline TTL form follows the selection
  keyError.value = null;
  loadingKey.value = true;
  view.value = null;
  try {
    // The type resolves server-side: the sidebar badge is display data,
    // the pane never carries it around.
    const payload = await redisReadKey(id, key, null, activeDb.value);
    if (gen !== keyGen) return;
    view.value = payload;
    stringEdit.value = payload.keyType === "string" ? (payload.value ?? "") : "";
  } catch (err) {
    const msg = await connections.surfaceDriverError(err, id);
    if (gen !== keyGen) return;
    view.value = null;
    stringEdit.value = "";
    keyError.value = msg;
  } finally {
    if (gen === keyGen) loadingKey.value = false;
  }
}

watch(selectedKey, (key) => {
  if (key) void loadKey(key);
});

async function saveValue() {
  const id = selectedConnectionId.value;
  const key = selectedKey.value;
  if (!id || !key || view.value?.keyType !== "string") return;
  saving.value = true;
  keyError.value = null;
  try {
    await redisSet(id, key, stringEdit.value, activeDb.value);
    valueDirty.value = false;
    if (view.value?.keyType === "string") {
      view.value = { ...view.value, value: stringEdit.value };
    }
  } catch (err) {
    keyError.value = await connections.surfaceDriverError(err, id);
  } finally {
    saving.value = false;
  }
}

/* ─── #2088 delete ─────────────────────────────────────────────────────
   One DEL path behind the header button, the key-row ✕ and the folder's
   multi-delete; the confirm is the shared #2104 store. Returns the banner
   copy on a host error, null on success or cancel. */
async function deleteKeys(
  keys: readonly string[],
  message: string,
  preview: string,
): Promise<string | null> {
  const id = selectedConnectionId.value;
  if (!id || keys.length === 0) return null;
  const ok = await confirmStore.confirm({
    title: "Destructive Operation Detected",
    message,
    preview,
    confirmLabel: "Delete",
  });
  if (!ok) return null;
  try {
    await redisDel(id, [...keys], activeDb.value);
  } catch (err) {
    return await connections.surfaceDriverError(err, id);
  }
  // #2624 — the tree owns the key list: a delete re-runs it, and a
  // deleted selection drops back to the "select a key" pane through the
  // shared clear path.
  void treeStore.refresh(id);
  if (selectedKey.value !== null && removedSet(keys).has(selectedKey.value)) {
    nav.clearObject();
    view.value = null;
    stringEdit.value = "";
    valueDirty.value = false;
  }
  return null;
}

function removedSet(keys: readonly string[]): Set<string> {
  return new Set(keys);
}

/** The detector's copy for a single key (DestructiveSqlType.redisDel,
 * targetName 'key (type)'). */
function keyDeleteCopy(
  key: string,
  type: string,
): { message: string; preview: string } {
  return {
    message: `Permanently deletes Redis key "${key} (${type})". This cannot be undone.`,
    preview: `DEL ${key}`,
  };
}

async function deleteSelectedKey() {
  const key = selectedKey.value;
  const v = view.value;
  if (!key || !v) return;
  const copy = keyDeleteCopy(key, v.keyType === "unsupported" ? v.raw : v.keyType);
  const err = await deleteKeys([key], copy.message, copy.preview);
  if (err) keyError.value = err;
}

/* ─── #2088 hash/set/zset writes ───────────────────────────────────────
   One host pipe (`redis_exec`, the #2089 command forwarder) plus a key
   reload — the Flutter editors' `await _load()` parity. Errors land in
   the value-pane banner; the add-bar inputs clear on success only. */
async function runWrite(args: string[]): Promise<boolean> {
  const id = selectedConnectionId.value;
  const key = selectedKey.value;
  if (!id || !key) return false;
  keyError.value = null;
  let res: RedisExecOutput;
  try {
    res = await redisExec(id, args, activeDb.value);
  } catch (err) {
    keyError.value = await connections.surfaceDriverError(err, id);
    return false;
  }
  if (res.isError) {
    const msg = res.output.startsWith("(error) ")
      ? res.output.slice("(error) ".length)
      : res.output;
    keyError.value = `${args[0] ?? "write"} failed: ${msg}`;
    return false;
  }
  await loadKey(key);
  return true;
}

async function hashSet() {
  const key = selectedKey.value;
  const field = hashField.value.trim();
  if (!key || !field) return;
  // HSET on an existing field overwrites it — the Flutter hash editor's
  // add bar doubles as the field's edit path.
  if (await runWrite(["HSET", key, field, hashValue.value])) {
    hashField.value = "";
    hashValue.value = "";
  }
}

async function hashDel(field: string) {
  const key = selectedKey.value;
  if (!key) return;
  const ok = await confirmStore.confirm({
    title: "Destructive Operation Detected",
    message: `Permanently removes hash field "${field}".`,
    preview: `HDEL ${key} ${field}`,
    confirmLabel: "Remove",
  });
  if (ok) await runWrite(["HDEL", key, field]);
}

async function setAdd() {
  const key = selectedKey.value;
  const member = setMember.value.trim();
  if (!key || !member) return;
  if (await runWrite(["SADD", key, member])) setMember.value = "";
}

async function setDel(member: string) {
  const key = selectedKey.value;
  if (!key) return;
  const ok = await confirmStore.confirm({
    title: "Destructive Operation Detected",
    message: `Permanently removes set member "${member}".`,
    preview: `SREM ${key} ${member}`,
    confirmLabel: "Remove",
  });
  if (ok) await runWrite(["SREM", key, member]);
}

async function zsetAdd() {
  const key = selectedKey.value;
  const member = zsetMember.value.trim();
  const rawScore = zsetScore.value.trim();
  const score = Number(rawScore);
  // Flutter's ZADD bar: member non-empty AND a parseable score.
  if (!key || !member || rawScore === "" || !Number.isFinite(score)) return;
  if (await runWrite(["ZADD", key, String(score), member])) {
    zsetMember.value = "";
    zsetScore.value = "";
  }
}

async function zsetDel(member: string) {
  const key = selectedKey.value;
  if (!key) return;
  const ok = await confirmStore.confirm({
    title: "Destructive Operation Detected",
    message: `Permanently removes sorted-set member "${member}".`,
    preview: `ZREM ${key} ${member}`,
    confirmLabel: "Remove",
  });
  if (ok) await runWrite(["ZREM", key, member]);
}

/* #2624 — a connection switch resets the pane through the shared clear
   path; the tree (not this pane) owns the key list now. */
watch(selectedConnectionId, () => {
  nav.clearObject();
  view.value = null;
  stringEdit.value = "";
  metas.value = [];
});

/* The selected key's db re-targets the pane: the value reloads off the
   new selection, CLI keys re-scan for the new db. */
watch(activeDb, () => {
  view.value = null;
  stringEdit.value = "";
  metas.value = [];
  if (showCli.value) void scanCliKeys();
});

watch(showCli, (open) => {
  if (open) void scanCliKeys();
});
</script>

<template>
  <div class="redis-browser" data-testid="redis-browser">
    <!-- Breadcrumb bar (#2089, Flutter _BreadcrumbBar parity) — the nav
         path plus the CLI console toggle; the connection's name already
         rides the ConnectionHome header above. -->
    <nav class="crumbs" data-testid="redis-crumbs" aria-label="Redis navigation">
      <QueryaIcon name="redis" :size="16" class="crumb-ico" aria-hidden="true" />
      <span class="crumb-list">
        <template v-for="(crumb, i) in crumbs" :key="`${i}:${crumb.label}`">
          <span v-if="i > 0" class="crumb-sep" aria-hidden="true">›</span>
          <button
            v-if="crumb.clickable"
            type="button"
            class="crumb crumb-link"
            data-testid="redis-crumb-root"
            @click="onRootCrumb"
          >
            {{ crumb.label }}
          </button>
          <span v-else class="crumb">{{ crumb.label }}</span>
        </template>
      </span>
      <span class="crumb-spacer" />
      <button
        type="button"
        class="crumb-toggle"
        :class="{ active: showCli }"
        :aria-pressed="showCli"
        aria-label="Redis CLI Console"
        title="Redis CLI Console"
        data-testid="redis-cli-toggle"
        @click="showCli = !showCli"
      >
        <QueryaIcon name="terminal" :size="16" />
      </button>
    </nav>

    <!-- The CLI body swap (Flutter QueryaSwitchingBody index 2). The
         key mirrors Flutter's ValueKey('cli_<id>_<db>'): a connection
         or db switch remounts the console, so its history slot and
         tracked db follow the target. -->
    <div v-if="showCli" class="cli-host" data-testid="redis-cli-host">
      <RedisCliConsole
        :key="`${selectedConnectionId}:${activeDb}`"
        :connection-id="selectedConnectionId ?? ''"
        :db="activeDb"
        :endpoint="connLabel"
        :keys="cliKeys"
        @close="showCli = false"
      />
    </div>

    <div v-show="!showCli" class="browser-grid">
    <!-- #2624 — the key LIST moved to the sidebar tree; this strip is
         the tree's toolbar (MATCH pattern, Scan, Flat/Tree) plus the
         delimiter the tree engine groups by. The value pane below is
         the content area, not a list. -->
    <div class="keys-toolbar" data-testid="redis-keys-toolbar">
      <input
        v-model="pattern"
        class="pattern"
        data-testid="redis-pattern"
        placeholder="MATCH pattern"
        aria-label="MATCH pattern"
        @keydown.enter="rescan"
      />
      <button
        type="button"
        class="btn"
        data-testid="redis-scan"
        :disabled="treeLoading"
        @click="rescan"
      >
        {{ treeLoading ? "…" : "Scan" }}
      </button>
      <span class="view-mode" role="group" aria-label="Key view mode">
        <button
          type="button"
          class="btn mode"
          :class="{ active: viewMode === 'flat' }"
          :aria-pressed="viewMode === 'flat'"
          data-testid="redis-mode-flat"
          @click="viewMode = 'flat'"
        >
          <QueryaIcon name="viewList" :size="12" />
          Flat
        </button>
        <button
          type="button"
          class="btn mode"
          :class="{ active: viewMode === 'tree' }"
          :aria-pressed="viewMode === 'tree'"
          data-testid="redis-mode-tree"
          @click="viewMode = 'tree'"
        >
          <QueryaIcon name="accountTree" :size="12" />
          Tree
        </button>
      </span>
    </div>
    <div
      v-if="viewMode === 'tree'"
      class="tree-toolbar"
      data-testid="redis-tree-toolbar"
    >
      <label class="sep-label" for="redis-sep">Sep:</label>
      <input
        id="redis-sep"
        v-model="delimiter"
        class="sep-input"
        data-testid="redis-delimiter"
        aria-label="Key delimiter"
      />
    </div>

    <section class="value-pane">
      <template v-if="selectedKey">
        <header class="value-hdr">
          <div class="titles">
            <div class="title-row">
              <span
                v-if="view"
                class="type-pill"
                data-testid="redis-key-type"
                >{{ view.keyType === "unsupported" ? view.raw : view.keyType }}</span
              >
              <h2 data-testid="redis-selected-key">{{ selectedKey }}</h2>
            </div>
            <!-- #2088 TTL row — the label plus its inline edit (Flutter's
                 "Set TTL" dialog: seconds in, 0 removes the expiry). -->
            <div v-if="view" class="ttl-row" data-testid="redis-ttl-row">
              <template v-if="ttlEditing">
                <input
                  v-model="ttlSeconds"
                  class="ttl-input"
                  data-testid="redis-ttl-input"
                  type="number"
                  min="0"
                  step="1"
                  placeholder="Seconds (0 = no expiry)"
                  aria-label="TTL in seconds"
                  @keydown.enter="applyTtl"
                  @keydown.esc="ttlEditing = false"
                />
                <button
                  type="button"
                  class="btn primary"
                  data-testid="redis-ttl-apply"
                  @click="applyTtl"
                >
                  Apply
                </button>
                <button
                  type="button"
                  class="btn"
                  data-testid="redis-ttl-cancel"
                  @click="ttlEditing = false"
                >
                  Cancel
                </button>
              </template>
              <template v-else>
                <span class="ttl">TTL · {{ ttlLabel(view.ttl) }}</span>
                <button
                  type="button"
                  class="ttl-edit"
                  data-testid="redis-ttl-edit"
                  aria-label="Edit TTL"
                  title="Edit TTL"
                  @click="startTtlEdit"
                >
                  Edit
                </button>
              </template>
            </div>
          </div>
          <div class="hdr-actions">
            <button
              v-if="view"
              type="button"
              class="btn danger"
              data-testid="redis-delete-key"
              @click="deleteSelectedKey"
            >
              Delete
            </button>
            <button
              v-if="view?.keyType === 'string'"
              type="button"
              class="btn primary"
              data-testid="redis-save"
              :disabled="!canSave"
              @click="saveValue"
            >
              {{ saving ? "Saving…" : "Save" }}
            </button>
          </div>
        </header>

        <!-- Dismissable like the Flutter banner (redis_keys_view.dart:
             600-603 — close ✕ InkWell clears the error). -->
        <div
          v-if="keyError"
          class="err banner"
          data-testid="redis-key-error"
        >
          <QueryaIcon name="error" :size="16" />
          <span class="err-msg">{{ keyError }}</span>
          <button
            type="button"
            class="err-close"
            aria-label="Dismiss"
            data-testid="redis-key-error-dismiss"
            @click="keyError = null"
          >
            ×
          </button>
        </div>
        <p v-else-if="loadingKey" class="empty">Loading…</p>

        <textarea
          v-else-if="view?.keyType === 'string'"
          v-model="stringEdit"
          class="value"
          data-testid="redis-value"
          spellcheck="false"
          @input="valueDirty = true"
        />

        <!-- #2088 hash editor — the HSET add bar (Flutter RedisHashEditor
             parity; HSET on an existing field overwrites = the edit path)
             plus the per-field ✕ (HDEL behind the shared confirm). -->
        <div
          v-else-if="view?.keyType === 'hash'"
          class="type-editor"
          data-testid="redis-hash"
        >
          <div class="add-bar">
            <input
              v-model="hashField"
              class="add-input"
              data-testid="redis-hash-field"
              placeholder="Field"
              aria-label="Hash field"
              @keydown.enter="hashSet"
            />
            <input
              v-model="hashValue"
              class="add-input"
              data-testid="redis-hash-value"
              placeholder="Value"
              aria-label="Hash value"
              @keydown.enter="hashSet"
            />
            <button
              type="button"
              class="btn primary"
              data-testid="redis-hash-set"
              :disabled="!hashField.trim()"
              @click="hashSet"
            >
              HSET
            </button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Field</th>
                  <th>Value</th>
                  <th class="cell-del" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                <tr v-for="f in view.fields" :key="f.field">
                  <td>{{ f.field }}</td>
                  <td>{{ f.value }}</td>
                  <td class="cell-del">
                    <button
                      type="button"
                      class="row-del"
                      data-testid="hash-del"
                      :aria-label="`Delete field ${f.field}`"
                      title="Delete field"
                      @click="hashDel(f.field)"
                    >
                      ×
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
            <p v-if="!view.fields.length" class="empty">Empty hash</p>
            <p v-else-if="view.truncated" class="empty">
              Truncated — the hash has more fields
            </p>
          </div>
        </div>

        <ul
          v-else-if="view?.keyType === 'list'"
          class="members"
          data-testid="redis-list"
        >
          <li v-for="(item, i) in view.values" :key="i">
            <span class="idx">{{ i }}</span>
            {{ item }}
          </li>
          <li v-if="!view.values.length" class="empty">Empty list</li>
        </ul>
        <p v-if="view && view.keyType === 'list' && view.truncated" class="empty">
          Truncated — showing the first 200 entries
        </p>

        <!-- #2088 set editor — the SADD add bar plus the per-member ✕
             (SREM behind the shared confirm; Flutter RedisSetEditor). -->
        <div
          v-else-if="view?.keyType === 'set'"
          class="type-editor"
          data-testid="redis-set"
        >
          <div class="add-bar">
            <input
              v-model="setMember"
              class="add-input"
              data-testid="redis-set-member"
              placeholder="New member"
              aria-label="New member"
              @keydown.enter="setAdd"
            />
            <button
              type="button"
              class="btn primary"
              data-testid="redis-set-add"
              :disabled="!setMember.trim()"
              @click="setAdd"
            >
              SADD
            </button>
          </div>
          <ul class="members">
            <li v-for="m in view.members" :key="m" class="member-row">
              <span class="member-name">{{ m }}</span>
              <button
                type="button"
                class="row-del"
                data-testid="set-del"
                :aria-label="`Delete member ${m}`"
                title="Delete member"
                @click="setDel(m)"
              >
                ×
              </button>
            </li>
            <li v-if="!view.members.length" class="empty">Empty set</li>
          </ul>
          <p v-if="view.truncated" class="empty">
            Truncated — the set has more members
          </p>
        </div>

        <!-- #2088 zset editor — the ZADD add bar (member + score, Flutter
             RedisZsetEditor parity) plus the per-member ✕ (ZREM behind the
             shared confirm). -->
        <div
          v-else-if="view?.keyType === 'zset'"
          class="type-editor"
          data-testid="redis-zset"
        >
          <div class="add-bar">
            <input
              v-model="zsetMember"
              class="add-input"
              data-testid="redis-zset-member"
              placeholder="Member"
              aria-label="Zset member"
              @keydown.enter="zsetAdd"
            />
            <input
              v-model="zsetScore"
              class="add-input score"
              data-testid="redis-zset-score"
              placeholder="Score"
              aria-label="Zset score"
              @keydown.enter="zsetAdd"
            />
            <button
              type="button"
              class="btn primary"
              data-testid="redis-zset-add"
              :disabled="!zsetMember.trim() || zsetScore.trim() === ''"
              @click="zsetAdd"
            >
              ZADD
            </button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Score</th>
                  <th>Member</th>
                  <th class="cell-del" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                <tr v-for="z in view.members" :key="z.member">
                  <td>{{ z.score }}</td>
                  <td>{{ z.member }}</td>
                  <td class="cell-del">
                    <button
                      type="button"
                      class="row-del"
                      data-testid="zset-del"
                      :aria-label="`Delete member ${z.member}`"
                      title="Delete member"
                      @click="zsetDel(z.member)"
                    >
                      ×
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
            <p v-if="!view.members.length" class="empty">Empty zset</p>
            <p v-else-if="view.truncated" class="empty">
              Truncated — showing the first 200 entries
            </p>
          </div>
        </div>

        <p
          v-else-if="view && view.keyType === 'none'"
          class="empty center"
          data-testid="redis-none"
        >
          Key expired or was deleted
        </p>

        <p
          v-else-if="view && view.keyType === 'unsupported'"
          class="empty center"
          data-testid="redis-unsupported"
        >
          Unsupported type “{{ view.raw }}” — string / hash / list / set /
          zset only in this stub.
        </p>
      </template>
      <p v-else class="empty center">Select a key to view its value</p>
    </section>
    </div>
  </div>
</template>

<style scoped>
.redis-browser {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--q-editor-bg);
  color: var(--q-foreground);
}

/* The keys/value two-pane grid — #2089 moved it under the crumb bar;
 * the CLI console replaces it while open. */
/* #2624 — one content column: the keys toolbar on top, the value pane
   below. The key LIST itself lives in the sidebar tree. */
.browser-grid {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0;
}

.cli-host {
  flex: 1;
  min-height: 0;
}

/* Breadcrumb bar — Flutter _BreadcrumbBar: icon + crumbs, the CLI
 * toggle at the right (active = primary@0.15 fill). */
.crumbs {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 10px;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--q-foreground) 5%, transparent);
  border-bottom: 1px solid var(--q-border-hairline);
}

.crumb-ico {
  color: var(--q-primary);
}

.crumb-list {
  display: flex;
  align-items: center;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
  /* The global thin scrollbar (#2632) styles ::-webkit-scrollbar
     too — without this the row grows a 10px webkit gutter. */
}

.crumb-list::-webkit-scrollbar {
  width: 0;
  height: 0;
}

.crumb-sep {
  padding: 0 5px;
  color: var(--q-muted-foreground);
  flex-shrink: 0;
}

.crumb {
  max-width: 320px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.crumb-link {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-primary);
  cursor: pointer;
  padding: 4px 6px;
  border-radius: var(--q-radius-sm);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
}

.crumb-link:hover {
  background: color-mix(in srgb, var(--q-primary) 10%, transparent);
}

.crumb-spacer {
  flex: 1;
}

.crumb-toggle {
  appearance: none;
  border: 0;
  padding: 6px;
  border-radius: var(--q-radius-control);
  background: transparent;
  color: var(--q-muted-foreground);
  cursor: pointer;
  display: inline-flex;
  flex-shrink: 0;
}

.crumb-toggle:hover {
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
}

.crumb-toggle.active {
  background: color-mix(in srgb, var(--q-primary) 15%, transparent);
  color: var(--q-primary);
}

.keys-toolbar {
  display: flex;
  gap: 6px;
  padding: 8px;
  flex-shrink: 0;
  flex-wrap: wrap;
  align-items: center;
}

/* The Flat/Tree segmented control (#2089) — two quiet buttons; the
 * active one carries the primary fill (Flutter SegmentedButton's
 * selected segment). */
.view-mode {
  display: inline-flex;
  gap: 2px;
  margin-left: auto;
}

.btn.mode {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  opacity: 0.65;
}

.btn.mode:hover {
  opacity: 0.9;
}

.btn.mode.active {
  opacity: 1;
  font-weight: 600;
  background: color-mix(in srgb, var(--q-primary) 18%, transparent);
}

/* Tree-only controls row: the delimiter field + expand/collapse-all. */
.tree-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px 8px;
  flex-shrink: 0;
}

.sep-label {
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.sep-input {
  width: 36px;
  font: inherit;
  font-size: 12px;
  font-family: var(--q-font-mono);
  text-align: center;
  padding: 3px 4px;
  border-radius: var(--q-radius-sm);
  border: 1px solid var(--q-border-hairline);
  background: var(--q-editor-bg);
  color: var(--q-foreground);
}

/* Tree row chrome — the chevron rotates on expand (Flutter
 * AnimatedRotation parity); rows stay uniform-height so the G11
 * windowing math holds. */
.chev {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--q-muted-foreground);
  transition: transform 0.12s ease;
}

.chev.open {
  transform: rotate(90deg);
}

.folder-ico {
  flex-shrink: 0;
  color: var(--q-primary);
}

.pattern {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 12px;
  padding: 4px 8px;
  border-radius: var(--q-radius-sm);
  border: 1px solid var(--q-border-hairline);
  background: var(--q-editor-bg);
  color: var(--q-foreground);
}

.btn {
  font: inherit;
  font-size: 12px;
  /* Kit secondary glass recipe (#2726): borderless chips join the
     material language of .q-btn--secondary instead of a bare 8% fill. */
  border: 1px solid var(--q-border-hairline);
  border-radius: var(--q-radius-sm);
  padding: 4px 10px;
  cursor: pointer;
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  color: var(--q-foreground);
}

.btn:disabled {
  opacity: 0.45;
  cursor: default;
}

/* Audit C41 (docs/ui-audit-2026-12-08.md): #0c0c0c on --q-accent measured
 * ≈1.30:1 in dark and the #22d3ee fallback was dead (--q-accent always
 * resolves). Flutter filled buttons use the primary pair
 * --q-primary / --q-primary-foreground (tokens.css:124-125 / :154-155). */
.btn.primary {
  /* Kit primary on the .btn base: filled accent drops the glass edge. */
  border-color: transparent;
  box-shadow: none;
  background: var(--q-primary);
  color: var(--q-primary-foreground);
  font-weight: 600;
}

.value-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
  padding: 10px 12px;
}

.value-hdr {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 8px;
  flex-shrink: 0;
}

.titles {
  flex: 1;
  min-width: 0;
}

.title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.type-pill {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 2px 7px;
  border-radius: var(--q-radius-sm);
  /* C60: dead #22d3ee fallback dropped (--q-accent always resolves). The
   * palette.type1-5 tint belongs to the deferred key-row chrome port. */
  background: color-mix(in srgb, var(--q-accent) 22%, transparent);
}

.value-hdr h2 {
  margin: 0;
  min-width: 0;
  font-size: 13px;
  font-family: var(--q-font-mono);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* #2088 TTL row — the label plus its inline edit. Flutter's "Set TTL"
 * dialog lives here as an inline form: seconds in, 0 removes the expiry,
 * and the host's post-write TTL patches the label without a reload. */
.ttl-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 4px 0 0;
  flex-wrap: wrap;
}

.ttl {
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.ttl-input {
  width: 160px;
  font: inherit;
  font-size: 11px;
  padding: 3px 6px;
  border-radius: var(--q-radius-sm);
  border: 1px solid var(--q-border-hairline);
  background: var(--q-editor-bg);
  color: var(--q-foreground);
}

.ttl-edit {
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  color: var(--q-muted-foreground);
  font: inherit;
  font-size: 11px;
  padding: 1px 5px;
  border-radius: var(--q-radius-sm);
}

.ttl-edit:hover {
  color: var(--q-foreground);
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
}

.hdr-actions {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  flex-shrink: 0;
}

.value {
  flex: 1;
  min-height: 120px;
  resize: none;
  font: inherit;
  font-size: 13px;
  font-family: var(--q-font-mono);
  padding: 10px;
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-hairline);
  background: var(--q-sidebar-bg);
  color: var(--q-foreground);
}

.table-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-family: var(--q-font-mono);
}

th,
td {
  text-align: left;
  padding: 6px 8px;
  border-bottom: 1px solid var(--q-border-hairline);
  vertical-align: top;
  word-break: break-word;
}

th {
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-weight: 600;
}

.members {
  list-style: none;
  margin: 0;
  padding: 0;
  overflow: auto;
  flex: 1;
  min-height: 0;
  font-size: 12px;
  font-family: var(--q-font-mono);
}

.members li {
  padding: 5px 4px;
  border-bottom: 1px solid var(--q-border-guide);
}

.idx {
  display: inline-block;
  min-width: 28px;
  margin-right: 8px;
  color: var(--q-muted-foreground);
}

.empty {
  margin: 12px;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.empty.center {
  margin: auto;
}

/* Empty keys pane — Flutter redis_keys_view.dart:313-335: centered muted
 * text with a 16px gap to the 'Continue scanning' secondary button, all
 * wrapped in a 48px padding. */
.empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  padding: 48px;
  text-align: center;
}

.empty-text {
  margin: 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.err {
  margin: 0;
  font-size: 12px;
  /* C60: --q-danger always resolves — the #ef4444 fallback was dead. */
  color: var(--q-danger);
}

/* Flutter redis_keys_view.dart:585-608 — destructive@0.1 banner row:
 * icon + Expanded message + dismiss ✕. Tauri keeps its own 6px radius /
 * 8px 10px padding geometry (pane chrome, not flagged by the sweep). */
.err.banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  padding: 8px 10px;
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-danger) 12%, transparent);
}

/* Keys-pane banner inset — aligns with the 8px keys-toolbar padding.
 * Declared after .err.banner so the shorthand margin wins there. */
.err.pad {
  margin: 0 8px 6px;
}

.err-msg {
  flex: 1;
  min-width: 0;
}

/* Flutter's dismiss is Icons.close_rounded 16px destructive
 * (redis_keys_view.dart:600-603); the icon registry has no close
 * ligature, so the × glyph button follows the TabStrip.vue:77-87
 * precedent (real <button>, aria-label, inherits the banner danger). */
.err-close {
  appearance: none;
  flex: 0 0 auto;
  border: 0;
  padding: 0 2px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.6;
}

.err-close:hover {
  opacity: 1;
}

/* ─── #2088 write chrome ────────────────────────────────────────────────
   The destructive delete button, the hash/set/zset add bars and the row
   ✕ buttons. The ✕ recipe follows the .err-close precedent (real button,
   aria-label, inherits the pane's type); the danger tint is the banner's
   danger@12 mix. */
.btn.danger {
  /* Tinted-danger chip keeps its own vocabulary, drops the glass edge. */
  border-color: transparent;
  box-shadow: none;
  background: color-mix(in srgb, var(--q-danger) 14%, transparent);
  color: var(--q-danger);
  font-weight: 600;
}

.btn.danger:hover {
  background: color-mix(in srgb, var(--q-danger) 22%, transparent);
}

/* The type editors (hash/set/zset): add bar over a scrolling list —
   the bar stays pinned while the table/members scroll. */
.type-editor {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
}

.add-bar {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
  flex-shrink: 0;
  align-items: center;
}

.add-input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 12px;
  font-family: var(--q-font-mono);
  padding: 4px 8px;
  border-radius: var(--q-radius-sm);
  border: 1px solid var(--q-border-hairline);
  background: var(--q-editor-bg);
  color: var(--q-foreground);
}

/* The zset score is narrow (a number, not a name). */
.add-input.score {
  flex: 0 0 90px;
}

.row-del {
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  color: var(--q-muted-foreground);
  font: inherit;
  font-size: 13px;
  line-height: 1;
  padding: 2px 6px;
  border-radius: var(--q-radius-sm);
  flex-shrink: 0;
}

.row-del:hover {
  color: var(--q-danger);
  background: color-mix(in srgb, var(--q-danger) 12%, transparent);
}

.cell-del {
  width: 32px;
}

.member-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.member-name {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}
</style>
