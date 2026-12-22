//! #2093: the layout wire contract — the two invoke commands and the
//! camelCase→snake_case argument mapping the Rust side expects.
import { describe, expect, it, vi } from "vitest";

import { erdLayoutRead, erdLayoutWrite } from "./erdLayout";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

describe("erd layout api (#2093)", () => {
  it("erd_layout_read passes the connection id and the scope", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue('{"v":1}');
    const out = await erdLayoutRead("conn-1", "public|obj-7");
    expect(out).toBe('{"v":1}');
    expect(invokeMock).toHaveBeenCalledWith("erd_layout_read", {
      id: "conn-1",
      scope: "public|obj-7",
    });
  });

  it("erd_layout_write carries the encoded payload", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    await erdLayoutWrite("conn-1", "", '{"v":1,"positions":{}}');
    expect(invokeMock).toHaveBeenCalledWith("erd_layout_write", {
      id: "conn-1",
      scope: "",
      payload: '{"v":1,"positions":{}}',
    });
  });
});