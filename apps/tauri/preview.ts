/* #2655: dev-only screenshot harness — mounts the REAL App on the e2e
 * fake runtime with five saved connections whose connects all fail with
 * the bug's driver error, so the PR body gets before/after shots of the
 * connection-error stack. `pnpm dev` in apps/tauri, open /preview.html;
 * `window.__shotsReady` flips once the five failures are on the stack.
 * Not part of the tauri bundle (vite builds index.html only). */
import "./src/styles/icons.css";
import "./src/styles/base.css";
import type { ConnectionProfile } from "./src/api/connection";
import { mountE2eApp } from "./src/e2e/harness";
import { useConnectionsStore } from "./src/stores/connections";

const profiles: ConnectionProfile[] = [
  {
    id: "pg1",
    driver: "postgres",
    name: "querya",
    host: "localhost",
    port: 5432,
    username: "querya",
    database_name: "querya",
    sort_order: 0,
    created_at: "0",
    updated_at: "0",
    read_only: false,
  },
  {
    id: "rd1",
    driver: "redis",
    name: "redis",
    host: "localhost",
    port: 6379,
    username: null,
    database_name: "0",
    sort_order: 1,
    created_at: "0",
    updated_at: "0",
    read_only: false,
  },
  {
    id: "ch1",
    driver: "mysql",
    name: "ClickHouse local",
    host: "localhost",
    port: 8123,
    username: "querya",
    database_name: "querya",
    sort_order: 2,
    created_at: "0",
    updated_at: "0",
    read_only: false,
  },
  {
    id: "my1",
    driver: "mysql",
    name: "MySQL local",
    host: "localhost",
    port: 3306,
    username: "querya",
    database_name: "querya",
    sort_order: 3,
    created_at: "0",
    updated_at: "0",
    read_only: false,
  },
  {
    id: "mg1",
    driver: "mongo",
    name: "Mongo local",
    host: "localhost",
    port: 27017,
    username: null,
    database_name: "admin",
    sort_order: 4,
    created_at: "0",
    updated_at: "0",
    read_only: false,
  },
];

const app = await mountE2eApp({ profiles });

/* Every server-driver connect dies with the bug's driver error — the
   five failed connections of the issue screenshot. */
const backend = app.backend;
const inner = backend.invoke.bind(backend);
backend.invoke = async (cmd: string, args: Record<string, unknown>) => {
  if (cmd.startsWith("profiles_connect_")) {
    throw {
      kind: "driver",
      driver: "postgres",
      message: "Could not connect to localhost: Connection refused",
    };
  }
  return inner(cmd, args);
};

const store = useConnectionsStore();
// App's boot hydrates on its own async path; the shots need the rows
// registered before the five connects run.
await store.hydrate();
for (const p of profiles) {
  await store.ensureConnected(p.id).catch(() => undefined);
}
await app.settle();

(window as unknown as Record<string, unknown>).__shotsReady = true;
