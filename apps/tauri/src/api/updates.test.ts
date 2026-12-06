import { describe, expect, it } from "vitest";
import { describeUpdate } from "./updates";

describe("describeUpdate", () => {
  it("maps a null command result to up-to-date", () => {
    expect(describeUpdate(null, "0.1.0")).toEqual({
      kind: "up-to-date",
      currentVersion: "0.1.0",
    });
  });

  it("maps an announced newer version with release notes", () => {
    expect(
      describeUpdate(
        { currentVersion: "0.1.0", version: "0.2.0", body: "notes" },
        "0.1.0",
      ),
    ).toEqual({
      kind: "available",
      currentVersion: "0.1.0",
      version: "0.2.0",
      notes: "notes",
    });
  });

  it("keeps the fallback version when the command omits currentVersion", () => {
    const result = describeUpdate({ currentVersion: "", version: "0.2.0" }, "0.1.0");
    expect(result.kind).toBe("available");
    if (result.kind === "available") {
      expect(result.currentVersion).toBe("0.1.0");
    }
  });
});