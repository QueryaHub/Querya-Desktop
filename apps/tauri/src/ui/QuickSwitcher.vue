<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import { dbTableRowCounts, type RelationRowCount } from "../api/connection";
import { DEMO_CONNECTION, sqliteRelationId } from "../mock/demoCatalog";
import {
  connTargetText,
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useObjectTreeStore, type TreeUiNode } from "../stores/objectTree";
import { useShellNavStore } from "../stores/shellNav";

const props = withDefaults(
  defineProps<{
    open: boolean;
    /** Pre-filled query — the palette's `#`/`@` hand-off (#2099). */
    initialQuery?: string;
  }>(),
  { initialQuery: "" },
);

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef, undefined, () => emit("close"));
const emit = defineEmits<{ close: [] }>();

const connections = useConnectionsStore();
const tree = useObjectTreeStore();
const nav = useShellNavStore();

const query = ref("");
const selected = ref(0);
const input = ref<HTMLInputElement | null>(null);

type Hit = {
  /** #2100: a "connection" row hands off to the server's home; the
   * relation kinds open their object surface (the tree click's path). */
  kind: "connection" | "table" | "view" | "materialized_view";
  connectionId: string;
  name: string;
  /** The meta line — `kind · connection` for relations, the target text
   * for connection rows. */
  meta: string;
  /** Stable ids the tree's select path carries (#2229 / C116). */
  schema: string | null;
  objectId: string;
  /** #2109 review: qualifier shown + keyed on multi-root servers —
   * the node's PG database, or its schema for mysql (database null). */
  database: string | null;
  /** #2100: the row-count cell — null hides it (a server without an
   * estimate, a connection row, or a count still in flight). */
  rowCount: number | null;
};

/** #2100: the old 50-row relation cap grew into the whole-catalog
 * search — the DOM list stops at 500 hits and says so, so a 10k-object
 * server degrades to "keep typing" instead of rendering forever.
 * shortcut: plain DOM list capped at 500 rows; Flutter virtualizes at
 * 80 behind an isolate — upgrade to windowing if open latency regresses. */
const SWITCHER_CAP = 500;

/** Shared empty reference — a fresh `[]` per evaluation would retrigger
 * every watcher on each tree load (#2286 S4). */
const NO_HITS: Hit[] = [];

/** SQL drivers own the object tree the switcher searches; redis/mongo
 * have no tree pane and contribute nothing beyond their connection row. */
function isSqlDriver(c: LiveConnection): boolean {
  return c.driver === "sqlite" || c.driver === "postgres" || c.driver === "mysql";
}

/** Keys a bridge count row to its tree node — the node's own identity
 * segments, never the parsed id. JSON (not a joined delimiter): a quoted
 * identifier may legitimately contain the separator. */
function countKey(
  database: string | null | undefined,
  schema: string,
  name: string,
  kind: string,
): string {
  return JSON.stringify([database ?? "", schema, name, kind]);
}

/* #2705 — per-keystroke allocations out of the search hot path. The
   lowercased haystacks are cached on node/connection identity (WeakMap —
   a reshaped tree drops its entry); the `sig` guard re-verifies the
   MUTABLE inputs baked into the haystack (a connection renamed in place
   must not serve the old name's rows). The count index is rebuilt only
   when the counts array it was built from changes identity (i.e. once
   per loadCounts, not per keystroke). */
const hayCache = new WeakMap<object, { sig: string; hay: string }>();

function cachedHay(keyed: object, sig: string, build: () => string): string {
  const hit = hayCache.get(keyed);
  if (hit != null && hit.sig === sig) return hit.hay;
  const hay = build();
  hayCache.set(keyed, { sig, hay });
  return hay;
}
/* #2709 — the count lookup key is stamped on the node identity too:
   the per-hit JSON.stringify in the search hot path runs once per tree
   reshuffle, not once per keystroke. Same sig-guard as cachedHay — the
   key inputs are all node fields, so a mutated node re-stamps. */
const countKeyCache = new WeakMap<object, { sig: string; key: string }>();

function cachedCountKey(node: TreeUiNode): string {
  const sig = `${node.database ?? ""}|${node.schema ?? ""}|${node.name}|${node.kind}`;
  const hit = countKeyCache.get(node);
  if (hit != null && hit.sig === sig) return hit.key;
  const key = countKey(node.database ?? null, node.schema ?? "", node.name, node.kind);
  countKeyCache.set(node, { sig, key });
  return key;
}

const countIndexCache = new Map<
  string,
  { src: readonly RelationRowCount[] | undefined; index: Map<string, number | null> }
>();

function countIndexOf(connId: string): Map<string, number | null> {
  const src = counts.get(connId);
  const hit = countIndexCache.get(connId);
  if (hit != null && hit.src === src) return hit.index;
  const index = new Map<string, number | null>();
  for (const row of src ?? []) {
    index.set(
      countKey(row.database, row.schema, row.name, row.kind),
      row.row_count,
    );
  }
  countIndexCache.set(connId, { src, index });
  return index;
}

/** #2100: per-connection row counts, refreshed on every open — a failed
 * read just hides the count cell (the rows stay searchable). */
const counts = reactive(new Map<string, RelationRowCount[]>());

function loadCounts(connId: string) {
  dbTableRowCounts(connId)
    .then((rows) => counts.set(connId, rows))
    .catch(() => counts.set(connId, []));
}

const results = computed(() => {
  // #2286 S4: lazy hits — the dialog is usually closed, but the watchers
  // below re-ran on every tree load and walked the full relation list.
  if (!props.open) return { hits: NO_HITS, total: 0 };
  const q = query.value.trim();
  const lower = q.toLowerCase();
  // Flutter filterSchemaObjects semantics: every whitespace-separated
  // word must appear in the row's haystack (`users` → `public.users`).
  const parts = lower ? lower.split(/\s+/) : [];
  const matches = (hay: string) => parts.every((p) => hay.includes(p));
  const out: Hit[] = [];
  /* #2100: EVERY connection is searched, not just the selected one's
     tree. The objectTree store caches per connection and its selection /
     expansion watchers fill the cache — a server whose tree is not loaded
     yet contributes its connection row and its tables join the moment it
     loads, with no extra fetch fired from here. */
  for (const c of connections.items) {
    // The connection row itself — the hand-off the issue asks for: a
    // server name lands on its home. #2705: the haystack is cached on
    // the connection identity, and connTargetText runs once per MATCH
    // (it used to run twice inside the meta ternary).
    // The sig covers EVERY mutable input baked into the haystack (name +
    // the target text's host/port/database/path parts).
    const connHay = cachedHay(c, `${c.name}|${connTargetText(c)}`, () =>
      `${c.name} ${connTargetText(c)}`.toLowerCase(),
    );
    if (matches(connHay)) {
      const target = connTargetText(c);
      out.push({
        kind: "connection",
        connectionId: c.id,
        name: c.name,
        meta: c.mock ? `${target} · demo` : target,
        schema: null,
        objectId: c.id,
        database: null,
        rowCount: null,
      });
    }
    if (c.mock) {
      /* demoListChildren owns the demo ids — the switcher mirrors its
         format instead of inventing a second namespace (#2234 review). */
      for (const o of DEMO_CONNECTION.objects) {
        const hay = `${o.name} main.${o.name} ${o.kind} ${c.name}`.toLowerCase();
        if (!matches(hay)) continue;
        out.push({
          kind: o.kind,
          connectionId: c.id,
          name: o.name,
          meta: `${o.kind} · ${c.name}`,
          schema: "main",
          objectId: sqliteRelationId(o.kind, o.name),
          database: null,
          rowCount: o.rows.length,
        });
      }
      continue;
    }
    if (!isSqlDriver(c)) continue;
    const st = tree.peek(c.id);
    if (!st?.loaded) continue;
    /* #2109 review: relationsOf spans every branch — on a multi-root
       server (PG databases / MySQL schemas) same-named relations need
       the qualifier on the row AND in the key, per connection. */
    const multiRoot = tree.hasMultipleRootBranches(c.id);
    // #2705: the count index survives keystrokes (rebuilt only when the
    // counts array identity changes) and the relation haystack is cached
    // on the node identity — a 10k-relation search stops allocating two
    // template strings + a toLowerCase per node per keystroke.
    const countIndex = countIndexOf(c.id);
    for (const node of tree.relationsFor(c.id)) {
      const hay = cachedHay(
        node,
        `${node.name}|${node.kind}|${c.name}`,
        () => {
          const qualified = node.schema
            ? `${node.schema}.${node.name}`
            : node.name;
          return (
            `${node.name} ${qualified} ${node.kind} ${c.name} ` +
            `${node.database ?? ""} ${node.schema ?? ""}`
          ).toLowerCase();
        },
      );
      if (!matches(hay)) continue;
      out.push({
        kind: node.kind as Hit["kind"],
        connectionId: c.id,
        name: node.name,
        meta: `${node.kind} · ${c.name}`,
        schema: node.schema ?? null,
        objectId: node.id,
        database: multiRoot ? (node.database ?? node.schema ?? null) : null,
        rowCount: countIndex.get(cachedCountKey(node)) ?? null,
      });
    }
  }
  const total = out.length;
  return {
    hits: total > SWITCHER_CAP ? out.slice(0, SWITCHER_CAP) : out,
    total,
  };
});

const hits = computed(() => results.value.hits);
const totalHits = computed(() => results.value.total);

watch(
  () => props.open,
  async (v) => {
    if (!v) return;
    query.value = props.initialQuery;
    selected.value = 0;
    // #2100: the count batch rides the open — one bridge call per SQL
    // connection, async so the dialog paints first. A loaded tree only
    // needs its counts; a connected-but-unloaded one loads its tree
    // first (hits fill in reactively when it lands). A disconnected
    // server contributes its connection row and nothing else — opening
    // the switcher never connects the world behind the user's back.
    for (const c of connections.items) {
      if (c.mock || !isSqlDriver(c)) continue;
      const st = tree.peek(c.id);
      if (st?.loaded) {
        loadCounts(c.id);
      } else if (c.connected) {
        void tree.ensureLoaded(c.id).then(() => loadCounts(c.id));
      }
    }
    await nextTick();
    input.value?.focus();
  },
);

watch(hits, () => {
  selected.value = 0;
  // #2293 review: the reset lands on the top row — consume any stale
  // armed flag so the next HOVER does not scroll.
  scrollActive = false;
});

/** id of the highlighted option — the input's aria-activedescendant (#2141). */
const activeDescendant = computed(() => {
  const hit = hits.value[selected.value];
  return hit ? `switcher-opt-${selected.value}` : undefined;
});

// Keep the highlighted row visible inside the 320px list (#2141).
// #2293 H12: keyboard selection only — hover moves the highlight, the
// querySelector+scrollIntoView pair stays off the mouse path.
let scrollActive = false;
watch(selected, async () => {
  if (!scrollActive) return;
  scrollActive = false;
  await nextTick();
  overlayRef.value
    ?.querySelector(`[data-idx="${selected.value}"]`)
    ?.scrollIntoView({ block: "nearest" });
});

/** #2100 — Flutter CommandMatchHighlight parity: the FIRST
 * case-insensitive hit of the trimmed query rides a bold primary span;
 * the rest of the name keeps its weight. The match index comes from the
 * LOWERED string and slices the original — the same case-fold differential
 * Flutter's highlight has (a length-changing fold, e.g. İ→i̇, can shift the
 * span by a character; parity wins over correcting it here). */
type NamePart = { text: string; hit: boolean };
/* #2723: the trimmed + lowered query was re-derived per row per render —
   one computed for the whole list (the per-row `text.toLowerCase()`
   stays: each row's own case-fold is the match index's base). */
const hlQuery = computed(() => {
  const q = query.value.trim();
  return { q, low: q.toLowerCase() };
});
function highlightParts(text: string): NamePart[] {
  const { q, low } = hlQuery.value;
  if (!q) return [{ text, hit: false }];
  const index = text.toLowerCase().indexOf(low);
  if (index < 0) return [{ text, hit: false }];
  return [
    { text: text.slice(0, index), hit: false },
    { text: text.slice(index, index + q.length), hit: true },
    { text: text.slice(index + q.length), hit: false },
  ].filter((p) => p.text.length > 0);
}

function openHit() {
  const hit = hits.value[selected.value];
  if (!hit) return;
  emit("close");
  // #2100: the connection hand-off — a server row selects the
  // connection and its home becomes the workspace; no object to open.
  if (hit.kind === "connection") {
    void connections.select(hit.connectionId);
    return;
  }
  // Narrowed HERE, outside the closure — the callback below would see
  // the full union again (the hit object could mutate by then).
  const kind = hit.kind;
  /* #2109 review (security round): the same ordering as ConnectionRow's
   * tree clicks — select() suspends on ensureConnected for a
   * DISCONNECTED connection and its tail's selectConnection CLEARS the
   * object selection, so the open must wait for the store's verdict
   * (the generation token makes a superseded run resolve false). A
   * connected connection's tail runs synchronously inside select(), so
   * the common path only adds a microtask. */
  void connections.select(hit.connectionId).then((settled) => {
    if (!settled) return;
    nav.setExpanded(hit.connectionId, true);
    nav.selectObject({
      connectionId: hit.connectionId,
      name: hit.name,
      kind,
      schema: hit.schema,
      objectId: hit.objectId,
    });
  });
}

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    // #2293 review: arm the scroll only when the clamp actually moves —
    // a flag armed at the list edge would fire on the next HOVER.
    const next = Math.min(selected.value + 1, hits.value.length - 1);
    if (next !== selected.value) {
      scrollActive = true;
      selected.value = next;
    }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    const next = Math.max(selected.value - 1, 0);
    if (next !== selected.value) {
      scrollActive = true;
      selected.value = next;
    }
  } else if (e.key === "Enter") {
    e.preventDefault();
    openHit();
  }
}

onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => window.removeEventListener("keydown", onKey, true));
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="quick-switcher"
    @click.self="emit('close')"
  >
    <div class="panel q-dialog-card" role="dialog" aria-modal="true" aria-label="Go to object">
      <input
        ref="input"
        v-model="query"
        class="query"
        type="search"
        placeholder="Go to table, view or server…"
        aria-label="Filter tables and connections"
        aria-controls="switcher-listbox"
        :aria-activedescendant="activeDescendant"
      />
      <ul id="switcher-listbox" class="list" role="listbox">
        <li v-if="!hits.length" class="empty">
          {{
            connections.items.length
              ? "No matching objects"
              : "Launch Demo or open a connection first"
          }}
        </li>
        <!-- #2711 F3: NO index in the key — an `:i` suffix re-keys every
             row on each keystroke's filter change (full 500-row re-render).
             The key is the store's canonical identity: connectionId + the
             node's own id (relIndex dedupes on it; connection/demo rows
             carry c.id / sqliteRelationId, equally unique). JSON, not a
             joined delimiter — a node id may legitimately contain the
             separator (`redis:db:0`). -->
        <li
          v-for="(hit, i) in hits"
          :id="`switcher-opt-${i}`"
          :key="JSON.stringify([hit.connectionId, hit.objectId])"
          :data-idx="i"
          role="option"
          class="item"
          :class="{ on: i === selected }"
          :aria-selected="i === selected"
          @mouseenter="selected = i"
          @click="openHit()"
        >
          <span class="name">
            <template v-for="(part, pi) in highlightParts(hit.name)" :key="pi">
              <mark v-if="part.hit" class="hl">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
            <span v-if="hit.database" class="db-suffix"> · {{ hit.database }}</span>
          </span>
          <span class="meta">
            {{ hit.meta
            }}<template v-if="hit.rowCount != null"> · {{ hit.rowCount }}</template>
          </span>
        </li>
        <li v-if="totalHits > SWITCHER_CAP" class="empty">
          showing {{ SWITCHER_CAP }} of {{ totalHits }} — keep typing to narrow
        </li>
      </ul>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: start center;
  padding-top: 12vh;
}

.panel {
  width: min(520px, 92vw);
  overflow: hidden;
}

.query {
  width: 100%;
  height: 44px;
  border: 0;
  border-bottom: 1px solid var(--q-border-strong);
  background: transparent;
  color: var(--q-foreground);
  padding: 0 var(--q-space-4);
  font: inherit;
  font-size: 14px;
  outline: none;
}

/* Programmatic focus never matches :focus-visible — plain :focus ring
 * keeps the highlight visible (#2141). */
.query:focus {
  box-shadow: inset 0 0 0 2px
    color-mix(in srgb, var(--q-primary) 55%, transparent);
}

.list {
  list-style: none;
  margin: 0;
  padding: 6px;
  max-height: 320px;
  overflow: auto;
}

.item {
  display: flex;
  justify-content: space-between;
  gap: var(--q-space-3);
  padding: var(--q-space-2) 10px;
  border-radius: var(--q-radius-control);
  cursor: pointer;
  font-size: 13px;
}

.item.on,
.item:hover {
  background: color-mix(in srgb, var(--q-primary) 16%, transparent);
}

.name {
  font-weight: 500;
}

/* #2100 — Flutter CommandMatchHighlight: bold primary span for the
 * query's first hit, no background. */
.hl {
  background: transparent;
  color: var(--q-primary);
  font-weight: 600;
}

/* #2109 review: the muted database/schema qualifier on multi-root
 * servers — the row's own name stays foreground weight. */
.db-suffix {
  color: var(--q-muted-foreground);
  font-weight: 400;
}

.meta {
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-family: var(--q-font-mono);
}

.empty {
  padding: var(--q-space-4);
  text-align: center;
  color: var(--q-muted-foreground);
  font-size: 12px;
}
</style>