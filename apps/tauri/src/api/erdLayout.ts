/**
 * The ER diagram layout wire (#2093) — the stored `v1` document per
 * connection + scope, the `LocalDbErdLayoutStore` parity (the Flutter side
 * keeps the same JSON in LocalDb `erd_layouts`). The payload is opaque
 * here; `ui/erd/erdModel.ts` parses and writes it.
 */
import { invoke } from "@tauri-apps/api/core";

/** The stored layout JSON for one connection + scope, or null. */
export async function erdLayoutRead(
  id: string,
  scope: string,
): Promise<string | null> {
  return invoke<string | null>("erd_layout_read", { id, scope });
}

/** Insert or replace the stored layout JSON. */
export async function erdLayoutWrite(
  id: string,
  scope: string,
  payload: string,
): Promise<void> {
  await invoke("erd_layout_write", { id, scope, payload });
}