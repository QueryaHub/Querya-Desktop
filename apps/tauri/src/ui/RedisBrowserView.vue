<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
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
import {
  buildKeyTree,
  collectFolderPrefixes,
  flattenKeyTreeRows,
  type KeyTreeFolder,
  type KeyTreeRow,
} from "./redisKeyTree";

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
  const conn = connections.byId.get(id);
  // The sqlite variant carries a path, no database (#2270). The `in`
  // check doubles as the narrowing — the extension variant's open driver
  // id defeats the literal comparison (#2448).
  const fallback =
    conn && !("path" in conn) ? Number(conn.database) || 0 : 0;
  return redisDb.selectedDb(id, fallback);
});

const pattern = ref("*");
const metas = ref<RedisKeyMeta[]>([]);
const cursor = ref(0);
const loading = ref(false);
const scanError = ref<string | null>(null);
const keyError = ref<string | null>(null);
const selectedKey = ref<string | null>(null);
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

/* #2089: the tree view mode + the CLI console — Flutter parity for the
   view-mode segmented control, the delimiter field and expand-all
   (redis_keys_view.dart) and the RedisCliWorkspace body swap
   (redis_explorer_view.dart). */
const viewMode = ref<"flat" | "tree">("flat");
const delimiter = ref(":");
const expandedFolders = ref<Set<string>>(new Set());
const showCli = ref(false);

/** One rendered key-list row: a flat-mode scan meta, or a flattened
 * tree folder/leaf — the windowing below is shared by both modes. */
type BrowserRow =
  | { kind: "meta"; id: string; meta: RedisKeyMeta }
  | KeyTreeRow;

const keyTree = computed(() => buildKeyTree(metas.value, delimiter.value));

const keyRows = computed<BrowserRow[]>(() => {
  if (viewMode.value === "flat") {
    return metas.value.map((meta) => ({
      kind: "meta" as const,
      id: meta.key,
      meta,
    }));
  }
  return flattenKeyTreeRows(keyTree.value, expandedFolders.value);
});

const setViewMode = (mode: "flat" | "tree") => {
  if (viewMode.value === mode) return;
  viewMode.value = mode;
  // Flutter parity (SegmentedButton's onSelectionChanged): entering
  // tree mode with nothing expanded opens every folder once.
  if (mode === "tree" && expandedFolders.value.size === 0) {
    expandedFolders.value = collectFolderPrefixes(keyTree.value.rootFolders);
  }
};

const toggleExpandAll = () => {
  expandedFolders.value =
    expandedFolders.value.size === 0
      ? collectFolderPrefixes(keyTree.value.rootFolders)
      : new Set<string>();
};

const toggleFolder = (id: string) => {
  const next = new Set(expandedFolders.value);
  if (!next.delete(id)) next.add(id);
  expandedFolders.value = next;
};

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
  selectedKey.value = null;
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
let loadGen = 0;

/** How far the collation-equal run is walked looking for a raw match
 * (#2291 round 24) — the walk stays O(1) against the list, not O(N). */
const RUN_SCAN_CAP = 64;

/** Binary-search upsert keeping `list` sorted by key — SCAN can repeat
 * keys across pages, so an existing key updates in place. The old path
 * rebuilt a Map of everything and re-sorted the whole accumulated list
 * with localeCompare (the slowest comparator) per page: O(N log N) per
 * 80 keys. Insertion costs O(80 · log N) comparisons + memmoves. */
function upsertSortedMeta(list: RedisKeyMeta[], m: RedisKeyMeta) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.key.localeCompare(m.key) < 0) lo = mid + 1;
    else hi = mid;
  }
  // #2291 review: the raw-equal entry, when present, sits inside the
  // contiguous run of collation-equal keys at lo (the binary search's
  // invariant: everything before lo compares strictly less). Scan the
  // run for the raw match — only a truly absent key inserts, so
  // collation-equal-but-distinct keys both survive and a repeated key
  // never duplicates the v-for key. The run walk is CAPPED (#2291 round
  // 24): a case-variant-heavy keyspace could make the collation run
  // O(N) and the upsert O(N²) — past the cap the insert path wins, and
  // the pathological duplicate is cosmetic (a v-for key warning) beside
  // the unbounded scan.
  const runEnd = Math.min(list.length, lo + RUN_SCAN_CAP);
  for (let j = lo; j < runEnd; j++) {
    if (list[j]!.key.localeCompare(m.key) !== 0) break;
    if (list[j]!.key === m.key) {
      list[j] = m;
      return;
    }
  }
  list.splice(lo, 0, m);
}

async function loadKeys(reset: boolean) {
  const id = selectedConnectionId.value;
  if (!id) return;
  const conn = connections.byId.get(id);
  if (!conn || conn.driver !== "redis") return;

  const gen = ++loadGen;
  loading.value = true;
  scanError.value = null;
  try {
    if (reset) {
      cursor.value = 0;
      metas.value = [];
    }
    // #2291 S11: one IPC per page — scan + typed metas together.
    // #2270: the db the sidebar picked (the profile's when unpicked).
    const page = await redisScanPage(id, {
      db: activeDb.value,
      cursor: cursor.value,
      pattern: pattern.value.trim() || "*",
      count: 80,
    });
    // A newer load owns the pane now — the stale page is dropped whole.
    if (gen !== loadGen) return;
    const list = metas.value;
    // #2291 review: keep the anchor row (first visible) under the same
    // pixel offset — a sorted upsert landing ABOVE the viewport pushes
    // the content down under a fixed scrollTop, shifting the visible
    // rows. scrollTop += the distance the anchor moved; the scroll event
    // re-syncs listTop. The anchor is a row id (#2089: tree rows key on
    // the folder prefix / leaf key, flat rows on the key).
    const anchorIdx = windowStart.value;
    const anchorId = keysListEl.value
      ? keyRows.value[anchorIdx]?.id
      : undefined;
    // Page-level raw dedup — the old Map collapsed a key repeated inside
    // ONE page to its last occurrence; the per-key upsert would keep
    // both otherwise.
    const pageByKey = new Map<string, RedisKeyMeta>();
    for (const m of page.metas) pageByKey.set(m.key, m);
    for (const m of pageByKey.values()) upsertSortedMeta(list, m);
    cursor.value = page.nextCursor;
    // #2089, Flutter _load parity: a tree scan that starts fully
    // collapsed opens every folder once; later pages leave the user's
    // expand/collapse alone (the set is non-empty by then).
    if (viewMode.value === "tree" && expandedFolders.value.size === 0) {
      expandedFolders.value = collectFolderPrefixes(keyTree.value.rootFolders);
    }
    if (keysListEl.value && anchorId !== undefined && listHeight.value > 0) {
      // #2291 review: compensate AFTER the list re-rendered — against
      // the stale layout the scroll distance would be wrong.
      await nextTick();
      if (gen !== loadGen) return;
      const newIdx = keyRows.value.findIndex((r) => r.id === anchorId);
      if (newIdx >= 0 && newIdx !== anchorIdx) {
        keysListEl.value.scrollTop += (newIdx - anchorIdx) * keyRowH.value;
      }
    }
  } catch (err) {
    const msg = await connections.surfaceDriverError(err, id);
    if (gen !== loadGen) return;
    scanError.value = msg;
  } finally {
    if (gen === loadGen) loading.value = false;
  }
}

/* #2291 G11: window the key list — a 10k-key scan used to render 10k
   <li> rows. Fixed measured row height (the .key-row metrics); spacers
   carry the scroll extent, overscan hides fast-scroll gaps. */
const KEY_OVERSCAN = 8;
const keysListEl = ref<HTMLUListElement | null>(null);
const listTop = ref(0);
const listHeight = ref(0);
const keyRowH = ref(28);
let keysRo: ResizeObserver | null = null;

const windowStart = computed(() =>
  Math.max(0, Math.floor(listTop.value / keyRowH.value) - KEY_OVERSCAN),
);
const windowEnd = computed(() =>
  Math.min(
    keyRows.value.length,
    Math.ceil((listTop.value + listHeight.value) / keyRowH.value) +
      KEY_OVERSCAN,
  ),
);
const visibleRows = computed(() =>
  keyRows.value.slice(windowStart.value, windowEnd.value),
);
const padTopPx = computed(() => windowStart.value * keyRowH.value);
const padBottomPx = computed(() =>
  Math.max(0, (keyRows.value.length - windowEnd.value) * keyRowH.value),
);

function onKeysScroll() {
  const el = keysListEl.value;
  if (!el) return;
  listTop.value = el.scrollTop;
  if (listHeight.value === 0) listHeight.value = el.clientHeight;
}

/** The row height comes from the rendered row (padding + font metrics),
   not a guess — measured once, rows are uniform. */
function measureKeyRow() {
  const row = keysListEl.value?.querySelector(".key-row");
  const li = row?.parentElement;
  if (li && li.offsetHeight > 0) keyRowH.value = li.offsetHeight;
}

watch(keysListEl, (el) => {
  keysRo?.disconnect();
  keysRo = null;
  if (el) {
    listTop.value = el.scrollTop;
    listHeight.value = el.clientHeight;
    keysRo = new ResizeObserver(() => {
      listHeight.value = el.clientHeight;
    });
    keysRo.observe(el);
  }
});

watch(
  () => metas.value.length,
  (n, oldN) => {
    if (n > 0 && (oldN === 0 || oldN === undefined)) {
      void nextTick(measureKeyRow);
    }
  },
);

onBeforeUnmount(() => keysRo?.disconnect());

/* C45: key reads race when the selection moves — a run token keeps the
   newest response for the newest key. */
let keyGen = 0;

async function selectKey(key: string) {
  const id = selectedConnectionId.value;
  if (!id) return;
  selectedKey.value = key;
  valueDirty.value = false;
  ttlEditing.value = false; // #2088: the inline TTL form follows the selection
  keyError.value = null;
  loadingKey.value = true;
  view.value = null;
  const gen = ++keyGen;
  try {
    const knownType = metas.value.find((m) => m.key === key)?.keyType ?? null;
    const payload = await redisReadKey(id, key, knownType, activeDb.value);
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
  const removed = new Set(keys);
  metas.value = metas.value.filter((m) => !removed.has(m.key));
  // Flutter _deleteKey: the list loses the key at once; a deleted
  // selection drops back to the "select a key" pane.
  if (selectedKey.value !== null && removed.has(selectedKey.value)) {
    selectedKey.value = null;
    view.value = null;
    stringEdit.value = "";
    valueDirty.value = false;
  }
  return null;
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

/** A key-list row's ✕ (flat meta or tree leaf — both carry the key meta). */
async function deleteRowKey(row: BrowserRow) {
  const meta =
    row.kind === "folder" ? null : row.kind === "leaf" ? row.leaf.meta : row.meta;
  if (!meta) return;
  const copy = keyDeleteCopy(meta.key, meta.keyType);
  const err = await deleteKeys([meta.key], copy.message, copy.preview);
  if (err) scanError.value = err;
}

/** The folder's multi-delete: every scanned key under the folder's prefix
 * goes in one DEL (Flutter _deleteFolder parity — the preview caps at five
 * names like its command preview). This is the tree segment's cheap
 * multi-select: the row ✕ on a folder deletes its subtree. */
async function deleteFolderKeys(folder: KeyTreeFolder) {
  const keys = metas.value
    .filter((m) => m.key.startsWith(folder.fullPrefix))
    .map((m) => m.key);
  if (keys.length === 0) return;
  const count = keys.length;
  const preview =
    count > 5
      ? `DEL ${keys.slice(0, 5).join(" ")} ... (${count} total)`
      : `DEL ${keys.join(" ")}`;
  const err = await deleteKeys(
    keys,
    `Permanently deletes Redis key "${folder.fullPrefix}* (${count} ${
      count === 1 ? "key" : "keys"
    }). This cannot be undone.`,
    preview,
  );
  if (err) scanError.value = err;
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
  await selectKey(key);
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

watch(selectedConnectionId, () => {
  selectedKey.value = null;
  view.value = null;
  stringEdit.value = "";
  void loadKeys(true);
});

/* The sidebar's db pick re-targets the pane (#2270) — the same reset a
 * connection switch pays: selection cleared, list rescanned from the
 * fresh cursor. loadGen/keyGen drop the stale pages if this races a
 * load, so a fast db switch cannot paint the old db's keys. */
watch(activeDb, () => {
  selectedKey.value = null;
  view.value = null;
  stringEdit.value = "";
  void loadKeys(true);
});

onMounted(() => {
  void loadKeys(true);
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
    <aside class="keys-pane">
      <div class="keys-toolbar">
        <input
          v-model="pattern"
          class="pattern"
          data-testid="redis-pattern"
          placeholder="MATCH pattern"
          @keydown.enter="loadKeys(true)"
        />
        <button
          type="button"
          class="btn"
          data-testid="redis-scan"
          :disabled="loading"
          @click="loadKeys(true)"
        >
          {{ loading ? "…" : "Scan" }}
        </button>
        <!-- View-mode segmented control (#2089, Flutter's Flat/Tree
             SegmentedButton). -->
        <span class="view-mode" role="group" aria-label="Key view mode">
          <button
            type="button"
            class="btn mode"
            :class="{ active: viewMode === 'flat' }"
            :aria-pressed="viewMode === 'flat'"
            data-testid="redis-mode-flat"
            @click="setViewMode('flat')"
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
            @click="setViewMode('tree')"
          >
            <QueryaIcon name="accountTree" :size="12" />
            Tree
          </button>
        </span>
      </div>
      <!-- Tree-only controls (#2089): the delimiter field and the
           expand/collapse-all toggle (Flutter's Sep: field + unfold
           icon button). -->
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
        <button
          type="button"
          class="btn mode"
          :aria-label="
            expandedFolders.size === 0 ? 'Expand all folders' : 'Collapse all folders'
          "
          :title="
            expandedFolders.size === 0 ? 'Expand all folders' : 'Collapse all folders'
          "
          data-testid="redis-expand-toggle"
          @click="toggleExpandAll"
        >
          <QueryaIcon
            :name="expandedFolders.size === 0 ? 'unfoldMore' : 'unfoldLess'"
            :size="14"
          />
        </button>
      </div>
      <!-- Flutter redis_keys_view.dart:585-608 — destructive banner:
           error_outline icon 16px + message + close ✕ (InkWell clears
           _error). Icon size follows the banner's 16, not treeError 14
           (tree_load_error's row icon — that chrome is the deferred
           sidebar-tree port). -->
      <div
        v-if="scanError"
        class="err banner pad"
        data-testid="redis-scan-error"
      >
        <QueryaIcon name="error" :size="16" />
        <span class="err-msg">{{ scanError }}</span>
        <button
          type="button"
          class="err-close"
          aria-label="Dismiss"
          data-testid="redis-scan-error-dismiss"
          @click="scanError = null"
        >
          ×
        </button>
      </div>

      <!-- Flutter redis_keys_view.dart:303-310 — while loading with no
           keys yet, the content area is a centered QueryaSpinner lg
           (32px, stroke 3 — querya_spinner.dart:13) + 'Scanning keys...'. -->
      <div
        v-if="loading && !metas.length"
        class="scan-loading"
        data-testid="redis-loading"
      >
        <span class="spinner" aria-hidden="true" />
        <span>Scanning keys…</span>
      </div>

      <!-- Gated like Flutter's contentWidget either/or
           (redis_keys_view.dart:312-354): the list replaces the
           loading/empty pane, and an empty list must not steal the
           centered states' flex space. -->
      <ul
        v-if="metas.length"
        ref="keysListEl"
        class="keys"
        data-testid="redis-key-list"
        @scroll.passive="onKeysScroll"
      >
        <li
          v-if="padTopPx > 0"
          :style="{ height: `${padTopPx}px` }"
          aria-hidden="true"
        />
        <li v-for="row in visibleRows" :key="row.id">
          <!-- Tree folder row (#2089) — chevron + folder icon + name +
               the subtree count badge (Flutter _FolderTile parity). -->
          <button
            v-if="row.kind === 'folder'"
            type="button"
            class="key-row tree-folder"
            :style="{ paddingLeft: `${10 + row.depth * 16}px` }"
            :aria-expanded="row.expanded"
            data-testid="tree-folder-row"
            @click="toggleFolder(row.folder.fullPrefix)"
          >
            <span
              class="chev"
              :class="{ open: row.expanded }"
              aria-hidden="true"
            >
              <QueryaIcon name="chevronRight" :size="13" />
            </span>
            <QueryaIcon
              :name="row.expanded ? 'folderOpen' : 'folder'"
              :size="15"
              class="folder-ico"
            />
            <span class="k-name folder-name">{{ row.folder.name }}</span>
            <span class="k-count" data-testid="folder-count">
              {{ row.folder.totalKeyCount }}
              {{ row.folder.totalKeyCount === 1 ? "key" : "keys" }}
            </span>
          </button>
          <!-- Tree leaf (#2089) — the key's last segment indented by
               depth; the full key rides the title (Flutter _KeyTile's
               displayName + Tooltip parity). -->
          <button
            v-else-if="row.kind === 'leaf'"
            type="button"
            class="key-row tree-leaf"
            :style="{ paddingLeft: `${10 + row.depth * 16}px` }"
            :class="{ active: selectedKey === row.leaf.meta.key }"
            :aria-current="
              selectedKey === row.leaf.meta.key ? 'true' : undefined
            "
            :title="row.leaf.meta.key"
            @click="selectKey(row.leaf.meta.key)"
          >
            <span class="k-name">{{ row.leaf.name }}</span>
            <span class="k-type">{{ row.leaf.meta.keyType }}</span>
          </button>
          <!-- Real buttons, not clickable lis: the key list was
               keyboard-dead (#2144); Enter/Space now select, and the
               selected row announces itself via aria-current. -->
          <button
            v-else
            type="button"
            class="key-row"
            :class="{ active: selectedKey === row.meta.key }"
            :aria-current="selectedKey === row.meta.key ? 'true' : undefined"
            @click="selectKey(row.meta.key)"
          >
            <span class="k-name">{{ row.meta.key }}</span>
            <span class="k-type">{{ row.meta.keyType }}</span>
          </button>
          <!-- #2088 row ✕ — a folder deletes its whole subtree (the tree
               segment's multi-delete, Flutter _deleteFolder); a key row
               deletes its key. Hover/focus revealed so the windowed rows
               stay dense; the value pane's Delete button is the
               discoverable path for the selection. -->
          <button
            v-if="row.kind === 'folder'"
            type="button"
            class="row-del"
            data-testid="row-delete"
            :aria-label="`Delete folder ${row.folder.name} and its ${row.folder.totalKeyCount} ${row.folder.totalKeyCount === 1 ? 'key' : 'keys'}`"
            :title="`Delete folder (${row.folder.totalKeyCount} ${row.folder.totalKeyCount === 1 ? 'key' : 'keys'})`"
            @click="deleteFolderKeys(row.folder)"
          >
            ×
          </button>
          <button
            v-else
            type="button"
            class="row-del"
            data-testid="row-delete"
            :aria-label="`Delete key ${row.kind === 'leaf' ? row.leaf.meta.key : row.meta.key}`"
            title="Delete key"
            @click="deleteRowKey(row)"
          >
            ×
          </button>
        </li>
        <li
          v-if="padBottomPx > 0"
          :style="{ height: `${padBottomPx}px` }"
          aria-hidden="true"
        />
      </ul>
      <!-- Gated on metas.length so the empty state below owns the
           continue CTA when the list is empty (Flutter: the load-more
           button is the list's last item, redis_keys_view.dart:340-354;
           'Continue scanning' lives inside the empty column, :322-331). -->
      <button
        v-if="cursor !== 0 && metas.length"
        type="button"
        class="btn more"
        data-testid="redis-scan-more"
        :disabled="loading"
        @click="loadKeys(false)"
      >
        Scan more
      </button>
      <!-- Flutter redis_keys_view.dart:313-335 — centered muted text
           ('No keys found' / 'No keys found in scanned range') plus a
           'Continue scanning' secondary button while the cursor is open. -->
      <div
        v-if="!metas.length && !loading"
        class="empty-state"
        data-testid="redis-empty"
      >
        <p class="empty-text">
          {{
            cursor !== 0
              ? "No keys found in scanned range"
              : "No keys found"
          }}
        </p>
        <button
          v-if="cursor !== 0"
          type="button"
          class="btn"
          data-testid="redis-continue-scan"
          :disabled="loading"
          @click="loadKeys(false)"
        >
          Continue scanning
        </button>
      </div>
    </aside>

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
.browser-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(200px, 300px) 1fr;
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
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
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
  border-radius: 4px;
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
  border-radius: 6px;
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

.keys-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  background: var(--q-sidebar-bg);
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

.folder-name {
  font-weight: 600;
}

/* The subtree count badge (Flutter _FolderTile's 'N keys' pill). */
.k-count {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 10px;
  font-size: 11px;
  color: var(--q-muted-foreground);
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
}

.pattern {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 12px;
  padding: 4px 8px;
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

/* Audit C41 (docs/ui-audit-2026-12-08.md): #0c0c0c on --q-accent measured
 * ≈1.30:1 in dark and the #22d3ee fallback was dead (--q-accent always
 * resolves). Flutter filled buttons use the primary pair
 * --q-primary / --q-primary-foreground (tokens.css:124-125 / :154-155). */
.btn.primary {
  background: var(--q-primary);
  color: var(--q-primary-foreground);
  font-weight: 600;
}

.btn.more {
  margin: 0 8px 8px;
}

.keys {
  list-style: none;
  margin: 0;
  padding: 0 0 8px;
  overflow: auto;
  flex: 1;
  min-height: 0;
}

.keys li {
  /* The button owns the row styling (#2144). */
  display: flex;
}

.key-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  font-size: 12px;
  font-family: inherit;
  color: inherit;
  text-align: left;
  background: transparent;
  border: 0;
  /* Tree-row radius 4 — querya_connection_tree_row.dart:128/337
   * (InkWell borderRadius 4; selection chrome on the same radius). */
  border-radius: var(--q-tree-row-radius);
  cursor: pointer;
}

/* Audit C48 (docs/ui-audit-2026-12-08.md:347): the accent mixes sat a
 * couple of RGB steps from --q-sidebar-bg in both themes, and the
 * #22d3ee fallback was dead. Reuse the tree-row tokens: hover
 * primary@0.07 (querya_connection_tree_row.dart:129), selection fill
 * primary@0.12 + 1px border primary@0.35 (:335-346) as an inset shadow so
 * selection never shifts the row (SqlObjectTreeNodes.vue:427-430 pattern).
 * Flutter's _KeyTile itself hovers muted@0.15 with no selected state
 * (redis_keys_view.dart:865) — the sweep routes these rows through the
 * tree-row tokens instead for cross-tree consistency. */
.key-row:hover {
  background: var(--q-tree-row-hover);
}

.key-row.active {
  background: var(--q-tree-row-selected);
  box-shadow: inset 0 0 0 1px var(--q-tree-row-selected-border);
}

.k-name {
  flex: 1;
  min-width: 0;
  font-family: var(--q-font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.k-type {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  opacity: 0.65;
}

.value-pane {
  display: flex;
  flex-direction: column;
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
  border-radius: 4px;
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

.ttl-edit {
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  color: var(--q-muted-foreground);
  font: inherit;
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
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
  border-radius: 6px;
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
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
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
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
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 50%),
      transparent
    );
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

/* Loading pane — Flutter redis_keys_view.dart:303-310: centered
 * QueryaSpinner lg + 'Scanning keys...' label (12px muted, Gap 8;
 * querya_spinner.dart:13/71-81). Spinner paints the primary arc on a
 * faint track like the tree loading rows (SqlObjectTreeNodes.vue:596-604). */
.scan-loading {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.spinner {
  width: 32px;
  height: 32px;
  border: 3px solid color-mix(in srgb, var(--q-primary) 35%, transparent);
  border-top-color: var(--q-primary);
  border-radius: 999px;
  animation: redis-spin 0.7s linear infinite;
  flex: 0 0 auto;
}

@keyframes redis-spin {
  to {
    transform: rotate(360deg);
  }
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
  border-radius: 6px;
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
  border-radius: 4px;
  flex-shrink: 0;
}

.row-del:hover {
  color: var(--q-danger);
  background: color-mix(in srgb, var(--q-danger) 12%, transparent);
}

/* The key list's ✕ stays out of the way until the row is hovered or the
 * button focused (:focus-within keeps the keyboard path alive — the
 * windowed rows are dense and the value pane's Delete button is the
 * discoverable path). */
.keys li .row-del {
  opacity: 0;
}

.keys li:hover .row-del,
.keys li:focus-within .row-del {
  opacity: 1;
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
