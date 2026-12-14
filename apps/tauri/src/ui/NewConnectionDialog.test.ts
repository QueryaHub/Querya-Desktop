//! #2395: the driver catalog in the New Connection dialog — a
//! scan-resolved extension driver is a first-class choice, and the
//! minimal field set round-trips the connect payload (driver id +
//! extension id + the runtime defaults).
//!
//! The dialog teleports to body — the queries go through document.body
//! (wrapper.find cannot see inside a Teleport), and afterEach clears
//! body so one test's dialog never answers another's query.
import { mount, flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbTestConnection } from "../api/connection";
import { extRegistryScan, type InstalledExtension } from "../api/extensions";
import NewConnectionDialog from "./NewConnectionDialog.vue";

vi.mock("../api/extensions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/extensions")>()),
  extRegistryScan: vi.fn(),
}));
// #2101: the Test Connection button's backend — the ephemeral round trip.
vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  dbTestConnection: vi.fn(),
}));

const CLICKHOUSE_EXT: InstalledExtension = {
  id: "queryahub.clickhouse-driver",
  name: "ClickHouse Database Driver",
  version: "1.0.0",
  path: "/home/u/.querya/extensions/queryahub.clickhouse-driver",
  executable: "/home/u/.querya/extensions/queryahub.clickhouse-driver/bin",
  spawns: true,
  type: "database_driver",
  drivers: [
    {
      driverId: "clickhouse",
      displayName: "ClickHouse (Analyst Edition)",
      defaultPort: 8123,
    },
  ],
  sduiPanels: false,
  commands: [],
  source: "install",
};

function q<T extends Element = HTMLElement>(sel: string): T {
  const el = document.body.querySelector<T>(sel);
  if (!el) throw new Error(`missing ${sel} in body`);
  return el;
}

function qMaybe<T extends Element = HTMLElement>(sel: string): T | null {
  return document.body.querySelector<T>(sel);
}

function setInput(el: Element, value: string) {
  (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openDialog() {
  const wrapper = mount(NewConnectionDialog, { props: { open: false } });
  await wrapper.setProps({ open: true });
  await flushPromises();
  return wrapper;
}

describe("NewConnectionDialog (#2395)", () => {
  beforeEach(() => {
    vi.mocked(extRegistryScan).mockResolvedValue({
      installed: [CLICKHOUSE_EXT],
      skipped: [],
      warnings: [],
    });
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("offers the scan-resolved driver next to the built-ins", async () => {
    await openDialog();
    const card = q('[data-driver-id="clickhouse"]');
    expect(card.textContent).toContain("ClickHouse (Analyst Edition)");
    // the built-ins are still there
    expect(qMaybe('[data-driver-id="postgresql"]')).not.toBeNull();
  });

  it("selecting it switches to the minimal field set with the defaults", async () => {
    const wrapper = await openDialog();
    q('[data-driver-id="clickhouse"]').click();
    // the Next button re-enables on the next render tick — a synchronous
    // click would hit the still-disabled DOM node.
    await flushPromises();
    q<HTMLButtonElement>("footer button:last-child").click(); // Next
    await flushPromises();
    expect(qMaybe("[data-testid='ncd-extension-form']")).not.toBeNull();
    // the contribution's default port is prefilled
    expect((q<HTMLInputElement>('[data-testid="ncd-ext-port"]')).value).toBe(
      "8123",
    );
    expect(wrapper.emitted("connectDriver")).toBeUndefined();
  });

  it("round-trips the connect payload through the store emit", async () => {
    const wrapper = await openDialog();
    q('[data-driver-id="clickhouse"]').click();
    await flushPromises();
    q<HTMLButtonElement>("footer button:last-child").click();
    await flushPromises();
    setInput(q('[data-testid="ncd-ext-name"]'), "My CH");
    setInput(q('[data-testid="ncd-ext-host"]'), "db.internal");
    q<HTMLInputElement>('[data-testid="ncd-ext-safemode"]').click();
    // the Save button re-enables on the next render tick.
    await flushPromises();
    q<HTMLButtonElement>('[data-testid="ncd-ext-save"]').click();
    const payload = wrapper.emitted("connectDriver")?.[0]?.[0] as {
      driverId: string;
      extensionId: string;
      name: string;
      host: string;
      port: number;
      database: string;
      user: string;
      password: string;
      safeMode: boolean;
    };
    expect(payload).toMatchObject({
      driverId: "clickhouse",
      extensionId: "queryahub.clickhouse-driver",
      name: "My CH",
      host: "db.internal",
      port: 8123,
      database: "default",
      user: "default",
      safeMode: true,
    });
  });

  it("a scan failure leaves the dialog with the built-ins only", async () => {
    vi.mocked(extRegistryScan).mockRejectedValue(new Error("scan boom"));
    await openDialog();
    expect(qMaybe('[data-driver-id="clickhouse"]')).toBeNull();
    expect(qMaybe('[data-driver-id="postgresql"]')).not.toBeNull();
  });
});
/**
 * #2101: every built-in driver form carries Test Connection, and the
 * feedback banner shows the success line WITH the round-trip latency or
 * the driver's error (the Flutter `_testResult` surface).
 */
describe("Test Connection (#2101)", () => {
  const FORMS: [driverId: string, testId: string][] = [
    ["postgresql", "ncd-pg-test"],
    ["mysql", "ncd-mysql-test"],
    ["sqlite", "ncd-sqlite-test"],
    ["redis", "ncd-redis-test"],
    ["mongodb", "ncd-mongo-test"],
  ];

  beforeEach(() => {
    vi.mocked(extRegistryScan).mockResolvedValue({
      installed: [],
      skipped: [],
      warnings: [],
    });
    vi.mocked(dbTestConnection).mockResolvedValue({ ok: true, latencyMs: 12 });
  });

  /** Opens the dialog and walks a driver card to its form step. */
  async function openForm(driverId: string) {
    const wrapper = await openDialog();
    q(`[data-driver-id="${driverId}"]`).click();
    await flushPromises();
    // The Next button re-enables on the next render tick.
    q<HTMLButtonElement>("footer button:last-child").click();
    await flushPromises();
    return wrapper;
  }

  it("offers the button on all five driver forms", async () => {
    for (const [driverId, testId] of FORMS) {
      const wrapper = await openForm(driverId);
      expect(qMaybe(`[data-testid="${testId}"]`)).not.toBeNull();
      wrapper.unmount();
      document.body.innerHTML = "";
    }
  });

  it("the PostgreSQL test rides the form fields and shows the latency", async () => {
    const wrapper = await openForm("postgresql");
    const button = q<HTMLButtonElement>('[data-testid="ncd-pg-test"]');
    expect(button.disabled).toBe(false);
    button.click();
    await flushPromises();
    expect(dbTestConnection).toHaveBeenCalledWith({
      driver: "postgres",
      host: "localhost",
      port: 5432,
      database: "querya",
      user: "querya",
      password: "querya",
      ssl_mode: "prefer",
    });
    const banner = q('[data-testid="ncd-test-message"]');
    expect(banner.textContent).toBe("Connection successful · 12 ms");
    expect(banner.className).toContain("ok");
    wrapper.unmount();
  });

  it("an error result surfaces the driver's text", async () => {
    vi.mocked(dbTestConnection).mockResolvedValue({
      ok: false,
      latencyMs: 30,
      error: "postgres error: connection refused",
    });
    const wrapper = await openForm("postgresql");
    q<HTMLButtonElement>('[data-testid="ncd-pg-test"]').click();
    await flushPromises();
    const banner = q('[data-testid="ncd-test-message"]');
    expect(banner.textContent).toBe("postgres error: connection refused");
    expect(banner.className).toContain("err");
    wrapper.unmount();
  });

  it("the gate matches Save minus the name", async () => {
    // The sqlite form gates on the file path: the button sits disabled
    // until a path exists.
    const wrapper = await openForm("sqlite");
    const button = q<HTMLButtonElement>('[data-testid="ncd-sqlite-test"]');
    expect(button.disabled).toBe(true);
    setInput(q('[data-testid="ncd-sqlite-path"], .path-row input'), "/tmp/x.db");
    await flushPromises();
    expect(button.disabled).toBe(false);
    wrapper.unmount();
  });
});
