import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { useShellStatusStore } from "./shellStatus";
import { useFoldersStore } from "./folders";

// The node test env has no localStorage; the folders store reads it at
// setup (#2131).
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};

describe("useFoldersStore reset (#2131)", () => {
  beforeEach(() => {
    mem.clear();
    setActivePinia(createPinia());
  });

  it("corrupt storage resets to empty and names the reset", () => {
    mem.set("querya.folders.v1", "[oops");
    const folders = useFoldersStore();
    expect(folders.folders).toEqual([]);
    const status = useShellStatusStore();
    expect(status.statusMessage).toContain("folders");
    expect(status.statusMessage).toContain("reset");
  });

  it("valid storage keeps its folders", () => {
    mem.set(
      "querya.folders.v1",
      JSON.stringify({ folders: [{ id: "f1", name: "Prod" }] }),
    );
    const folders = useFoldersStore();
    expect(folders.folders.map((f) => f.name)).toEqual(["Prod"]);
    // A clean load does not announce anything.
    expect(useShellStatusStore().statusMessage).toBeNull();
  });
});