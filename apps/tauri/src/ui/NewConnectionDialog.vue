<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import { extRegistryScan } from "../api/extensions";
import { driverCatalog, type DriverCatalogEntry } from "../extensions/driverCatalog";
// Must not be named `open` — it would shadow the `open` prop/model in the
// template and make `v-if="open"` always truthy (Save connected, dialog stuck).
import { open as pickSqliteFile } from "@tauri-apps/plugin-dialog";
import {
  dbTestConnection,
  formatConnectionError,
  profilesBastionForm,
  type ConnectionTestConfig,
} from "../api/connection";
import {
  emptySshTunnelForm,
  sshFormIsValid,
  sshJumpHostIsValid,
  sshTunnelClose,
  sshTunnelOpen,
  toOpenRequest,
  type SshTunnelForm,
} from "../api/sshTunnel";
import type { LiveConnection } from "../stores/connections";
import QueryaButton from "./QueryaButton.vue";
import SshTunnelSection from "./SshTunnelSection.vue";
import ConnectionTestBanner from "./ConnectionTestBanner.vue";
import { QueryaIcon } from "./icons";

/// #2103: the edit-mode fields — present only when the dialog was opened
/// on an existing connection (`initial`). They ride the SAME connect
/// events as a create, so the store's one `profiles_connect_*` write path
/// updates profile + keyring secret in a single call (Flutter's
/// updateConnection equivalent). Absent = a fresh connection.
type EditFields = {
  id?: string;
  folderId?: string | null;
  /// #2101 follow-up: the edit form is host-mode — it never re-enters the
  /// from-URL URI, so an edit carries the explicit `""` clear marker
  /// (Flutter "do not resurrect a previous URI"). Absent = a create.
  connectionString?: string;
};

export type SqliteConnectPayload = EditFields & {
  driver: "sqlite";
  name: string;
  path: string;
  /** Read-only mode checkbox — persisted on the profile (audit C1). */
  readOnly?: boolean;
};

export type PostgresConnectPayload = EditFields & {
  driver: "postgresql";
  name: string;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /// #2412: the edit form's "Remove the saved password" toggle — with a
  /// blank field the save deletes the keyring secret instead of keeping
  /// it (Flutter removeSavedPassword); a typed password still wins.
  clearPassword?: boolean;
  ssh?: SshTunnelForm;
  /** Canonical TLS mode (#2020): prefer | require | verify-ca | verify-full | disable. */
  sslMode?: string;
};

export type MysqlConnectPayload = EditFields & {
  driver: "mysql";
  name: string;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /// #2412: the edit form's "Remove the saved password" toggle — with a
  /// blank field the save deletes the keyring secret instead of keeping
  /// it (Flutter removeSavedPassword); a typed password still wins.
  clearPassword?: boolean;
  ssh?: SshTunnelForm;
  /** Canonical TLS mode (#2020): prefer | require | verify-ca | verify-full | disable. */
  sslMode?: string;
};

export type RedisConnectPayload = EditFields & {
  driver: "redis";
  name: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  /// #2412: the edit form's "Remove the saved password" toggle — see
  /// PostgresConnectPayload.clearPassword.
  clearPassword?: boolean;
  ssh?: SshTunnelForm;
};

export type MongoConnectPayload = EditFields & {
  driver: "mongodb";
  name: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  /// #2412: the edit form's "Remove the saved password" toggle — see
  /// PostgresConnectPayload.clearPassword.
  clearPassword?: boolean;
  authSource: string;
  ssh?: SshTunnelForm;
};

/// #2395: the extension-driver connect payload — the minimal field set
/// the runtime's ensureConnected consumes.
export type ExtensionDriverConnectPayload = EditFields & {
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

type Category = "all" | "sql" | "nosql";

type DriverChoice = {
  /// A built-in driver id OR an extension-contributed driver id (#2395).
  id: string;
  label: string;
  category: "sql" | "nosql";
  /** Public URL under /drivers, or null → folder glyph */
  icon: string | null;
  /// #2395: the catalog entry when this choice is an extension driver.
  extension?: DriverCatalogEntry;
};

const DRIVERS: DriverChoice[] = [
  {
    id: "postgresql",
    label: "PostgreSQL",
    category: "sql",
    icon: "/drivers/postgresql_icon.png",
  },
  {
    id: "mysql",
    label: "MySQL",
    category: "sql",
    icon: "/drivers/mysql_icon.png",
  },
  {
    id: "sqlite",
    label: "SQLite",
    category: "sql",
    icon: null,
  },
  {
    id: "redis",
    label: "Redis",
    category: "nosql",
    icon: "/drivers/redis_icon.png",
  },
  {
    id: "mongodb",
    label: "MongoDB",
    category: "nosql",
    icon: "/drivers/mongodb_icon.png",
  },
];

const CATEGORY_ITEMS: { id: Category; label: string }[] = [
  { id: "all", label: "All databases" },
  { id: "sql", label: "SQL" },
  { id: "nosql", label: "NoSQL" },
];

/** Flutter: dialog owns dismiss via Navigator.pop — we mirror with v-model. */
const open = defineModel<boolean>("open", { required: true });

/* #2103: the connection being edited — non-null opens the dialog straight
   into the driver's form, prefilled (Flutter promptEditConnection: the
   create and the edit forms are ONE form; only the write path differs).
   Type-only import — the dialog gains no runtime dependency on the store. */
const props = defineProps<{
  initial?: LiveConnection | null;
}>();

const editMode = computed(() => props.initial != null);
/** Header verb — "New PostgreSQL Connection" ↔ "Edit PostgreSQL Connection". */
const titleVerb = computed(() => (editMode.value ? "Edit" : "New"));

/** #2103: the edit-mode fields ride the same connect event — the id makes
 * `profiles_connect_*` update the existing profile instead of creating. */
function editFields(): EditFields {
  const c = props.initial;
  // The `""` clears the persisted URI on a host-mode edit — the form has
  // no URI field to re-enter it with (#2101 follow-up).
  return c
    ? { id: c.id, folderId: c.folderId ?? null, connectionString: "" }
    : {};
}

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => open.value, overlayRef, undefined, () => {
  // #2103: an edit has no pick step to retreat to — Escape closes.
  if (step.value !== "pick" && !editMode.value) goBack();
  else dismiss();
});
const emit = defineEmits<{
  connectSqlite: [payload: SqliteConnectPayload];
  /// #2395: an extension-driver connection — the app saves the profile
  /// (driver id + extension id + options) and starts the session.
  connectDriver: [payload: ExtensionDriverConnectPayload];
  connectPostgres: [payload: PostgresConnectPayload];
  connectMysql: [payload: MysqlConnectPayload];
  connectRedis: [payload: RedisConnectPayload];
  connectMongo: [payload: MongoConnectPayload];
}>();

function dismiss() {
  open.value = false;
}

type Step =
  | "pick"
  | "sqlite"
  | "postgres"
  | "mysql"
  | "redis"
  | "mongo"
  | "extension";

const step = ref<Step>("pick");
const category = ref<Category>("all");
const search = ref("");
const selectedId = ref<string | null>(null);
const searchEl = ref<HTMLInputElement | null>(null);
const nameEl = ref<HTMLInputElement | null>(null);

const name = ref("");
const path = ref("");
const readOnly = ref(false);
const host = ref("localhost");
const port = ref("5432");
const database = ref("querya");
const user = ref("querya");
const password = ref("querya");
/* #2412: "Remove the saved password" (#1311 parity) — a blank field
   keeps the saved secret unless this is ticked, in which case the
   edit-save deletes it from the keyring. Edit-only affordance. */
const removeSavedPassword = ref(false);
/** Canonical TLS mode for server drivers (#2020). */
const sslMode = ref("prefer");
const authSource = ref("admin");
/// #2395: the driver options' safeMode — the options bag the runtime
/// lifts out of driver_options on db.connect.
const safeMode = ref(false);
const ssh = ref<SshTunnelForm>(emptySshTunnelForm());
const error = ref<string | null>(null);

/* #2101: the Test Connection feedback — the banner shows the success
   line WITH the round-trip latency or the driver's error text (the
   Flutter forms' `_testResult` surface). One form shows at a time, so
   the state is dialog-scoped; step changes clear it. */
const testing = ref(false);
const testResult = ref<{ ok: boolean; message: string } | null>(null);

const canTestSqlite = computed(() => path.value.trim().length > 0);

const canTestPostgres = computed(() => {
  const p = Number(port.value);
  return (
    host.value.trim().length > 0 &&
    database.value.trim().length > 0 &&
    user.value.trim().length > 0 &&
    Number.isFinite(p) &&
    p > 0 &&
    p <= 65535
  );
});
const canTestMysql = canTestPostgres;

const canTestRedis = computed(() => {
  const p = Number(port.value);
  return (
    host.value.trim().length > 0 && Number.isFinite(p) && p > 0 && p <= 65535
  );
});

const canTestMongo = computed(() => {
  const p = Number(port.value);
  return (
    host.value.trim().length > 0 &&
    database.value.trim().length > 0 &&
    Number.isFinite(p) &&
    p > 0 &&
    p <= 65535
  );
});

/**
 * The ephemeral round trip behind the button — a valid SSH bastion
 * carries the probe through its local forward (the Flutter forms pass
 * `sshConfig` into `testConnection`), and the tunnel closes again
 * afterwards; the registry's live sessions stay untouched. `viaSsh: false`
 * dials direct — the sqlite form has no bastion, and a leftover enabled
 * form from a previous driver must not open a pointless tunnel.
 */
async function runTest(
  buildConfig: (host: string, port: number) => ConnectionTestConfig,
  opts?: { viaSsh?: boolean },
): Promise<void> {
  testResult.value = null;
  testing.value = true;
  let tunnelId: string | null = null;
  try {
    let targetHost = host.value.trim();
    let targetPort = Number(port.value);
    if (
      opts?.viaSsh !== false &&
      ssh.value.enabled &&
      sshFormIsValid(ssh.value)
    ) {
      const info = await sshTunnelOpen(
        toOpenRequest(ssh.value, targetHost, targetPort),
      );
      tunnelId = info.id;
      targetHost = info.localHost;
      targetPort = info.localPort;
    }
    const outcome = await dbTestConnection(
      buildConfig(targetHost, targetPort),
    );
    testResult.value = outcome.ok
      ? {
          ok: true,
          message: `Connection successful · ${outcome.latencyMs} ms`,
        }
      : { ok: false, message: outcome.error };
  } catch (err) {
    testResult.value = { ok: false, message: formatConnectionError(err) };
  } finally {
    if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
    testing.value = false;
  }
}

/* #2103: an edit's blank password field means "the saved one" — the
   config carries the row id so the backend resolves the keyring secret
   before the probe (Flutter secretsForConnectionTest parity). A create
   carries nothing. */
function testIdFields(): { id?: string } {
  // #2412: with the clear toggle ticked the probe runs WITHOUT the
  // saved secret (Flutter useSavedPassword: !_removeSavedPassword) —
  // the id only rides for the keyring resolution.
  if (!props.initial || removeSavedPassword.value) return {};
  return { id: props.initial.id };
}

function testSqlite() {
  error.value = null;
  void runTest(
    () => ({
      driver: "sqlite",
      path: path.value.trim(),
      read_only: readOnly.value,
    }),
    { viaSsh: false },
  );
}

function testPostgres() {
  error.value = null;
  void runTest((h, p) => ({
    driver: "postgres",
    host: h,
    port: p,
    database: database.value.trim(),
    user: user.value.trim(),
    password: password.value || null,
    ssl_mode: sslMode.value,
    ...testIdFields(),
  }));
}

function testMysql() {
  error.value = null;
  void runTest((h, p) => ({
    driver: "mysql",
    host: h,
    port: p,
    database: database.value.trim(),
    user: user.value.trim(),
    password: password.value || null,
    ssl_mode: sslMode.value,
    ...testIdFields(),
  }));
}

function testRedis() {
  error.value = null;
  void runTest((h, p) => {
    // The db index rides the form's own gate (#2238); an unparsable one
    // falls back to the probe's default db rather than blocking the test.
    const dbN = Number(database.value.trim() || "0");
    return {
      driver: "redis",
      host: h,
      port: p,
      password: password.value || null,
      username: user.value.trim() || null,
      db: Number.isInteger(dbN) && dbN >= 0 && dbN <= 255 ? dbN : 0,
      ...testIdFields(),
    };
  });
}

function testMongo() {
  error.value = null;
  void runTest((h, p) => ({
    driver: "mongo",
    host: h,
    port: p,
    database: database.value.trim(),
    username: user.value.trim() || null,
    password: password.value || null,
    auth_source: authSource.value.trim() || "admin",
    ...testIdFields(),
  }));
}

/// #2395: the scan-resolved extension drivers — the catalog module is
/// the SAME source the runtime's resolve_driver uses. Extension drivers
/// list under "sql": they are database drivers, and the filter vocabulary
/// (all/sql/nosql) has no driver-kind axis of its own.
const extensionDrivers = ref<DriverChoice[]>([]);

async function loadExtensionDrivers() {
  try {
    const scan = await extRegistryScan();
    // The built-in ids own the grid keys — a colliding extension
    // driver would double the key and the selection (#2395 review).
    const builtInIds = new Set(DRIVERS.map((d) => d.id));
    extensionDrivers.value = driverCatalog(scan, builtInIds).map((entry) => ({
      id: entry.driverId,
      label: entry.displayName,
      category: "sql" as const,
      icon: null,
      extension: entry,
    }));
  } catch {
    extensionDrivers.value = [];
  }
}

const allDriverChoices = computed(() => [
  ...DRIVERS,
  ...extensionDrivers.value,
]);

const categoryDrivers = computed(() => {
  if (category.value === "all") return allDriverChoices.value;
  return allDriverChoices.value.filter((d) => d.category === category.value);
});

const filteredDrivers = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return categoryDrivers.value;
  return categoryDrivers.value.filter((d) =>
    d.label.toLowerCase().includes(q),
  );
});

const selected = computed(
  () =>
    allDriverChoices.value.find((d) => d.id === selectedId.value) ?? null,
);

/// #2395: the display name of the selected choice — the extension's
/// display name when it is a driver.
const selectedLabel = computed(
  () => selected.value?.extension?.displayName ?? selected.value?.label ?? "",
);

const canNext = computed(() => selected.value != null);

const canSaveSqlite = computed(
  () => name.value.trim().length > 0 && path.value.trim().length > 0,
);

const canSavePostgres = computed(() => {
  const p = Number(port.value);
  return (
    name.value.trim().length > 0 &&
    host.value.trim().length > 0 &&
    database.value.trim().length > 0 &&
    user.value.trim().length > 0 &&
    Number.isFinite(p) &&
    p > 0 &&
    p <= 65535
  );
});

const canSaveMysql = canSavePostgres;

const canSaveRedis = computed(() => {
  const p = Number(port.value);
  const dbN = Number(database.value.trim() || "0");
  return (
    name.value.trim().length > 0 &&
    host.value.trim().length > 0 &&
    Number.isFinite(p) &&
    p > 0 &&
    p <= 65535 &&
    Number.isInteger(dbN) &&
    dbN >= 0 &&
    dbN <= 255
  );
});

/// #2395: the extension-driver save gate — name, host, user and a valid
/// port (database and password are optional; the runtime defaults the
/// database to "default").
const canSaveExtension = computed(() => {
  const p = Number(port.value);
  return (
    name.value.trim().length > 0 &&
    host.value.trim().length > 0 &&
    user.value.trim().length > 0 &&
    Number.isFinite(p) &&
    p > 0 &&
    p <= 65535
  );
});

const canSaveMongo = computed(() => {
  const p = Number(port.value);
  return (
    name.value.trim().length > 0 &&
    host.value.trim().length > 0 &&
    database.value.trim().length > 0 &&
    Number.isFinite(p) &&
    p > 0 &&
    p <= 65535
  );
});

function reset() {
  step.value = "pick";
  category.value = "all";
  search.value = "";
  selectedId.value = null;
  name.value = "";
  path.value = "";
  readOnly.value = false;
  host.value = "localhost";
  port.value = "5432";
  database.value = "querya";
  user.value = "querya";
  password.value = "querya";
  removeSavedPassword.value = false;
  sslMode.value = "prefer";
  authSource.value = "admin";
  ssh.value = emptySshTunnelForm();
  safeMode.value = false;
  error.value = null;
  testing.value = false;
  testResult.value = null;
}

function sshPayload(): SshTunnelForm | undefined {
  if (ssh.value.enabled) return { ...ssh.value };
  /* #2103: an edit must persist an explicit "SSH off" — undefined would
     let the connect command's ssh_enabled tri-state keep the persisted
     `true` and the toggle would never stick. A create keeps the old
     contract (undefined = the fresh profile's default false). */
  return props.initial ? { ...ssh.value, enabled: false } : undefined;
}

function requireSshValid(): boolean {
  if (sshFormIsValid(ssh.value)) return true;
  error.value = ssh.value.jumpHosts.some((hop) => !sshJumpHostIsValid(hop))
    ? "Every jump host needs host, user, and a password or key path."
    : ssh.value.authType === "privateKey"
      ? "SSH bastion needs host, user, and a private key path."
      : ssh.value.authType === "agent"
        ? "SSH bastion needs host and user (agent auth)."
        : "SSH bastion needs host, user, and password.";
  return false;
}

/* #2103: the edit prefill — the same form as a create, loaded from the
   live row (the profile's non-secret half). Secrets never render: the
   password field opens BLANK and a blank submit keeps the saved one
   (Flutter mergeSecretsForConnectionUpdate); the SSH form rehydrates
   through `profiles_bastion_form`, whose payload carries the keyring
   secret back (#2150). */
/// The persisted options bag's safeMode flag — the edit prefill's only
/// knob read from it (#2448).
function readSafeMode(raw?: string | null): boolean {
  if (!raw) return false;
  try {
    return (JSON.parse(raw) as { safeMode?: unknown }).safeMode === true;
  } catch {
    return false;
  }
}

async function prefillEdit(conn: LiveConnection) {
  reset();
  name.value = conn.name;
  password.value = "";
  error.value = null;
  // #2448: the extension-driver row — re-open the extension step with the
  // saved row. The catalog resolves the driver card to re-select; a row
  // whose extension is gone degrades to the pick step (the name rides).
  if ("extensionId" in conn) {
    await loadExtensionDrivers();
    host.value = conn.host;
    port.value = String(conn.port);
    database.value = conn.database;
    user.value = conn.user;
    safeMode.value = readSafeMode(conn.driverOptions);
    const match = extensionDrivers.value.find(
      (d) => d.extension?.driverId === conn.driver,
    );
    if (match) {
      selectedId.value = match.id;
      step.value = "extension";
    }
  } else {
    switch (conn.driver) {
      case "sqlite":
        step.value = "sqlite";
        path.value = conn.path;
        readOnly.value = conn.readOnly === true;
        break;
      case "postgres":
      case "mysql":
        step.value = conn.driver === "postgres" ? "postgres" : "mysql";
        host.value = conn.host;
        port.value = String(conn.port);
        database.value = conn.database;
        user.value = conn.user;
        sslMode.value = conn.sslMode ?? "prefer";
        break;
      case "redis":
        step.value = "redis";
        host.value = conn.host;
        port.value = String(conn.port);
        database.value = String(conn.database);
        user.value = conn.user ?? "";
        break;
      case "mongo":
        step.value = "mongo";
        host.value = conn.host;
        port.value = String(conn.port);
        database.value = conn.database;
        user.value = conn.user ?? "";
        // authSource is not a profile column (#2396 kept it out of the
        // wire) — the form's canonical default, as ensureConnected dials.
        authSource.value = "admin";
        break;
    }
  }
  if (conn.sshEnabled === true) {
    try {
      const form = await profilesBastionForm(conn.id);
      if (form) ssh.value = { ...form, enabled: true };
    } catch {
      /* The reconstruction failed — an EMPTY ENABLED form: the save gate
         (requireSshValid) blocks until the bastion is re-entered, and
         the explicit form keeps the persisted ssh_enabled true instead
         of silently dropping it (#2103 review). */
      ssh.value = { ...emptySshTunnelForm(), enabled: true };
    }
  }
  await nextTick();
  nameEl.value?.focus();
}

watch(open, async (v) => {
  if (!v) return;
  const initial = props.initial;
  if (initial) {
    await prefillEdit(initial);
    return;
  }
  reset();
  void loadExtensionDrivers();
  await nextTick();
  searchEl.value?.focus();
});

watch([category, search], () => {
  if (
    selectedId.value &&
    !filteredDrivers.value.some((d) => d.id === selectedId.value)
  ) {
    selectedId.value = null;
  }
});

function selectDriver(id: string) {
  selectedId.value = id;
}

function onCategoryChange(v: string) {
  category.value = (v as Category) || "all";
}

function onTypeChange(v: string) {
  selectedId.value = v || null;
}

/* C0: every field the driver cares about resets to its canonical value on
   driver selection — visiting MySQL then PostgreSQL no longer leaves
   root / mysql / empty password behind. */
function applyDriverDefaults(id: string) {
  // #2395: an extension driver — the contribution's default port when it
  // declares one, the runtime's "default" database, and an empty password.
  const extension = selected.value?.extension;
  if (extension) {
    // No declared default port: CLEAR it — retaining the previous
    // driver's port would silently prefill 5432 under a driver that
    // never asked for it (#2395 review). canSaveExtension gates on a
    // valid port, so the user enters one.
    port.value =
      extension.defaultPort != null ? String(extension.defaultPort) : "";
    database.value = "default";
    user.value = "default";
    password.value = "";
    return;
  }
  if (id === "postgresql") {
    port.value = "5432";
    database.value = "querya";
    user.value = "querya";
    password.value = "querya";
    sslMode.value = "prefer";
  } else if (id === "mysql") {
    port.value = "3306";
    database.value = "mysql";
    user.value = "root";
    password.value = "";
    sslMode.value = "prefer";
  } else if (id === "redis") {
    port.value = "6379";
    database.value = "0";
    user.value = "";
    password.value = "";
  } else if (id === "mongodb") {
    port.value = "27017";
    database.value = "querya";
    user.value = "querya";
    password.value = "querya";
    authSource.value = "admin";
  }
}

function goNext() {
  const choice = selected.value;
  if (!choice) return;
  error.value = null;
  // #2101: a form's test banner never rides into the next one.
  testResult.value = null;
  applyDriverDefaults(choice.id);
  if (choice.extension) {
    step.value = "extension";
    void nextTick(() => nameEl.value?.focus());
    return;
  }
  if (choice.id === "sqlite") {
    step.value = "sqlite";
    void nextTick(() => nameEl.value?.focus());
    return;
  }
  if (choice.id === "postgresql") {
    step.value = "postgres";
    if (!name.value.trim()) name.value = "querya";
    void nextTick(() => nameEl.value?.focus());
    return;
  }
  if (choice.id === "mysql") {
    step.value = "mysql";
    if (!name.value.trim()) name.value = "mysql";
    void nextTick(() => nameEl.value?.focus());
    return;
  }
  if (choice.id === "redis") {
    step.value = "redis";
    if (!name.value.trim()) name.value = "redis";
    host.value = host.value.trim() || "127.0.0.1";
    void nextTick(() => nameEl.value?.focus());
    return;
  }
  if (choice.id === "mongodb") {
    step.value = "mongo";
    if (!name.value.trim()) name.value = "mongo";
    host.value = host.value.trim() || "127.0.0.1";
    void nextTick(() => nameEl.value?.focus());
    return;
  }
}

function goBack() {
  error.value = null;
  testResult.value = null;
  step.value = "pick";
  // C5: Back returns focus to the driver card the user picked.
  void nextTick(() => {
    const id = selectedId.value ?? filteredDrivers.value[0]?.id;
    gridEl.value
      ?.querySelector<HTMLElement>(
        `[data-driver-id="${CSS.escape(id ?? "")}"]`,
      )
      ?.focus();
  });
}

async function browseSqlite() {
  try {
    const selectedPath = await pickSqliteFile({
      multiple: false,
      directory: false,
      title: "Select SQLite database",
      filters: [
        { name: "SQLite", extensions: ["db", "sqlite", "sqlite3", "db3"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (!selectedPath || Array.isArray(selectedPath)) return;
    path.value = selectedPath;
    if (!name.value.trim()) {
      const base = selectedPath.split(/[/\\]/).pop() ?? selectedPath;
      name.value = base.replace(/\.(db|sqlite3?|db3)$/i, "") || base;
    }
  } catch (err) {
    const formatted = formatConnectionError(err);
    if (formatted.includes("cancel")) return;
    error.value = formatted;
  }
}

function submitSqlite() {
  error.value = null;
  const p = path.value.trim();
  const n = name.value.trim();
  if (!n) {
    error.value = "Connection name is required.";
    return;
  }
  if (!p) {
    error.value = "Database file path is required.";
    return;
  }
  // Flutter sqlite form: Navigator.pop after accept — dismiss first, then save.
  dismiss();
  emit("connectSqlite", {
    driver: "sqlite",
    name: n,
    path: p,
    readOnly: readOnly.value,
    ...editFields(),
  });
}

function submitPostgres() {
  error.value = null;
  const n = name.value.trim();
  const h = host.value.trim();
  const db = database.value.trim();
  const u = user.value.trim();
  const p = Number(port.value);
  if (!n) {
    error.value = "Connection name is required.";
    return;
  }
  if (!h || !db || !u || !Number.isFinite(p) || p <= 0 || p > 65535) {
    error.value = "Host, port, database, and user are required.";
    return;
  }
  if (!requireSshValid()) return;
  dismiss();
  emit("connectPostgres", {
    driver: "postgresql",
    name: n,
    host: h,
    port: p,
    database: db,
    user: u,
    password: password.value,
    clearPassword: removeSavedPassword.value,
    ssh: sshPayload(),
    sslMode: sslMode.value,
    ...editFields(),
  });
}

function submitRedis() {
  error.value = null;
  const n = name.value.trim();
  const h = host.value.trim();
  const p = Number(port.value);
  const db = database.value.trim() || "0";
  // C10: the field advertises 0–255; enforce it before the invoke and
  // emit the canonical integer, not the raw string (#2238 review).
  const dbN = Number(db);
  if (!Number.isInteger(dbN) || dbN < 0 || dbN > 255) {
    error.value = "Redis database must be an integer between 0 and 255.";
    return;
  }
  const dbOut = String(dbN);
  if (!n) {
    error.value = "Connection name is required.";
    return;
  }
  if (!h || !Number.isFinite(p) || p <= 0 || p > 65535) {
    error.value = "Host and port are required.";
    return;
  }
  if (!requireSshValid()) return;
  dismiss();
  emit("connectRedis", {
    driver: "redis",
    name: n,
    host: h,
    port: p,
    database: dbOut,
    username: user.value.trim(),
    password: password.value,
    clearPassword: removeSavedPassword.value,
    ssh: sshPayload(),
    ...editFields(),
  });
}

function submitExtension() {
  const choice = selected.value;
  if (!choice?.extension) return;
  error.value = null;
  const n = name.value.trim();
  const h = host.value.trim();
  const u = user.value.trim();
  const p = Number(port.value);
  if (!n) {
    error.value = "Connection name is required.";
    return;
  }
  if (!h || !u || !Number.isFinite(p) || p <= 0 || p > 65535) {
    error.value = "Host, port, and user are required.";
    return;
  }
  dismiss();
  emit("connectDriver", {
    driverId: choice.extension.driverId,
    extensionId: choice.extension.extensionId,
    name: n,
    host: h,
    port: p,
    database: database.value.trim() || "default",
    user: u,
    password: password.value,
    safeMode: safeMode.value,
    ...editFields(),
  });
}

function submitMongo() {
  error.value = null;
  const n = name.value.trim();
  const h = host.value.trim();
  const db = database.value.trim();
  const p = Number(port.value);
  if (!n) {
    error.value = "Connection name is required.";
    return;
  }
  if (!h || !db || !Number.isFinite(p) || p <= 0 || p > 65535) {
    error.value = "Host, port and database are required.";
    return;
  }
  if (!requireSshValid()) return;
  dismiss();
  emit("connectMongo", {
    driver: "mongodb",
    name: n,
    host: h,
    port: p,
    database: db,
    username: user.value.trim(),
    password: password.value,
    clearPassword: removeSavedPassword.value,
    authSource: authSource.value.trim() || "admin",
    ssh: sshPayload(),
    ...editFields(),
  });
}

function submitMysql() {
  error.value = null;
  const n = name.value.trim();
  const h = host.value.trim();
  const db = database.value.trim();
  const u = user.value.trim();
  const p = Number(port.value);
  if (!n) {
    error.value = "Connection name is required.";
    return;
  }
  if (!h || !db || !u || !Number.isFinite(p) || p <= 0 || p > 65535) {
    error.value = "Host, port, database and user are required.";
    return;
  }
  if (!requireSshValid()) return;
  dismiss();
  emit("connectMysql", {
    driver: "mysql",
    name: n,
    host: h,
    port: p,
    database: db,
    user: u,
    password: password.value,
    clearPassword: removeSavedPassword.value,
    ssh: sshPayload(),
    sslMode: sslMode.value,
    ...editFields(),
  });
}


const gridEl = ref<HTMLElement | null>(null);

/** C11: roving tabindex — the listbox is one Tab stop on the selected
 * (or first) card; arrows walk the rest. */
function cardTabIndex(id: string): number {
  const focusable = selectedId.value ?? filteredDrivers.value[0]?.id;
  return id === focusable ? 0 : -1;
}

function onGridKey(e: KeyboardEvent) {
  const cards = Array.from(
    gridEl.value?.querySelectorAll<HTMLElement>("[data-driver-id]") ?? [],
  );
  if (!cards.length) return;
  const active = document.activeElement as HTMLElement | null;
  const idx = active ? cards.indexOf(active) : -1;
  let next: number | null = null;
  if (e.key === "ArrowDown" || e.key === "ArrowRight") {
    next = (idx + 1) % cards.length;
  } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
    next = (idx - 1 + cards.length) % cards.length;
  } else if (e.key === "Home") {
    next = 0;
  } else if (e.key === "End") {
    next = cards.length - 1;
  }
  if (next === null) return;
  e.preventDefault();
  cards[next]!.focus();
}

function onKey(e: KeyboardEvent) {
  if (!open.value) return;
  if (e.key === "Enter") {
    // Enter confirms the step — bare or with Ctrl/Cmd. A focused
    // button/link/select already handles Enter natively; firing the
    // primary action too would double-run it (#2140).
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, select")) return;
    e.preventDefault();
    if (step.value === "pick" && canNext.value) goNext();
    else if (step.value === "sqlite" && canSaveSqlite.value) submitSqlite();
    else if (step.value === "postgres" && canSavePostgres.value)
      submitPostgres();
    else if (step.value === "mysql" && canSaveMysql.value) submitMysql();
    else if (step.value === "redis" && canSaveRedis.value) submitRedis();
    else if (step.value === "mongo" && canSaveMongo.value) submitMongo();
    else if (step.value === "extension" && canSaveExtension.value)
      submitExtension();
  }
}

/* C12: attach on mount — the watcher form missed a dialog that was
   already open when it ran; onKey guards on `open` itself. */
onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => window.removeEventListener("keydown", onKey, true));
</script>

<template>
  <Transition name="q-overlay">
  <!-- Teleport outside #app zoom so backdrop-filter (bokeh) can sample the UI. -->
  <Teleport to="body">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="new-connection-dialog"
    @click.self="dismiss"
  >
    <!-- Step 1: Select your database (Flutter parity) -->
    <div
      v-if="step === 'pick'"
      class="dialog pick q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ncd-title"
    >
      <header class="hdr">
        <h2 id="ncd-title">Select your database</h2>
        <p class="sub">
          Create new database connection. Find your database driver in the list
          below.
        </p>
        <label class="search">
          <QueryaIcon class="search-ico" name="search" :size="14" />
          <input
            ref="searchEl"
            v-model="search"
            type="search"
            placeholder="Search databases…"
            autocomplete="off"
            spellcheck="false"
          />
        </label>
        <div class="filters">
          <label class="filter">
            <span>Category</span>
            <select class="q-select" :value="category" @change="onCategoryChange(($event.target as HTMLSelectElement).value)">
              <option
                v-for="c in CATEGORY_ITEMS"
                :key="c.id"
                :value="c.id"
              >
                {{ c.label }}
              </option>
            </select>
          </label>
          <label class="filter">
            <span>Database type</span>
            <select
              class="q-select"
              :value="selectedId ?? ''"
              :disabled="filteredDrivers.length === 0"
              @change="onTypeChange(($event.target as HTMLSelectElement).value)"
            >
              <option value="" disabled>
                {{
                  filteredDrivers.length === 0
                    ? "No matches"
                    : "Select database…"
                }}
              </option>
              <option
                v-for="d in filteredDrivers"
                :key="d.id"
                :value="d.id"
              >
                {{ d.label }}
              </option>
            </select>
          </label>
        </div>
      </header>

      <div class="grid-wrap">
        <p v-if="filteredDrivers.length === 0" class="empty">
          No databases match your search.
        </p>
        <div
          v-else
          ref="gridEl"
          class="grid"
          role="listbox"
          aria-label="Database types"
          @keydown="onGridKey"
        >
          <button
            v-for="d in filteredDrivers"
            :key="d.id"
            type="button"
            role="option"
            class="card"
            :class="{ on: selectedId === d.id }"
            :aria-selected="selectedId === d.id"
            :data-driver-id="d.id"
            :tabindex="cardTabIndex(d.id)"
            @click="selectDriver(d.id)"
            @dblclick="selectDriver(d.id); goNext()"
          >
            <span class="card-icon">
              <img
                v-if="d.icon"
                :src="d.icon"
                :alt="d.label"
                width="52"
                height="52"
              />
              <span v-else class="glyph folder" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="48" height="48" fill="none">
                  <path
                    d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4.2c.4 0 .8.16 1.06.44L11.5 8H19a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5v-10Z"
                    stroke="currentColor"
                    stroke-width="1.6"
                    fill="color-mix(in srgb, var(--q-primary) 18%, transparent)"
                  />
                </svg>
              </span>
            </span>
            <span class="card-label">{{ d.label }}</span>
          </button>
        </div>
      </div>

      <footer>
        <QueryaButton variant="ghost" size="lg" @click="dismiss">
          Cancel
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          :disabled="!canNext"
          @click="goNext"
        >
          Next
        </QueryaButton>
      </footer>
    </div>

    <!-- Step 2a: SQLite form -->
    <div
      v-else-if="step === 'sqlite'"
      class="dialog form q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ncd-sqlite-title"
    >
      <header class="hdr form-hdr">
        <h2 id="ncd-sqlite-title">{{ titleVerb }} SQLite Connection</h2>
        <p class="sub">Connect to a local SQLite database file.</p>
      </header>

      <div class="body">
        <label class="field">
          <span>Connection name</span>
          <input
            ref="nameEl"
            v-model="name"
            type="text"
            placeholder="e.g. Local Cache"
            maxlength="120"
          />
        </label>
        <label class="field">
          <span>Database file path</span>
          <div class="path-row">
            <input
              v-model="path"
              type="text"
              placeholder="/path/to/database.db"
              spellcheck="false"
            />
            <QueryaButton variant="secondary" size="lg" @click="browseSqlite">
              Browse…
            </QueryaButton>
          </div>
        </label>
        <label class="switch">
          <input v-model="readOnly" type="checkbox" />
          <span>Read-only mode</span>
        </label>
        <ConnectionTestBanner :result="testResult" />
        <p v-if="error" class="err">{{ error }}</p>
      </div>

      <footer>
        <!-- #2103: an edit has no driver-picker step to retreat to. -->
        <QueryaButton v-if="!editMode" variant="ghost" size="lg" @click="goBack">
          Back
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="lg"
          :disabled="!canTestSqlite || testing"
          :loading="testing"
          data-testid="ncd-sqlite-test"
          @click="testSqlite"
        >
          Test Connection
        </QueryaButton>
        <QueryaButton variant="ghost" size="lg" @click="dismiss">
          Cancel
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          :disabled="!canSaveSqlite"
          @click="submitSqlite"
        >
          Save
        </QueryaButton>
      </footer>
    </div>

    <!-- Step 2b: PostgreSQL form -->
    <div
      v-else-if="step === 'postgres'"
      class="dialog form q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ncd-pg-title"
    >
      <header class="hdr form-hdr">
        <h2 id="ncd-pg-title">{{ titleVerb }} PostgreSQL Connection</h2>
        <p class="sub">Connect to a PostgreSQL server.</p>
      </header>

      <div class="body">
        <label class="field">
          <span>Connection name</span>
          <input
            ref="nameEl"
            v-model="name"
            type="text"
            placeholder="e.g. Local Postgres"
            maxlength="120"
          />
        </label>
        <div class="row2">
          <label class="field grow">
            <span>Host</span>
            <input v-model="host" type="text" spellcheck="false" />
          </label>
          <label class="field port">
            <span>Port</span>
            <input v-model="port" type="number" min="1" max="65535" />
          </label>
        </div>
        <label class="field">
          <span>Database</span>
          <input v-model="database" type="text" spellcheck="false" />
        </label>
        <label class="field">
          <span>User</span>
          <input v-model="user" type="text" spellcheck="false" autocomplete="username" />
        </label>
        <label class="field">
          <span>Password</span>
          <input
            v-model="password"
            type="password"
            autocomplete="current-password"
          />
        </label>
        <p class="hint-inline">
          Password is stored in the OS keyring (not in the profile database).
        </p>
        <!-- #2103: the edit form never renders the stored secret — a blank
             submit keeps it (Flutter mergeSecretsForConnectionUpdate). -->
        <p v-if="editMode" class="hint-inline">
          Leave the password blank to keep the saved one.
        </p>
        <!-- #2412: an explicit clear deletes the saved secret
             (Flutter RemoveSavedPasswordOption, #1311). -->
        <label v-if="editMode" class="switch">
          <input
            v-model="removeSavedPassword"
            type="checkbox"
            data-testid="ncd-clear-password"
          />
          <span>Remove the saved password</span>
        </label>
        <label class="field">
          <span>SSL mode</span>
          <select v-model="sslMode" class="q-select" data-testid="ssl-mode">
            <option value="prefer">Prefer — TLS when the server offers it, plaintext otherwise</option>
            <option value="require">Require — encrypt; does not verify the certificate</option>
            <option value="verify-ca">Verify CA — encrypt and verify the CA chain</option>
            <option value="verify-full">Verify full — verify CA and the server hostname</option>
            <option value="disable">Disable — plaintext</option>
          </select>
        </label>
        <p class="hint-inline">
          Verify modes trust the platform CA store; a per-connection CA file
          arrives with the certificate work.
        </p>
        <SshTunnelSection v-model="ssh" :target-host="host" :target-port="port" />
        <ConnectionTestBanner :result="testResult" />
        <p v-if="error" class="err">{{ error }}</p>
      </div>

      <footer>
        <!-- #2103: an edit has no driver-picker step to retreat to. -->
        <QueryaButton v-if="!editMode" variant="ghost" size="lg" @click="goBack">
          Back
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="lg"
          :disabled="!canTestPostgres || testing"
          :loading="testing"
          data-testid="ncd-pg-test"
          @click="testPostgres"
        >
          Test Connection
        </QueryaButton>
        <QueryaButton variant="ghost" size="lg" @click="dismiss">
          Cancel
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          :disabled="!canSavePostgres"
          @click="submitPostgres"
        >
          Save
        </QueryaButton>
      </footer>
    </div>

    <!-- Step 2c: MySQL form -->
    <div
      v-else-if="step === 'mysql'"
      class="dialog form q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ncd-mysql-title"
      data-testid="mysql-connect-form"
    >
      <header class="hdr form-hdr">
        <h2 id="ncd-mysql-title">{{ titleVerb }} MySQL Connection</h2>
        <p class="sub">Connect to a MySQL / MariaDB server.</p>
      </header>

      <div class="body">
        <label class="field">
          <span>Connection name</span>
          <input
            ref="nameEl"
            v-model="name"
            type="text"
            placeholder="e.g. Local MySQL"
            maxlength="120"
          />
        </label>
        <div class="row2">
          <label class="field grow">
            <span>Host</span>
            <input v-model="host" type="text" spellcheck="false" />
          </label>
          <label class="field port">
            <span>Port</span>
            <input v-model="port" type="number" min="1" max="65535" />
          </label>
        </div>
        <label class="field">
          <span>Database</span>
          <input v-model="database" type="text" spellcheck="false" />
        </label>
        <label class="field">
          <span>User</span>
          <input v-model="user" type="text" spellcheck="false" autocomplete="username" />
        </label>
        <label class="field">
          <span>Password</span>
          <input
            v-model="password"
            type="password"
            autocomplete="current-password"
          />
        </label>
        <p class="hint-inline">
          Password is stored in the OS keyring (not in the profile database).
        </p>
        <!-- #2103: the edit form never renders the stored secret — a blank
             submit keeps it (Flutter mergeSecretsForConnectionUpdate). -->
        <p v-if="editMode" class="hint-inline">
          Leave the password blank to keep the saved one.
        </p>
        <!-- #2412: an explicit clear deletes the saved secret
             (Flutter RemoveSavedPasswordOption, #1311). -->
        <label v-if="editMode" class="switch">
          <input
            v-model="removeSavedPassword"
            type="checkbox"
            data-testid="ncd-clear-password"
          />
          <span>Remove the saved password</span>
        </label>
        <label class="field">
          <span>SSL mode</span>
          <select v-model="sslMode" class="q-select" data-testid="ssl-mode">
            <option value="prefer">Prefer — TLS when the server offers it, plaintext otherwise</option>
            <option value="require">Require — encrypt; does not verify the certificate</option>
            <option value="verify-ca">Verify CA — encrypt and verify the CA chain</option>
            <option value="verify-full">Verify full — verify CA and the server hostname</option>
            <option value="disable">Disable — plaintext</option>
          </select>
        </label>
        <p class="hint-inline">
          Verify modes trust the platform CA store; a per-connection CA file
          arrives with the certificate work.
        </p>
        <SshTunnelSection v-model="ssh" :target-host="host" :target-port="port" />
        <ConnectionTestBanner :result="testResult" />
        <p v-if="error" class="err">{{ error }}</p>
      </div>

      <footer>
        <!-- #2103: an edit has no driver-picker step to retreat to. -->
        <QueryaButton v-if="!editMode" variant="ghost" size="lg" @click="goBack">
          Back
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="lg"
          :disabled="!canTestMysql || testing"
          :loading="testing"
          data-testid="ncd-mysql-test"
          @click="testMysql"
        >
          Test Connection
        </QueryaButton>
        <QueryaButton variant="ghost" size="lg" @click="dismiss">
          Cancel
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          :disabled="!canSaveMysql"
          @click="submitMysql"
        >
          Save
        </QueryaButton>
      </footer>
    </div>

    <!-- Step 2d: Redis -->
    <div
      v-else-if="step === 'redis'"
      class="dialog form q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ncd-redis-title"
    >
      <header class="hdr form-hdr">
        <h2 id="ncd-redis-title">{{ titleVerb }} Redis Connection</h2>
        <p class="sub">Connect to a Redis server (SCAN / GET / SET).</p>
      </header>
      <div class="body form-body">
        <label>
          Name
          <input ref="nameEl" v-model="name" type="text" autocomplete="off" />
        </label>
        <label>
          Host
          <input v-model="host" type="text" autocomplete="off" />
        </label>
        <label>
          Port
          <input v-model="port" type="number" min="1" max="65535" />
        </label>
        <label>
          Database
          <input v-model="database" type="number" min="0" max="255" />
        </label>
        <label>
          Username
          <input
            v-model="user"
            type="text"
            autocomplete="username"
            placeholder="optional (ACL)"
          />
        </label>
        <label>
          Password
          <input
            v-model="password"
            type="password"
            autocomplete="current-password"
            placeholder="optional"
          />
        </label>
        <!-- #2103: blank keeps the saved secret on an edit. -->
        <p v-if="editMode" class="hint-inline">
          Leave the password blank to keep the saved one.
        </p>
        <!-- #2412: an explicit clear deletes the saved secret
             (Flutter RemoveSavedPasswordOption, #1311). -->
        <label v-if="editMode" class="switch">
          <input
            v-model="removeSavedPassword"
            type="checkbox"
            data-testid="ncd-clear-password"
          />
          <span>Remove the saved password</span>
        </label>
        <SshTunnelSection v-model="ssh" :target-host="host" :target-port="port" />
        <ConnectionTestBanner :result="testResult" />
        <p v-if="error" class="err">{{ error }}</p>
      </div>
      <footer>
        <!-- #2103: an edit has no driver-picker step to retreat to. -->
        <QueryaButton v-if="!editMode" variant="ghost" size="lg" @click="goBack">
          Back
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="lg"
          :disabled="!canTestRedis || testing"
          :loading="testing"
          data-testid="ncd-redis-test"
          @click="testRedis"
        >
          Test Connection
        </QueryaButton>
        <QueryaButton variant="ghost" size="lg" @click="dismiss">
          Cancel
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          :disabled="!canSaveRedis"
          @click="submitRedis"
        >
          Save
        </QueryaButton>
      </footer>
    </div>

    <!-- Step 2e: MongoDB -->
    <div
      v-else-if="step === 'mongo'"
      class="dialog form q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ncd-mongo-title"
    >
      <header class="hdr form-hdr">
        <h2 id="ncd-mongo-title">{{ titleVerb }} MongoDB Connection</h2>
        <p class="sub">Connect to MongoDB (list collections + find).</p>
      </header>
      <div class="body form-body">
        <label>
          Name
          <input ref="nameEl" v-model="name" type="text" autocomplete="off" />
        </label>
        <label>
          Host
          <input v-model="host" type="text" autocomplete="off" />
        </label>
        <label>
          Port
          <input v-model="port" type="number" min="1" max="65535" />
        </label>
        <label>
          Database
          <input v-model="database" type="text" autocomplete="off" />
        </label>
        <label>
          Username
          <input
            v-model="user"
            type="text"
            autocomplete="username"
            placeholder="optional"
          />
        </label>
        <label>
          Password
          <input
            v-model="password"
            type="password"
            autocomplete="current-password"
            placeholder="optional"
          />
        </label>
        <!-- #2103: blank keeps the saved secret on an edit. -->
        <p v-if="editMode" class="hint-inline">
          Leave the password blank to keep the saved one.
        </p>
        <!-- #2412: an explicit clear deletes the saved secret
             (Flutter RemoveSavedPasswordOption, #1311). -->
        <label v-if="editMode" class="switch">
          <input
            v-model="removeSavedPassword"
            type="checkbox"
            data-testid="ncd-clear-password"
          />
          <span>Remove the saved password</span>
        </label>
        <label>
          Auth source
          <input v-model="authSource" type="text" autocomplete="off" />
        </label>
        <SshTunnelSection v-model="ssh" :target-host="host" :target-port="port" />
        <ConnectionTestBanner :result="testResult" />
        <p v-if="error" class="err">{{ error }}</p>
      </div>
      <footer>
        <!-- #2103: an edit has no driver-picker step to retreat to. -->
        <QueryaButton v-if="!editMode" variant="ghost" size="lg" @click="goBack">
          Back
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="lg"
          :disabled="!canTestMongo || testing"
          :loading="testing"
          data-testid="ncd-mongo-test"
          @click="testMongo"
        >
          Test Connection
        </QueryaButton>
        <QueryaButton variant="ghost" size="lg" @click="dismiss">
          Cancel
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          :disabled="!canSaveMongo"
          @click="submitMongo"
        >
          Save
        </QueryaButton>
      </footer>
    </div>

    <!-- Step 2f: extension driver form (#2395) — the minimal field set.
         The driver's connectionFormSchema renders when its SDUI form
         renderer lands (filed follow-up); until then the minimal set is
         the answer. -->
    <div
      v-else-if="step === 'extension'"
      class="dialog form q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ncd-ext-title"
      data-testid="ncd-extension-form"
    >
      <header class="hdr form-hdr">
        <h2 id="ncd-ext-title">{{ titleVerb }} {{ selectedLabel }} Connection</h2>
        <p class="sub">Connect to a {{ selectedLabel }} server.</p>
      </header>

      <div class="body">
        <label>
          Name
          <input ref="nameEl" v-model="name" type="text" autocomplete="off" data-testid="ncd-ext-name" />
        </label>
        <label>
          Host
          <input v-model="host" type="text" autocomplete="off" data-testid="ncd-ext-host" />
        </label>
        <label>
          Port
          <input v-model="port" type="number" min="1" max="65535" data-testid="ncd-ext-port" />
        </label>
        <label>
          User
          <input v-model="user" type="text" autocomplete="off" data-testid="ncd-ext-user" />
        </label>
        <label>
          Password
          <input v-model="password" type="password" autocomplete="current-password" placeholder="optional" />
        </label>
        <label>
          Database
          <input v-model="database" type="text" autocomplete="off" placeholder="default" />
        </label>
        <label class="switch">
          <input v-model="safeMode" type="checkbox" data-testid="ncd-ext-safemode" />
          <span>Safe mode</span>
        </label>
        <p v-if="error" class="err">{{ error }}</p>
      </div>
      <footer>
        <!-- #2103: an edit has no driver-picker step to retreat to. -->
        <QueryaButton v-if="!editMode" variant="ghost" size="lg" @click="goBack">
          Back
        </QueryaButton>
        <QueryaButton variant="ghost" size="lg" @click="dismiss">
          Cancel
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          :disabled="!canSaveExtension"
          data-testid="ncd-ext-save"
          @click="submitExtension"
        >
          Save
        </QueryaButton>
      </footer>
    </div>

  </div>
  </Teleport>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: center;
  padding: 4vh 4vw;
}

.dialog {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  /* Collapse contract (#2636): the dialog card is its own query
     container — filters/grid collapse on the CARD width, not the
     viewport (a 720px window with 4vw padding is a 3-col dialog, and
     the old viewport media missed it). Values are --q-bp-* scale steps. */
  container-type: inline-size;
}

.dialog.pick {
  width: min(860px, 100%);
  /* #2585: height by content — the fixed height left a ~200px dead zone
     under a single card row. max-height caps tall grids; .grid-wrap
     (min-height:0, overflow:auto) scrolls inside the cap. */
  max-height: min(680px, 85vh);
  min-height: min(320px, 85vh);
}

.dialog.form {
  width: min(520px, 100%);
  max-height: min(640px, 92vh);
}

.hdr {
  flex: 0 0 auto;
  padding: var(--q-space-5) var(--q-space-6) var(--q-space-2);
  display: flex;
  flex-direction: column;
  gap: 0;
}

.form-hdr {
  padding-bottom: var(--q-space-1);
}

h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.sub {
  margin: 6px 0 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--q-muted-foreground);
}

.search {
  margin-top: var(--q-space-3);
  height: var(--q-control-h-lg);
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
  padding: 0 var(--q-space-3);
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-strong);
  background: color-mix(in srgb, var(--q-muted-foreground) 10%, transparent);
}

.search:focus-within {
  border-color: color-mix(in srgb, var(--q-primary) 55%, transparent);
}

.search-ico {
  color: var(--q-muted-foreground);
  font-size: 14px;
  line-height: 1;
}

.search input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-size: 13px;
  outline: none;
}

.filters {
  margin-top: var(--q-space-3);
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--q-space-3);
}

/* --q-bp-narrow (520): the two filter fields stack single-column. */
@container (max-width: 520px) {
  .filters {
    grid-template-columns: 1fr;
  }
}

.filter {
  display: flex;
  flex-direction: column;
  gap: var(--q-space-1);
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.filter select {
  height: var(--q-control-h-lg);
  /* Material (glass card + chevron) rides .q-select (#2660). */
  padding-block: 0;
  padding-inline: var(--q-space-3) var(--q-space-8);
  font: inherit;
  font-size: 14px;
}

.grid-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--q-space-4);
}

.empty {
  margin: 40px 0;
  text-align: center;
  font-size: 13px;
  color: var(--q-muted-foreground);
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: var(--q-space-3);
}

/* --q-bp-narrow / --q-bp-medium: 3-col from 520, 4-col from 700 — the
   later rule wins by cascade, so the 699 upper bound is gone (#2636). */
@container (min-width: 520px) {
  .grid {
    grid-template-columns: repeat(3, 1fr);
  }
}

@container (min-width: 700px) {
  .grid {
    grid-template-columns: repeat(4, 1fr);
  }
}

.card {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  min-height: 138px;
  padding: 10px var(--q-space-2);
  border-radius: var(--q-radius-base);
  border: 1px solid var(--q-border-strong);
  background: color-mix(in srgb, var(--q-muted-foreground) 8%, transparent);
  color: var(--q-foreground);
  cursor: pointer;
  font: inherit;
  /* C4: the hover state rides the motion tokens, not a hardcoded
     0.12s (Motion=Off must kill it like every other transition). */
  transition:
    background var(--q-motion-fast) var(--q-motion-ease-enter),
    border-color var(--q-motion-fast) var(--q-motion-ease-enter);
}

.card:hover {
  background: color-mix(in srgb, var(--q-muted-foreground) 22%, transparent);
}

.card.on {
  background: color-mix(in srgb, var(--q-muted-foreground) 28%, transparent);
  border-color: color-mix(in srgb, var(--q-primary) 60%, transparent);
  border-width: 1.5px;
  padding: 9.5px 7.5px;
}

.card-icon {
  flex: 1;
  display: grid;
  place-items: center;
  min-height: 64px;
}

.card-icon img {
  width: 52px;
  height: 52px;
  object-fit: contain;
  pointer-events: none;
}

/* MongoDB's wordmark is dark brown and vanishes on the dark card
   (#2584) — same dark-theme lift as the MySQL icon in QueryaDriverIcon. */
:root[data-theme="dark"] [data-driver-id="mongodb"] .card-icon img {
  filter: brightness(1.9) contrast(1.05);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) [data-driver-id="mongodb"] .card-icon img {
    filter: brightness(1.9) contrast(1.05);
  }
}

.glyph {
  font-size: 28px;
  font-weight: 700;
  line-height: 1;
  color: var(--q-muted-foreground);
}

.glyph.folder {
  color: var(--q-primary);
  display: grid;
  place-items: center;
}

.card-label {
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
}

.body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--q-space-3) var(--q-space-6) var(--q-space-2);
  display: flex;
  flex-direction: column;
  gap: var(--q-space-4);
}

.field,
/* C147: the redis/mongo form bodies wrap bare labels — give them the
   same chrome as the .field columns. */
.form-body label {
  display: flex;
  flex-direction: column;
  gap: var(--q-space-2);
  font-size: 12px;
  font-weight: 600;
}

.row2 {
  display: flex;
  gap: var(--q-space-3);
  align-items: flex-end;
}

.row2 .grow {
  flex: 1;
  min-width: 0;
}

.row2 .port {
  width: 96px;
  flex: 0 0 auto;
}

.hint-inline {
  margin: 0;
  font-size: 11.5px;
  font-weight: 400;
  line-height: 1.4;
  color: var(--q-muted-foreground);
}

.field input,
.form-body label input {
  height: var(--q-control-h-lg);
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-strong);
  background: var(--q-sidebar-bg);
  color: var(--q-foreground);
  padding: 0 var(--q-space-3);
  font: inherit;
  font-weight: 400;
}

/* Selects take their material from .q-select (#2660); geometry stays. */
.field select,
.form-body label select {
  height: var(--q-control-h-lg);
  padding-block: 0;
  padding-inline: var(--q-space-3) var(--q-space-8);
  font: inherit;
  font-weight: 400;
}

.field input {
  font-size: 13px;
}

/* Dropdown trigger = Flutter QueryaDropdownTokens (fontLg). */
.field select {
  font-size: 14px;
}

.path-row {
  display: flex;
  gap: 10px;
}

.path-row input {
  flex: 1;
  min-width: 0;
}

.switch {
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
  font-size: 13px;
  font-weight: 400;
  cursor: pointer;
}

.hint {
  margin: 0;
  max-width: 36ch;
  font-size: 13px;
  line-height: 1.45;
  color: var(--q-muted-foreground);
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--q-destructive);
}

footer {
  flex: 0 0 auto;
  display: flex;
  justify-content: flex-end;
  gap: var(--q-space-2);
  padding: 14px var(--q-space-6);
  border-top: 1px solid var(--q-border-hairline);
}

</style>
