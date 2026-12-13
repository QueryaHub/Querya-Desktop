import { defineStore } from "pinia";
import { ref } from "vue";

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

  function select(connectionId: string, db: number) {
    selected.value.set(connectionId, db);
  }

  function selectedDb(connectionId: string, fallback: number): number {
    return selected.value.get(connectionId) ?? fallback;
  }

  /** Drop a connection's pick (disconnect / profile delete) — the browser
   * falls back to the profile db. */
  function clear(connectionId: string) {
    selected.value.delete(connectionId);
  }

  return { selected, select, selectedDb, clear };
});