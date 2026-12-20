import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  foldersDelete,
  foldersList,
  foldersUpsert,
  type FolderRow,
} from "../api/folders";
import { useShellStatusStore } from "./shellStatus";
import { useFoldersStore } from "./folders";

vi.mock("../api/folders", () => ({
  foldersList: vi.fn(),
  foldersUpsert: vi.fn(),
  foldersDelete: vi.fn(),
}));

// The store's legacy migration (#2131's key) reads localStorage during
// hydrate; jsdom ships one, the in-memory stub is belt-and-braces (#2792).
const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});

function row(id: string, name: string, sortOrder = 0): FolderRow {
  return { id, name, sort_order: sortOrder };
}

describe("useFoldersStore persistence (#2108)", () => {
  beforeEach(() => {
    mem.clear();
    setActivePinia(createPinia());
    vi.mocked(foldersList).mockReset();
    vi.mocked(foldersUpsert).mockReset();
    vi.mocked(foldersDelete).mockReset();
  });

  it("hydrate reads the profiles store, not localStorage", async () => {
    vi.mocked(foldersList).mockResolvedValue([row("f1", "Prod")]);
    const folders = useFoldersStore();
    expect(folders.folders).toEqual([]);
    await folders.hydrate();
    expect(folders.folders).toEqual([{ id: "f1", name: "Prod", expanded: true }]);
    expect(foldersList).toHaveBeenCalledOnce();
  });

  it("a second hydrate is a no-op", async () => {
    vi.mocked(foldersList).mockResolvedValue([row("f1", "Prod")]);
    const folders = useFoldersStore();
    await folders.hydrate();
    await folders.hydrate();
    expect(foldersList).toHaveBeenCalledOnce();
  });

  it("create/rename/remove persist to the profiles store", async () => {
    vi.mocked(foldersList).mockResolvedValue([]);
    vi.mocked(foldersUpsert).mockResolvedValue(undefined);
    vi.mocked(foldersDelete).mockResolvedValue(true);
    const folders = useFoldersStore();
    await folders.hydrate();

    const created = folders.create("Prod");
    await flushPromisesMock();
    expect(foldersUpsert).toHaveBeenCalledWith(created.id, "Prod");

    folders.rename(created.id, "Production");
    await flushPromisesMock();
    expect(foldersUpsert).toHaveBeenCalledWith(created.id, "Production");

    folders.remove(created.id);
    await flushPromisesMock();
    expect(foldersDelete).toHaveBeenCalledWith(created.id);
    expect(folders.folders).toEqual([]);
  });

  it("a failed write names itself on the status bar", async () => {
    vi.mocked(foldersList).mockResolvedValue([]);
    vi.mocked(foldersUpsert).mockRejectedValue(new Error("disk full"));
    const folders = useFoldersStore();
    await folders.hydrate();
    folders.create("Prod");
    await flushPromisesMock();
    expect(useShellStatusStore().statusMessage).toContain("could not be saved");
  });

  // #2108 review: rename carries create()'s duplicate gate, and a rejected
  // rename restores the old name instead of leaving a phantom.
  it("rename rejects a duplicate name and restores on a failed write", async () => {
    vi.mocked(foldersList).mockResolvedValue([row("f1", "Prod"), row("f2", "Dev")]);
    vi.mocked(foldersUpsert).mockRejectedValue(new Error("disk full"));
    const folders = useFoldersStore();
    await folders.hydrate();

    expect(() => folders.rename("f2", "prod")).toThrow(/already exists/);
    expect(folders.folders.find((f) => f.id === "f2")?.name).toBe("Dev");

    folders.rename("f2", "QA");
    await flushPromisesMock();
    expect(folders.folders.find((f) => f.id === "f2")?.name).toBe("Dev");
    expect(useShellStatusStore().statusMessage).toContain("could not be saved");
  });

  it("the legacy localStorage key migrates once into the store", async () => {
    mem.set(
      "querya.folders.v1",
      JSON.stringify({ folders: [{ id: "legacy-1", name: "Old" }] }),
    );
    vi.mocked(foldersList).mockResolvedValueOnce([]);
    vi.mocked(foldersList).mockResolvedValue([row("legacy-1", "Old")]);
    vi.mocked(foldersUpsert).mockResolvedValue(undefined);
    const folders = useFoldersStore();
    await folders.hydrate();
    expect(foldersUpsert).toHaveBeenCalledWith("legacy-1", "Old");
    expect(mem.has("querya.folders.v1")).toBe(false);
    expect(folders.folders.map((f) => f.name)).toEqual(["Old"]);
  });

  // #2131 preserved: the corrupt legacy value resets with a named message.
  it("corrupt legacy storage resets to empty and names the reset", async () => {
    mem.set("querya.folders.v1", "[oops");
    vi.mocked(foldersList).mockResolvedValue([]);
    const folders = useFoldersStore();
    await folders.hydrate();
    expect(folders.folders).toEqual([]);
    const status = useShellStatusStore();
    expect(status.statusMessage).toContain("folders");
    expect(status.statusMessage).toContain("reset");
  });
});

/** Let the store's fire-and-forget persist promises settle. */
async function flushPromisesMock() {
  await Promise.resolve();
  await Promise.resolve();
}