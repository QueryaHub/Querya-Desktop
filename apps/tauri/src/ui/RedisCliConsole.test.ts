//! #2089: the CLI console — command execution, Tab autocomplete
//! (command names and key names), the persisted history walk and the
//! dangerous-command confirm through the shared #2104 store.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redisExec } from "../api/redis";
import { sshTunnelList } from "../api/sshTunnel";
import { useConnectionsStore } from "../stores/connections";
import { useConfirmStore } from "../stores/confirm";
import { useShellStatusStore } from "../stores/shellStatus";
import RedisCliConsole from "./RedisCliConsole.vue";

vi.mock("../api/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/redis")>();
  return { ...actual, redisExec: vi.fn() };
});

/* #2577: the liveness probe — only sshTunnelList is stubbed for the
   connections store's tunnel-death check. */
vi.mock("../api/sshTunnel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/sshTunnel")>()),
  sshTunnelList: vi.fn(),
}));

// The console's history rides localStorage; jsdom ships one, the
// ConnectionsPanel.test.ts precedent's in-memory stub is belt-and-braces
// (#2792).
const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});

const KEYS = ["user:100", "user:200", "session:abc"];

async function mountConsole() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(RedisCliConsole, {
    props: {
      connectionId: "conn1",
      db: 0,
      endpoint: "127.0.0.1:6379",
      keys: KEYS,
    },
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  // The connect banner is pushed from onMounted — its re-render lands
  // on the microtask queue, so every test starts from a flushed DOM.
  await flushPromises();
  return wrapper;
}

type ConsoleWrapper = Awaited<ReturnType<typeof mountConsole>>;

function inputOf(wrapper: ConsoleWrapper) {
  return wrapper.get<HTMLInputElement>("[data-testid='redis-cli-input']");
}

async function typeAndEnter(wrapper: ConsoleWrapper, text: string) {
  await inputOf(wrapper).setValue(text);
  await inputOf(wrapper).trigger("keydown", { key: "Enter" });
  await flushPromises();
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(redisExec).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RedisCliConsole (#2089)", () => {
  it("opens with the connect banner (Flutter _addInitialBanner)", async () => {
    const wrapper = await mountConsole();
    const entries = wrapper.get("[data-testid='redis-cli-entries']").text();
    expect(entries).toContain("Connected to Redis at 127.0.0.1:6379 (db0).");
  });

  it("executes a command, shows the reply + latency, and clears the input", async () => {
    vi.mocked(redisExec).mockResolvedValue({
      output: "PONG",
      isError: false,
      latencyMs: 3,
    });
    const wrapper = await mountConsole();
    await typeAndEnter(wrapper, "PING");
    expect(redisExec).toHaveBeenCalledWith("conn1", ["PING"], 0);
    const entries = wrapper.get("[data-testid='redis-cli-entries']");
    expect(entries.text()).toContain("PONG");
    expect(entries.get("[data-testid='entry-latency']").text()).toBe("3 ms");
    expect(inputOf(wrapper).element.value).toBe("");
  });

  it("Tab completes a unique command name", async () => {
    const wrapper = await mountConsole();
    await inputOf(wrapper).setValue("DBSI");
    await inputOf(wrapper).trigger("keydown", { key: "Tab" });
    expect(inputOf(wrapper).element.value).toBe("DBSIZE ");
    expect(
      wrapper.find("[data-testid='redis-cli-suggestions']").exists(),
    ).toBe(false);
  });

  it("Tab offers key-name suggestions after the first token", async () => {
    const wrapper = await mountConsole();
    await inputOf(wrapper).setValue("GET user:");
    await inputOf(wrapper).trigger("keydown", { key: "Tab" });
    const chips = wrapper.findAll("[data-testid='cli-suggestion']");
    expect(chips.map((c) => c.text())).toEqual(["user:100", "user:200"]);
    await chips[1]!.trigger("click");
    expect(inputOf(wrapper).element.value).toBe("GET user:200");
  });

  it("history: ArrowUp recalls the last command, ArrowDown restores the draft", async () => {
    vi.mocked(redisExec).mockResolvedValue({
      output: "OK",
      isError: false,
      latencyMs: 1,
    });
    const wrapper = await mountConsole();
    await typeAndEnter(wrapper, "PING");
    // The run persisted the history slot (Flutter's per-connection key).
    expect(localStorage.getItem("redis_cli_history_conn1")).toBe('["PING"]');

    await inputOf(wrapper).trigger("keydown", { key: "ArrowUp" });
    expect(inputOf(wrapper).element.value).toBe("PING");
    await inputOf(wrapper).trigger("keydown", { key: "ArrowDown" });
    expect(inputOf(wrapper).element.value).toBe("");

    // A draft typed mid-walk comes back at the bottom of the history.
    await inputOf(wrapper).setValue("dr");
    await inputOf(wrapper).trigger("keydown", { key: "ArrowUp" });
    expect(inputOf(wrapper).element.value).toBe("PING");
    await inputOf(wrapper).trigger("keydown", { key: "ArrowDown" });
    expect(inputOf(wrapper).element.value).toBe("dr");
  });

  it("a dangerous command asks the shared confirm store and cancels", async () => {
    const wrapper = await mountConsole();
    const confirmSpy = vi
      .spyOn(useConfirmStore(), "confirm")
      .mockResolvedValue(false);
    await typeAndEnter(wrapper, "FLUSHALL");
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const request = confirmSpy.mock.calls[0]![0];
    expect(request.title).toBe("Critical Destructive Operation");
    expect(request.message).toContain("FLUSHALL");
    expect(request.preview).toBe("FLUSHALL");
    expect(redisExec).not.toHaveBeenCalled();
    expect(wrapper.get("[data-testid='redis-cli-entries']").text()).toContain(
      "(cancelled: operation aborted by user)",
    );
  });

  it("a confirmed dangerous command executes", async () => {
    vi.mocked(redisExec).mockResolvedValue({
      output: "(integer) 12",
      isError: false,
      latencyMs: 2,
    });
    const wrapper = await mountConsole();
    vi.spyOn(useConfirmStore(), "confirm").mockResolvedValue(true);
    await typeAndEnter(wrapper, "FLUSHDB");
    expect(redisExec).toHaveBeenCalledWith("conn1", ["FLUSHDB"], 0);
  });

  it("SELECT moves the console's db for later commands", async () => {
    vi.mocked(redisExec).mockResolvedValue({
      output: "OK",
      isError: false,
      latencyMs: 1,
    });
    const wrapper = await mountConsole();
    await typeAndEnter(wrapper, "SELECT 3");
    expect(wrapper.get("[data-testid='cli-prompt']").text()).toContain("db3");
    await typeAndEnter(wrapper, "PING");
    expect(redisExec).toHaveBeenLastCalledWith("conn1", ["PING"], 3);
  });

  it("a rejected SELECT keeps the console's db (review fail-open fix)", async () => {
    vi.mocked(redisExec).mockResolvedValue({
      output: "(error) DB index is out of range",
      isError: true,
      latencyMs: 1,
    });
    const wrapper = await mountConsole();
    await typeAndEnter(wrapper, "SELECT 99");
    expect(wrapper.get("[data-testid='cli-prompt']").text()).toContain("db0");
    // A non-integer argument never parses as a db either.
    await typeAndEnter(wrapper, "SELECT 3abc");
    expect(redisExec).toHaveBeenLastCalledWith("conn1", ["SELECT", "3abc"], 0);
  });

  it("clear wipes the entries", async () => {
    const wrapper = await mountConsole();
    const before = wrapper.findAll(".entry").length;
    expect(before).toBe(1); // the banner only
    await typeAndEnter(wrapper, "clear");
    expect(wrapper.findAll(".entry")).toHaveLength(0);
  });

  /// #2570: a denied clipboard permission is the named voice via the shell
  /// status store (the #2565 parity) — the old `!navigator.clipboard`
  /// guard only muted the missing API, never the denied permission.
  it("a clipboard rejection names the voice instead of marking Copied", async () => {
    vi.mocked(redisExec).mockResolvedValue({
      output: "PONG",
      isError: false,
      latencyMs: 3,
    });
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: {
        writeText: vi.fn(async () => {
          throw new Error("denied");
        }),
      },
      configurable: true,
    });
    const wrapper = await mountConsole();
    await typeAndEnter(wrapper, "PING");
    await wrapper.get("[data-testid='entry-copy']").trigger("click");
    expect(useShellStatusStore().status.message).toBe("Clipboard unavailable");
    // The success indicator stays off — nothing was copied.
    expect(wrapper.find(".copied").exists()).toBe(false);
  });

  /* #2577: the Redis CLI family — a dead tunnel un-marks the row and its
     error replaces the opaque driver message in the console output. */
  it("a dead tunnel replaces the driver error and un-marks the row", async () => {
    const wrapper = await mountConsole();
    const conns = useConnectionsStore();
    conns.byId.set("conn1", {
      id: "conn1",
      name: "local",
      driver: "redis",
      host: "127.0.0.1",
      port: 6379,
      database: "0",
      connected: true,
      sshTunnelId: "t1",
    });
    vi.mocked(sshTunnelList).mockResolvedValue([
      {
        id: "t1",
        localHost: "127.0.0.1",
        localPort: 54321,
        remoteHost: "redis.example.com",
        remotePort: 6379,
        dead: true,
        error: "session closed",
      },
    ]);
    vi.mocked(redisExec).mockRejectedValue(new Error("channel closed"));
    await typeAndEnter(wrapper, "PING");
    const entries = wrapper.get("[data-testid='redis-cli-entries']").text();
    expect(entries).toContain("session closed");
    expect(entries).not.toContain("channel closed");
    expect(conns.byId.get("conn1")?.connected).toBe(false);
    expect(conns.byId.get("conn1")?.sshTunnelId).toBeNull();
  });
});

/* ── #2624: the DB-surface glass material gate ───────────────────── */
describe("RedisCliConsole glass material (#2624)", () => {
  it("the console head rides the glass-bar material", async () => {
    const wrapper = await mountConsole();
    expect(wrapper.get(".cli-head").classes()).toContain("q-glass-bar");
  });
});
