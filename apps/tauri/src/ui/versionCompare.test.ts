/// #2378: the version matrix — pre-release ordering is the headline
/// (1.0.0-beta < 1.0.0), plus the semver identifier rules.
import { describe, expect, it } from "vitest";
import { compareVersions } from "./versionCompare";

describe("compareVersions (#2378)", () => {
  it("orders the core numerically", () => {
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.1", "1.0.0")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.1")).toBe(-1);
    expect(compareVersions("2.0.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.10.0", "1.9.0")).toBe(1);
  });

  it("offers a pre-release→release update", () => {
    // The headline bug: the old [.+-]-split read beta == release.
    expect(compareVersions("1.0.0-beta", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-beta")).toBe(1);
    // A newer core wins over an older core's pre-release.
    expect(compareVersions("1.0.1-beta", "1.0.0")).toBe(1);
  });

  it("orders pre-release identifiers per semver", () => {
    // Numeric identifiers compare NUMERICALLY — beta.11 > beta.2.
    expect(compareVersions("1.0.0-beta.11", "1.0.0-beta.2")).toBe(1);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.11")).toBe(-1);
    // Alphanumeric identifiers compare lexicographically.
    expect(compareVersions("1.0.0-alpha", "1.0.0-beta")).toBe(-1);
    expect(compareVersions("1.0.0-rc.1", "1.0.0-beta.1")).toBe(1);
    // Numeric ranks below alphanumeric (semver 11).
    expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    // Fewer identifiers rank lower when all preceding are equal.
    expect(compareVersions("1.0.0-beta", "1.0.0-beta.1")).toBe(-1);
    expect(compareVersions("1.0.0-beta.1", "1.0.0-beta")).toBe(1);
  });

  it("keeps the old tolerance for non-3-segment cores", () => {
    // The strict semver regex collapsed 2- and 4-segment versions to
    // 0.0.0 — the dot-split comparison they replace did not. The
    // comparison returns the raw diff, so the sign is the contract.
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.1", "1.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.2.3.4", "1.2.3")).toBeGreaterThan(0);
    expect(compareVersions("1.2.3", "1.2.3.4")).toBeLessThan(0);
  });

  it("ignores build metadata", () => {
    expect(compareVersions("1.0.0+build.7", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0+build.7", "1.0.0+build.8")).toBe(0);
    expect(compareVersions("1.0.0-beta+exp.sha", "1.0.0-beta")).toBe(0);
  });

  it("reads missing and malformed versions as the lowest", () => {
    expect(compareVersions(undefined, "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", undefined)).toBe(1);
    expect(compareVersions("", "0.0.1")).toBe(-1);
    expect(compareVersions("not-a-version", "0.0.1")).toBe(-1);
    expect(compareVersions(undefined, undefined)).toBe(0);
    // #2378 review: junk reads consistently — a partially-numeric
    // segment is NOT a number ("3beta" is junk, not 3), and two junk
    // versions agree on the lowest reading instead of inventing a
    // pre-release boundary out of the dash.
    expect(compareVersions("3beta", "3")).toBeLessThan(0);
    expect(compareVersions("not-a-version", "not-b-version")).toBe(0);
    expect(compareVersions("beta-1", "beta-2")).toBe(0);
  });
});