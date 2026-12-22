//! #2698: the connection-error mapper — `formatConnectionError` keeps the
//! kind каркас and the driver BODY becomes a human cause phrase: refused vs
//! timeout vs http, without os-error noise or the mongo topology dump.
import { describe, expect, it } from "vitest";
import {
  formatConnectionError,
  humanizeDriverBody,
  type ConnectionError,
} from "./connection";

const driver = (
  driver: string,
  message: string,
): ConnectionError => ({ kind: "driver", driver, message });

describe("humanizeDriverBody (#2698)", () => {
  it("names a refused connection", () => {
    expect(humanizeDriverBody("Connection refused (os error 111)")).toBe(
      "server refused connection",
    );
    // The pg/mysql connect path now surfaces the probe's cause instead of
    // sqlx's bare pool timeout — same phrase.
    expect(
      humanizeDriverBody(
        "error connecting to server: Connection refused (os error 111)",
      ),
    ).toBe("server refused connection");
  });

  it("names a timed-out server", () => {
    expect(
      humanizeDriverBody("pool timed out while waiting for an open connection"),
    ).toBe("server timed out");
    expect(
      humanizeDriverBody("server is reachable, but the pool opened no connection in time"),
    ).toBe(
      "server is reachable, but the pool opened no connection in time",
    );
    expect(humanizeDriverBody("Timed out connecting to host")).toBe(
      "server timed out",
    );
  });

  it("names a failed http request and its url", () => {
    expect(
      humanizeDriverBody(
        "HTTP request error: error sending request for url (http://db.example.com:8123/)",
      ),
    ).toBe("http request failed: http://db.example.com:8123/");
  });

  it("keeps the mongo selection cause and drops the topology dump", () => {
    const dump =
      "Server selection timeout: No available servers. Topology: { Type: Unknown, Servers: [ { Address: 127.0.0.1:27017, Type: Unknown, Error: Connection refused (os error 111) } ] }";
    expect(humanizeDriverBody(dump)).toBe(
      "server timed out — server refused connection",
    );
  });

  it("passes unknown bodies through minus the os-error noise", () => {
    expect(humanizeDriverBody("no such table: foo (os error 2)")).toBe(
      "no such table: foo",
    );
  });
});

describe("formatConnectionError — driver bodies (#2698)", () => {
  it("prefixes the driver and humanizes the body", () => {
    expect(
      formatConnectionError(
        driver("postgres", "Connection refused (os error 111)"),
      ),
    ).toBe("postgres: server refused connection");
    expect(
      formatConnectionError(
        driver("clickhouse", "error sending request for url (http://h:8123/)"),
      ),
    ).toBe("clickhouse: http request failed: http://h:8123/");
  });

  it("leaves the non-driver kinds untouched", () => {
    expect(
      formatConnectionError({
        kind: "sql_guard",
        rule: "read_only",
        message: "DROP TABLE needs confirmation",
      }),
    ).toBe("sql_guard: read_only: DROP TABLE needs confirmation");
    expect(formatConnectionError({ kind: "io", message: "disk full" })).toBe(
      "io: disk full",
    );
  });
});