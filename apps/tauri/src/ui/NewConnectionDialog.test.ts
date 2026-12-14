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
import { extRegistryScan, type InstalledExtension } from "../api/extensions";
import NewConnectionDialog from "./NewConnectionDialog.vue";

vi.mock("../api/extensions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/extensions")>()),
  extRegistryScan: vi.fn(),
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