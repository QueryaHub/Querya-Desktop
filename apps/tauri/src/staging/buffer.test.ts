import { describe, expect, it } from "vitest";
import { rowsToStrings } from "./buffer";

describe("rowsToStrings", () => {
  it("keeps big-id strings exact (#2035)", () => {
    // Decoders now send integers beyond ±2^53 as strings — the staging
    // round-trip must not degrade them to a lossy double.
    expect(rowsToStrings([["9007199254740993"]])[0]).toEqual([
      "9007199254740993",
    ]);
  });

  it("maps nullish cells to the NULL sentinel", () => {
    expect(rowsToStrings([[null, undefined, 42, true]])[0]).toEqual([
      "NULL",
      "NULL",
      "42",
      "true",
    ]);
  });
});