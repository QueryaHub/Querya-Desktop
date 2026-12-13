import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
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