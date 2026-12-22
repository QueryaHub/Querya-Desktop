import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useObjectTreeStore } from "./objectTree";
import { useRedisDbStore } from "./redisDb";

describe("useRedisDbStore (#2270)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("falls back to the profile db until a pick exists", () => {
    const store = useRedisDbStore();
    expect(store.selectedDb("conn-1", 3)).toBe(3);
  });

  it("select overrides the fallback", () => {
    const store = useRedisDbStore();
    store.select("conn-1", 7);
    expect(store.selectedDb("conn-1", 3)).toBe(7);
  });

  it("picks are per-connection — a switch carries none over", () => {
    const store = useRedisDbStore();
    store.select("conn-1", 7);
    expect(store.selectedDb("conn-2", 3)).toBe(3);
  });

  it("clear drops the pick back to the fallback", () => {
    const store = useRedisDbStore();
    store.select("conn-1", 7);
    store.clear("conn-1");
    expect(store.selectedDb("conn-1", 3)).toBe(3);
  });
});
describe("pattern reshape debounce (#2723)", () => {
  it("setPattern defers the tree reshape ~150ms (keystroke burst coalesces)", () => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    const store = useRedisDbStore();
    // The store resolves objectTree at call time — spy the live action.
    const reshape = vi.spyOn(useObjectTreeStore(), "reshapeRedis");

    store.setPattern("c1", "s");
    store.setPattern("c1", "se");
    store.setPattern("c1", "ses");
    expect(reshape).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(reshape).toHaveBeenCalledTimes(1);
    expect(store.uiFor("c1").pattern).toBe("ses");

    // clear() drops a pending reshape with the connection.
    store.setPattern("c1", "x");
    store.clear("c1");
    vi.advanceTimersByTime(150);
    expect(reshape).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
