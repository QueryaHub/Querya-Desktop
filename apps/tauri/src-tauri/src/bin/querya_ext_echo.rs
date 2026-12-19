//! Minimal echo extension for host round-trip tests (NDJSON JSON-RPC 2.0 over stdio).
//!
//! Methods: `system.handshake`, `system.ping`, `system.shutdown`, `echo.echo`.

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

/// #2731 #17 — numeric-flag parse that fails LOUD: `.ok()` used to
/// swallow `--flood-stdout-bytes abc` and silently disable the feature,
/// letting the host test pass green on a mistyped value.
fn num_flag(args: &[String], flag: &str) -> Option<usize> {
    let i = args.iter().position(|a| a == flag)?;
    let raw = match args.get(i + 1) {
        Some(r) => r.as_str(),
        None => {
            eprintln!("ext_echo: {flag} expects a number");
            std::process::exit(2);
        }
    };
    Some(raw.parse().unwrap_or_else(|_| {
        eprintln!("ext_echo: {flag} expects a number, got {raw:?}");
        std::process::exit(2)
    }))
}

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout();

    // `--flood-stderr`: write ~300 KB to stderr BEFORE the RPC loop. The host
    // pipe buffer is ~64 KB, so without a reader the child blocks here and
    // never answers the handshake — the flood test's regression signal (#2023).
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--flood-stderr") {
        let mut stderr = io::stderr();
        for i in 0..5_000 {
            let _ = writeln!(stderr, "flood line {i}: {}", "x".repeat(40));
        }
        let _ = stderr.flush();
    }
    // `--omit-extension-id`: the handshake answer skips the id — the host
    // used to fail the session here (#2134); since #2375 the identity
    // falls back to the params pluginId (the manifest, M1), and with none
    // declared, to the session id. The registration is never anonymous.
    let omit_id = args.iter().any(|a| a == "--omit-extension-id");
    // `--ignore-shutdown`: answer system.shutdown but stay alive — stop()
    // must kill the child and report `Killed` (#2134).
    let ignore_shutdown = args.iter().any(|a| a == "--ignore-shutdown");
    // `--flood-stdout-bytes N`: non-handshake responses carry an N-byte
    // result string — one NDJSON line of N bytes, exercising the host's
    // line cap and off-task decode path (#2295).
    let flood_stdout_bytes = num_flag(&args, "--flood-stdout-bytes");
    // `--exit-after N --exit-code C`: answer N requests, then exit with C
    // — a crash the host must tell apart from "method not found" (#2299).
    let exit_after = num_flag(&args, "--exit-after");
    // #2784: `as i32` silently wrapped 4294967297 to 1 — the last path
    // escaping the loud policy (#2731 #17). A value beyond i32::MAX now
    // exits 2 with a message that names the cap.
    let exit_code = match num_flag(&args, "--exit-code") {
        None => 3,
        Some(v) => i32::try_from(v).unwrap_or_else(|_| {
            eprintln!("ext_echo: --exit-code expects a number ≤ i32::MAX, got {v}");
            std::process::exit(2)
        }),
    };
    // `--sleeper`: spawn a `sleep 300` grandchild inheriting stdio — the
    // pipes stay open past the child, so only a GROUP kill releases them
    // (#2299: stop() kills the grandchildren too). The pid lands in
    // `--sleeper-pid <path>` for the test to check after stop().
    let sleeper = args.iter().any(|a| a == "--sleeper");
    let sleeper_pid_file: Option<String> = args
        .iter()
        .position(|a| a == "--sleeper-pid")
        .and_then(|i| args.get(i + 1))
        .cloned();
    if sleeper {
        // The sandbox strips the parent env (#2300) — with no PATH, a
        // bare "sleep" does not resolve. Try the usual absolute homes.
        // #2380: the Windows grandchild is `ping -n 300` (≈300 s; its
        // reply lines ride the inherited stdout, which the RPC client
        // skips as unparseable).
        #[cfg(windows)]
        let candidates: [(&str, &[&str]); 1] = [("ping", &["-n", "300", "127.0.0.1"])];
        #[cfg(not(windows))]
        let candidates: [(&str, &[&str]); 3] = [
            ("sleep", &["300"]),
            ("/usr/bin/sleep", &["300"]),
            ("/bin/sleep", &["300"]),
        ];
        let mut grandchild = None;
        for (exe, extra) in candidates {
            match std::process::Command::new(exe).args(extra).spawn() {
                Ok(child) => {
                    grandchild = Some(child);
                    break;
                }
                Err(_) => continue,
            }
        }
        if let (Some(grandchild), Some(path)) = (&grandchild, &sleeper_pid_file) {
            let _ = std::fs::write(path, grandchild.id().to_string());
        }
    }
    // `--stall-after N`: answer the first N requests, then park — never
    // read (or answer) another one. The host's stdin pipe fills under a
    // parked child, so the write phase gets its own boundedness test
    // (#2298: a stalled child must not hang subsequent calls).
    let stall_after = num_flag(&args, "--stall-after");

    // `--one-long-stderr N`: ONE N-byte stderr line — #2023's cut is
    // char-boundary safe and the ring entry is lossy at STDERR_MAX_LINE
    // (4096); the regression test pins the truncation.
    let one_long_stderr = num_flag(&args, "--one-long-stderr");
    if let Some(n) = one_long_stderr {
        // 'я' is two bytes — the cut at 4096 lands on a char boundary.
        let mut buf = String::new();
        while buf.len() < n {
            buf.push('я');
        }
        let mut stderr = io::stderr();
        let _ = writeln!(stderr, "{buf}");
        let _ = stderr.flush();
    }

    // The handshake params this child actually received — `echo.lastHandshake`
    // reports them so the host-side injection (#2300) is testable.
    let mut last_handshake_params: Option<Value> = None;
    // #2536: the fake driver's connection state — the clickhouse driver
    // answers an unknown connectionId with a plain Rpc error, and a
    // watchdog-respawned child starts with an EMPTY pool (#2457's
    // inject+connect arms are what fill it).
    let mut connected = false;

    let mut answered = 0usize;
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        if let Some(n) = stall_after {
            if answered >= n {
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(3600));
                }
            }
        }
        let Ok(req) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let params = req.get("params").cloned();

        let response = match method {
            "system.handshake" => {
                last_handshake_params = params.clone();
                if omit_id {
                    ok(id, json!({ "protocolVersion": 1 }))
                } else {
                    let extension_id = params
                        .as_ref()
                        .and_then(|p| p.get("pluginId"))
                        .and_then(Value::as_str)
                        .unwrap_or("querya.echo");
                    ok(
                        id,
                        json!({
                            "protocolVersion": 1,
                            "extensionId": extension_id,
                        }),
                    )
                }
            }
            "system.ping" => ok(id, json!("pong")),
            // #2457: the minimal driver surface — the manager's
            // inject+connect path against the echo bin as a fake driver.
            "system.injectCredentials" => {
                connected = true;
                ok(id, json!({ "ok": true }))
            }
            "db.connect" => {
                connected = true;
                ok(id, json!({ "serverVersion": "fake-1" }))
            }
            "db.query" => {
                if connected {
                    ok(id, json!({ "rows": [] }))
                } else {
                    // #2536: no pool yet (a respawned child) — the plain
                    // Rpc error the eviction match never catches.
                    err(id, -32000, "unknown connectionId".to_owned())
                }
            }
            "echo.lastHandshake" => ok(id, last_handshake_params.clone().unwrap_or(Value::Null)),
            "echo.echo" => match flood_stdout_bytes {
                Some(n) => ok(id, json!("x".repeat(n))),
                None => ok(id, params.unwrap_or(Value::Null)),
            },
            "system.shutdown" => {
                let line = ok(id, json!({ "ok": true }));
                let _ = writeln!(stdout, "{line}");
                let _ = stdout.flush();
                if ignore_shutdown {
                    continue;
                }
                break;
            }
            other => err(id, -32601, format!("method not found: {other}")),
        };

        if writeln!(stdout, "{response}").is_err() {
            break;
        }
        if stdout.flush().is_err() {
            break;
        }
        answered += 1;
        if let Some(n) = exit_after {
            if answered >= n {
                std::process::exit(exit_code);
            }
        }
    }
}

fn ok(id: Value, result: Value) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
    .to_string()
}

fn err(id: Value, code: i32, message: String) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    })
    .to_string()
}
