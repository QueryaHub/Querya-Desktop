//! #2101: the New-connection-from-URL dialog — a pasted URI previews as
//! `TYPE • canonical name` (the #1257 rules), the error surface mirrors the
//! Flutter dialog, and Create emits the parsed row.
//!
//! The dialog teleports to body — the queries go through document.body
//! (the NewConnectionDialog.test.ts pattern), and afterEach clears body.
import { mount, flushPromises } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import NewConnectionUrlDialog from "./NewConnectionUrlDialog.vue";
import type { ParsedConnection } from "../api/connectionUrl";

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
  const wrapper = mount(NewConnectionUrlDialog, { props: { open: false } });
  await wrapper.setProps({ open: true });
  await flushPromises();
  return wrapper;
}

describe("NewConnectionUrlDialog (#2101)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("previews a pasted URI as TYPE • the #1257 canonical name", async () => {
    await openDialog();
    setInput(q('[data-testid="ncu-url"]'), "postgresql://u:p@pg.example.com:5433/app");
    await flushPromises();
    const preview = q('[data-testid="ncu-preview-text"]');
    expect(preview.textContent).toContain("POSTGRESQL");
    expect(preview.textContent).toContain("PostgreSQL: pg.example.com:5433");
    // The Create button arms on a connectable row.
    const create = q<HTMLButtonElement>('[data-testid="ncu-create"]');
    expect(create.disabled).toBe(false);
  });

  it("Create emits the parsed row under its canonical name", async () => {
    const wrapper = await openDialog();
    setInput(q('[data-testid="ncu-url"]'), "redis://:p@cache.example.com:6380/2");
    await flushPromises();
    q<HTMLButtonElement>('[data-testid="ncu-create"]').click();
    await flushPromises();
    const payload = wrapper.emitted("create")?.[0]?.[0] as ParsedConnection;
    expect(payload).toMatchObject({
      type: "redis",
      name: "Redis: cache.example.com:6380",
      host: "cache.example.com",
      port: 6380,
      password: "p",
      useSSL: false,
      // #2101 follow-up: the raw URI rides the create — the profile
      // persists it whole (query parameters included).
      connectionString: "redis://:p@cache.example.com:6380/2",
    });
    // Flutter: Navigator.pop after the gate accepted — the dialog closes.
    const updates = wrapper.emitted("update:open");
    expect(updates?.[updates.length - 1]?.[0]).toBe(false);
  });

  it("shows the parse error and keeps Create gated on a bad URI", async () => {
    const wrapper = await openDialog();
    setInput(q('[data-testid="ncu-url"]'), "not a uri");
    await flushPromises();
    expect(q('[data-testid="ncu-error"]').textContent).toContain(
      "Invalid URL/URI format.",
    );
    expect(qMaybe('[data-testid="ncu-preview"]')).toBeNull();
    expect(q<HTMLButtonElement>('[data-testid="ncu-create"]').disabled).toBe(
      true,
    );
    q<HTMLButtonElement>('[data-testid="ncu-create"]').click();
    await flushPromises();
    expect(wrapper.emitted("create")).toBeUndefined();
  });

  it("previews the (URI) name for a hostless URI but does not create", async () => {
    const wrapper = await openDialog();
    setInput(q('[data-testid="ncu-url"]'), "postgres:///app");
    await flushPromises();
    expect(q('[data-testid="ncu-preview-text"]').textContent).toContain(
      "PostgreSQL (URI)",
    );
    q<HTMLButtonElement>('[data-testid="ncu-create"]').click();
    await flushPromises();
    expect(wrapper.emitted("create")).toBeUndefined();
  });

  it("stays quiet on an untouched empty field", async () => {
    await openDialog();
    expect(qMaybe('[data-testid="ncu-error"]')).toBeNull();
    expect(qMaybe('[data-testid="ncu-preview"]')).toBeNull();
    expect(q<HTMLButtonElement>('[data-testid="ncu-create"]').disabled).toBe(
      true,
    );
  });
});