import { defineStore } from "pinia";
import { ref } from "vue";
import { useObjectTreeStore } from "./objectTree";

/** #2624 — the redis key-tree toolbar state (MATCH pattern, Flat/Tree
 * mode, delimiter): the sidebar tree shapes its leaves from it and the
 * browser toolbar edits it. */
export type RedisTreeUi = {
  pattern: string;
  mode: "flat" | "tree";
  delimiter: string;
};

/** The redis db the browser pane targets (#2270). The sidebar's db list
 * picks; RedisBrowserView reads — the same split Flutter's
 * `selectedRedisDb` makes (main_screen_navigator.dart:166-182). An absent
 * entry means "the profile's own db": the browser falls back to the
 * connection profile's `database` field, so a fresh connection behaves
 * exactly as before this store existed.
 *
 * Per-connection: switching connections must not carry the previous
 * connection's db pick into the new one (the db indices are server-local,
 * like Flutter's per-connection workspace state). */

export const useRedisDbStore = defineStore("redisDb", () => {
  const selected = ref(new Map<string, number>());

  /* Per connection, like the db pick — a switch must not carry the
   * previous connection's toolbar state into the new one. */
  const ui = ref(new Map<string, RedisTreeUi>());

  /** #2723 — the pending pattern-reshape timer per connection. */
  const reshapeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function uiFor(connectionId: string): RedisTreeUi {
    let entry = ui.value.get(connectionId);
    if (!entry) {
      entry = { pattern: "*", mode: "flat", delimiter: ":" };
      ui.value.set(connectionId, entry);
    }
    return entry;
  }

  /** A toolbar write re-shapes the sidebar tree from the cached raw
   * rows — lazy store import keeps the redisDb↔objectTree cycle
   * call-time (the shellNav↔queryResult pattern). */
  function setPattern(connectionId: string, pattern: string) {
    uiFor(connectionId).pattern = pattern;
    // #2723: pattern typing fires per keystroke and each fire re-ran the
    // glob + filter + buildKeyTree for every loaded db. Debounce the
    // reshape (~150 ms, the gridFilter precedent); setMode/setDelimiter
    // stay immediate — one event each, no burst to coalesce.
    const pending = reshapeTimers.get(connectionId);
    if (pending != null) clearTimeout(pending);
    reshapeTimers.set(
      connectionId,
      setTimeout(() => {
        reshapeTimers.delete(connectionId);
        useObjectTreeStore().reshapeRedis(connectionId);
      }, 150),
    );
  }

  function setMode(connectionId: string, mode: RedisTreeUi["mode"]) {
    uiFor(connectionId).mode = mode;
    useObjectTreeStore().reshapeRedis(connectionId);
  }

  function setDelimiter(connectionId: string, delimiter: string) {
    uiFor(connectionId).delimiter = delimiter;
    useObjectTreeStore().reshapeRedis(connectionId);
  }

  function select(connectionId: string, db: number) {
    selected.value.set(connectionId, db);
  }

  function selectedDb(connectionId: string, fallback: number): number {
    return selected.value.get(connectionId) ?? fallback;
  }

  /** Drop a connection's pick (disconnect / profile delete) — the browser
   * falls back to the profile db. #2746 m5: test-only for now — production
   * never calls clear(), and a pending reshape timer firing after the
   * connection is gone is harmless (reshapeRedis early-returns on the
   * missing byConnection entry). Wire it into the disconnect path if the
   * per-dropped-connection ui Map leak ever matters. */
  function clear(connectionId: string) {
    selected.value.delete(connectionId);
    ui.value.delete(connectionId);
    const pending = reshapeTimers.get(connectionId);
    if (pending != null) clearTimeout(pending);
    reshapeTimers.delete(connectionId);
  }

  return {
    selected,
    ui,
    select,
    selectedDb,
    clear,
    uiFor,
    setPattern,
    setMode,
    setDelimiter,
  };
});