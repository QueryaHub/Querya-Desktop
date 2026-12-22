import { describe, expect, it } from "vitest";
import {
  emptySshJumpHost,
  emptySshTunnelForm,
  fromBastionPayload,
  sshFormIsValid,
  toBastionPayload,
  toOpenRequest,
  type SshBastionPayload,
} from "./sshTunnel";

describe("sshTunnel helpers", () => {
  it("treats disabled form as valid", () => {
    expect(sshFormIsValid(emptySshTunnelForm())).toBe(true);
  });

  it("requires password auth fields when enabled", () => {
    const form = emptySshTunnelForm();
    form.enabled = true;
    form.host = "bastion";
    form.username = "ubuntu";
    form.authType = "password";
    expect(sshFormIsValid(form)).toBe(false);
    form.password = "secret";
    expect(sshFormIsValid(form)).toBe(true);
  });

  it("accepts agent auth without a secret (#2102)", () => {
    const form = emptySshTunnelForm();
    form.enabled = true;
    form.host = "bastion";
    form.username = "ubuntu";
    form.authType = "agent";
    expect(sshFormIsValid(form)).toBe(true);
  });

  it("validates every jump row (#2102)", () => {
    const form = emptySshTunnelForm();
    form.enabled = true;
    form.host = "bastion";
    form.username = "ubuntu";
    form.password = "secret";
    form.jumpHosts = [{ ...emptySshJumpHost(), host: "jump", username: "su" }];
    // No password and no key path — the row is incomplete.
    expect(sshFormIsValid(form)).toBe(false);
    form.jumpHosts[0].password = "jp";
    expect(sshFormIsValid(form)).toBe(true);
    // A key path switches the row to key auth — the password is ignored.
    form.jumpHosts[0] = {
      ...emptySshJumpHost(),
      host: "jump",
      username: "su",
      privateKeyPath: "/keys/jump",
    };
    expect(sshFormIsValid(form)).toBe(true);
  });

  it("maps form to open request", () => {
    const form = emptySshTunnelForm();
    form.enabled = true;
    form.host = "bastion";
    form.port = 2222;
    form.username = "ubuntu";
    form.authType = "privateKey";
    form.privateKeyPath = "/tmp/id_ed25519";
    form.passphrase = "x";
    expect(toOpenRequest(form, "10.0.0.5", 5432)).toEqual({
      bastionHost: "bastion",
      bastionPort: 2222,
      username: "ubuntu",
      password: null,
      privateKeyPath: "/tmp/id_ed25519",
      privateKeyPassphrase: "x",
      agent: false,
      jumpHosts: [],
      remoteHost: "10.0.0.5",
      remotePort: 5432,
    });
  });

  it("maps the jump chain and agent auth to the open request (#2102)", () => {
    const form = emptySshTunnelForm();
    form.enabled = true;
    form.host = "bastion";
    form.username = "ubuntu";
    form.authType = "agent";
    form.jumpHosts = [
      {
        ...emptySshJumpHost(),
        host: "jump1",
        port: 2200,
        username: "su1",
        password: "p1",
      },
      {
        ...emptySshJumpHost(),
        host: "jump2",
        username: "su2",
        privateKeyPath: "/keys/jump2",
        passphrase: "pp2",
      },
    ];
    const req = toOpenRequest(form, "10.0.0.5", 5432);
    expect(req.agent).toBe(true);
    expect(req.password).toBeNull();
    expect(req.jumpHosts).toEqual([
      {
        host: "jump1",
        port: 2200,
        username: "su1",
        password: "p1",
        privateKeyPath: null,
        privateKeyPassphrase: null,
      },
      {
        host: "jump2",
        port: 22,
        username: "su2",
        password: null,
        privateKeyPath: "/keys/jump2",
        privateKeyPassphrase: "pp2",
      },
    ]);
  });

  it("round-trips the persisted payload with a jump chain (#2102)", () => {
    const form = emptySshTunnelForm();
    form.enabled = true;
    form.host = "bastion";
    form.port = 2222;
    form.username = "su";
    form.authType = "agent";
    form.jumpHosts = [
      {
        ...emptySshJumpHost(),
        host: "jump",
        port: 2200,
        username: "su",
        password: "jp",
      },
      {
        ...emptySshJumpHost(),
        host: "jump2",
        username: "su2",
        privateKeyPath: "/keys/jump2",
        passphrase: "pp",
      },
    ];
    const payload: SshBastionPayload = toBastionPayload(form);
    expect(payload.jumpHosts).toEqual([
      { host: "jump", port: 2200, username: "su", keyPath: null, secret: "jp" },
      {
        host: "jump2",
        port: 22,
        username: "su2",
        keyPath: "/keys/jump2",
        secret: "pp",
      },
    ]);
    const back = fromBastionPayload(payload);
    expect(back).toEqual(form);
  });
});
