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
import { dbTestConnection, profilesBastionForm } from "../api/connection";
import { extRegistryScan, type InstalledExtension } from "../api/extensions";
import type { SshTunnelForm } from "../api/sshTunnel";
import type { LiveConnection } from "../stores/connections";
import NewConnectionDialog from "./NewConnectionDialog.vue";

vi.mock("../api/extensions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/extensions")>()),
  extRegistryScan: vi.fn(),
}));
/* #2101 + #2103: the Test Connection backend (the ephemeral round
   trip) and the edit prefill's bastion rehydration (the real command
   reads the keyring, the test feeds it). */
vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  dbTestConnection: vi.fn(),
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
    jumpHosts: [],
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
    // No driver-picker step to retreat to — the #2101 Test Connection
    // button rides the edit form too (conservative merge: both survive).
    const footerButtons = Array.from(
      document.body.querySelectorAll("footer button"),
    ).map((b) => b.textContent?.trim());
    expect(footerButtons).toEqual(["Test Connection", "Cancel", "Save"]);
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

  it("a host-mode edit carries the explicit URI clear marker (#2101 follow-up)", async () => {
    const wrapper = await openEditing({
      ...PG,
      connectionString: "postgres://u@db.example.com:6543/app?replicaSet=rs0",
    });
    q<HTMLButtonElement>("footer button:last-child").click(); // Save
    await flushPromises();
    const payload = wrapper.emitted("connectPostgres")?.[0]?.[0] as Record<string, unknown>;
    // The form has no URI field to re-enter it with — "" clears the
    // persisted URI instead of resurrecting it (Flutter "do not
    // resurrect a previous URI").
    expect(payload?.connectionString).toBe("");
  });

  it("the Test Connection rides the row id — the backend resolves the saved secret (#2103)", async () => {
    vi.mocked(dbTestConnection).mockResolvedValue({ ok: true, latencyMs: 5 });
    await openEditing(PG);
    q<HTMLButtonElement>('[data-testid="ncd-pg-test"]').click();
    await flushPromises();
    expect(dbTestConnection).toHaveBeenCalledWith(
      expect.objectContaining({ driver: "postgres", id: "pg1" }),
    );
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

  it("the Agent auth tab swaps the credential fields for the agent note (#2102)", async () => {
    vi.mocked(profilesBastionForm).mockResolvedValue(BASTION);
    await openEditing({ ...PG, sshEnabled: true });
    const ssh = q('[data-testid="ssh-tunnel-section"]');
    const agentTab = Array.from(ssh.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Agent",
    );
    expect(agentTab).toBeDefined();
    agentTab?.click();
    await flushPromises();
    const note = ssh.querySelector('[data-testid="ssh-agent-note"]');
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain("SSH agent");
  });

  it("jump rows are added, removed, and carried into the connect payload (#2102)", async () => {
    const wrapper = await openEditing(PG);
    // Rehydration is mocked null — enable the section and fill the
    // bastion by hand.
    q<HTMLInputElement>('[data-testid="ssh-tunnel-section"] .toggle input').click();
    await flushPromises();
    setInput(fieldInput("Bastion host")!, "bastion");
    setInput(fieldInput("SSH user")!, "su");
    setInput(fieldInput("SSH password")!, "sp");
    const add = () =>
      q<HTMLButtonElement>('[data-testid="ssh-add-jump"]').click();
    const rows = () =>
      Array.from(
        q('[data-testid="ssh-tunnel-section"]').querySelectorAll(
          '[data-testid="ssh-jump-row"]',
        ),
      );
    add();
    await flushPromises();
    expect(rows()).toHaveLength(1);
    // Remove takes it back out.
    rows()[0]
      .querySelector<HTMLButtonElement>('[data-testid="ssh-remove-jump"]')!
      .click();
    await flushPromises();
    expect(rows()).toHaveLength(0);
    add();
    await flushPromises();
    // The row's inputs: host, port, user, password, key path, passphrase.
    const inputs = rows()[0].querySelectorAll("input");
    setInput(inputs[0], "jump1");
    setInput(inputs[2], "su1");
    setInput(inputs[3], "jp");
    await flushPromises();
    q<HTMLButtonElement>("footer button:last-child").click(); // Save
    await flushPromises();
    const payload = wrapper.emitted("connectPostgres")?.[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(payload?.ssh).toMatchObject({
      enabled: true,
      host: "bastion",
      jumpHosts: [
        {
          host: "jump1",
          port: 22,
          username: "su1",
          password: "jp",
        },
      ],
    });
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

  it("a failed bastion rehydration blocks the save until re-entered", async () => {
    vi.mocked(profilesBastionForm).mockRejectedValue(new Error("keyring down"));
    const wrapper = await openEditing({ ...PG, sshEnabled: true });
    // The section shows ENABLED with an empty host/user — requireSshValid
    // blocks the save instead of silently persisting "SSH off" (#2103
    // review: a failed rehydration must not drop the persisted bastion).
    const ssh = q('[data-testid="ssh-tunnel-section"]');
    expect(ssh.querySelector<HTMLInputElement>(".toggle input")?.checked).toBe(
      true,
    );
    q<HTMLButtonElement>("footer button:last-child").click(); // Save
    await flushPromises();
    expect(wrapper.emitted("connectPostgres")).toBeUndefined();
    expect(q(".err").textContent).toContain(
      "SSH bastion needs host, user, and password.",
    );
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

  /* #2412: the clear-password toggle (#1311 parity) — a blank field
     keeps the saved secret unless the toggle asks for its removal. */
  it("offers the Remove-the-saved-password toggle in edit mode", async () => {
    await openEditing(PG);
    const toggle = q<HTMLInputElement>('[data-testid="ncd-clear-password"]');
    expect(toggle.checked).toBe(false);
    expect(
      toggle.closest("label")?.textContent,
    ).toContain("Remove the saved password");
  });

  it("a blank edit without the toggle keeps the saved secret (#2412)", async () => {
    const wrapper = await openEditing(PG);
    q<HTMLButtonElement>("footer button:last-child").click(); // Save
    await flushPromises();
    const payload = wrapper.emitted("connectPostgres")?.[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(payload?.password).toBe("");
    expect(payload?.clearPassword).toBe(false);
  });

  it("an edit with the toggle clears the saved secret (#2412)", async () => {
    const wrapper = await openEditing(PG);
    q<HTMLInputElement>('[data-testid="ncd-clear-password"]').click();
    await flushPromises();
    q<HTMLButtonElement>("footer button:last-child").click(); // Save
    await flushPromises();
    const payload = wrapper.emitted("connectPostgres")?.[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(payload?.password).toBe("");
    expect(payload?.clearPassword).toBe(true);
  });

  it("the toggle also strips the saved secret from Test Connection (#2412)", async () => {
    vi.mocked(dbTestConnection).mockResolvedValue({ ok: true, latencyMs: 5 });
    await openEditing(PG);
    q<HTMLInputElement>('[data-testid="ncd-clear-password"]').click();
    await flushPromises();
    q<HTMLButtonElement>('[data-testid="ncd-pg-test"]').click();
    await flushPromises();
    // No id → the probe resolves no keyring secret (useSavedPassword: false).
    expect(dbTestConnection).toHaveBeenCalledWith(
      expect.objectContaining({ driver: "postgres", password: null }),
    );
    const config = vi.mocked(dbTestConnection).mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(config.id).toBeUndefined();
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
