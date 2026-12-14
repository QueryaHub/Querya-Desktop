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
import { profilesBastionForm } from "../api/connection";
import type { SshTunnelForm } from "../api/sshTunnel";
import type { LiveConnection } from "../stores/connections";
import NewConnectionDialog from "./NewConnectionDialog.vue";

vi.mock("../api/extensions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/extensions")>()),
  extRegistryScan: vi.fn(),
}));

/* #2103: the edit prefill rehydrates the bastion through the wire payload
   — the real command reads the keyring, the test feeds it. */
vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  profilesBastionForm: vi.fn(async () => null),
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
/* #2103: the edit dialog — the SAME form as a create, opened prefilled on
   an existing connection. The Done-when contract: the context-menu Edit
   opens the prefilled form and Save rides the one connect write path. */
describe("NewConnectionDialog — edit mode (#2103)", () => {
  const PG: LiveConnection = {
    id: "pg1",
    driver: "postgres",
    name: "prod",
    host: "db.example.com",
    port: 6543,
    database: "app",
    user: "u",
    folderId: "f1",
    sshEnabled: false,
    sslMode: "require",
    connected: false,
  };

  // The dialog consumes the CONVERTED form (fromBastionPayload already
  // ran inside the real profilesBastionForm) — the mock stands in for it.
  const BASTION: SshTunnelForm = {
    enabled: true,
    host: "bastion.example.com",
    port: 2222,
    username: "su",
    authType: "password",
    password: "sp",
    privateKeyPath: "",
    passphrase: "",
  };

  async function openEditing(conn: LiveConnection | null) {
    const wrapper = mount(NewConnectionDialog, {
      props: { open: false, initial: conn },
    });
    await wrapper.setProps({ open: true });
    await flushPromises();
    return wrapper;
  }

  /** The first input under a `<span>LABEL</span>` field label. */
  function fieldInput(labelText: string): HTMLInputElement | null {
    for (const l of Array.from(document.body.querySelectorAll("label"))) {
      const span = l.querySelector(":scope > span");
      if (span?.textContent?.trim() === labelText) {
        return l.querySelector("input");
      }
    }
    return null;
  }

  afterEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = "";
  });

  it("opens the driver's form prefilled — no picker step, no Back", async () => {
    await openEditing(PG);
    // Straight into the postgres form with the row's values.
    expect(q("#ncd-pg-title").textContent).toContain(
      "Edit PostgreSQL Connection",
    );
    expect(fieldInput("Host")?.value).toBe("db.example.com");
    expect(fieldInput("Port")?.value).toBe("6543");
    expect(fieldInput("Database")?.value).toBe("app");
    expect(fieldInput("User")?.value).toBe("u");
    expect(fieldInput("Connection name")?.value).toBe("prod");
    expect(q<HTMLInputElement>('[data-testid="ssl-mode"]').value).toBe(
      "require",
    );
    // The secret never renders: the password field opens blank with the
    // keep-the-saved hint.
    expect(fieldInput("Password")?.value).toBe("");
    expect(q("[data-testid='new-connection-dialog']").textContent).toContain(
      "Leave the password blank to keep the saved one.",
    );
    // No driver-picker step to retreat to.
    const footerButtons = Array.from(
      document.body.querySelectorAll("footer button"),
    ).map((b) => b.textContent?.trim());
    expect(footerButtons).toEqual(["Cancel", "Save"]);
  });

  it("Save emits the connect event carrying the id and folder (#2103)", async () => {
    const wrapper = await openEditing(PG);
    q<HTMLButtonElement>("footer button:last-child").click(); // Save
    await flushPromises();
    const payload = wrapper.emitted("connectPostgres")?.[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      driver: "postgresql",
      name: "prod",
      host: "db.example.com",
      port: 6543,
      database: "app",
      user: "u",
      password: "",
      sslMode: "require",
      id: "pg1",
      folderId: "f1",
    });
  });

  it("rehydrates the SSH bastion form from the persisted payload", async () => {
    vi.mocked(profilesBastionForm).mockResolvedValue(BASTION);
    await openEditing({ ...PG, sshEnabled: true });
    expect(profilesBastionForm).toHaveBeenCalledWith("pg1");
    const ssh = q('[data-testid="ssh-tunnel-section"]');
    expect(
      ssh.querySelector<HTMLInputElement>('.toggle input')?.checked,
    ).toBe(true);
    for (const l of Array.from(ssh.querySelectorAll("label"))) {
      const span = l.querySelector(":scope > span");
      const input = l.querySelector("input");
      if (span?.textContent?.trim() === "Bastion host") {
        expect(input?.value).toBe("bastion.example.com");
      }
      if (span?.textContent?.trim() === "SSH user") {
        expect(input?.value).toBe("su");
      }
      if (span?.textContent?.trim() === "Port" && input?.type === "number") {
        expect(input.value).toBe("2222");
      }
    }
  });

  it("an edit with SSH off sends an explicit disabled form (#2103)", async () => {
    const wrapper = await openEditing({ ...PG, sshEnabled: true });
    // Toggle the bastion off — the connect tri-state must not keep `true`.
    q<HTMLInputElement>('[data-testid="ssh-tunnel-section"] .toggle input').click();
    await flushPromises();
    q<HTMLButtonElement>("footer button:last-child").click(); // Save
    await flushPromises();
    const payload = wrapper.emitted("connectPostgres")?.[0]?.[0] as Record<string, unknown>;
    expect(payload?.ssh).toMatchObject({ enabled: false });
  });

  it("prefills the sqlite form with the path and the read-only flag", async () => {
    await openEditing({
      id: "lite1",
      driver: "sqlite",
      name: "Local",
      path: "/tmp/local.db",
      readOnly: true,
      folderId: null,
    });
    expect(q("#ncd-sqlite-title").textContent).toContain(
      "Edit SQLite Connection",
    );
    expect(fieldInput("Database file path")?.value).toBe("/tmp/local.db");
    expect(
      q<HTMLInputElement>('label.switch input[type="checkbox"]')?.checked,
    ).toBe(true);
  });
});
