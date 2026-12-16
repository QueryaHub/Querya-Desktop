//! #2691: the log surface — the Tauri parity of Flutter `log_actions.dart`
//! (Help → Open Logs Folder / Copy Diagnostics). The persistent log itself
//! lives in Rust (`src-tauri/src/querya_log.rs`, `QueryaLog` parity); this
//! file only opens the folder and assembles the diagnostics report.
import { invoke } from "@tauri-apps/api/core";
import { openPath } from "@tauri-apps/plugin-opener";

/** The `app_info` command result (lib.rs `app_info`). */
export type AppInfo = {
  name: string;
  stack: string;
  version: string;
  os: string;
};

/** How many log lines the diagnostics report carries (Flutter
 * `diagnosticsLogLines`). */
export const DIAGNOSTICS_LOG_LINES = 200;

/** The directory of the log files (Rust `logs_directory`). */
export async function logsDirectory(): Promise<string> {
  return invoke<string>("logs_directory");
}

/** Opens the logs folder in the file manager; rejects when the opener
 * fails — the app turns that into the error toast (Flutter
 * `openLogsFolder` parity). */
export async function openLogsFolder(): Promise<string> {
  const dir = await logsDirectory();
  // plugin-opener reports failures by rejecting.
  await openPath(dir);
  return dir;
}

/** The text a bug report carries: what runs where, and the end of the log
 * (Flutter `buildDiagnosticsReport` parity — the `Dart:` line becomes the
 * runtime stack the Tauri app reports). */
export function buildDiagnosticsReport(
  info: AppInfo,
  logLines: string[],
  now: Date = new Date(),
): string {
  const out: string[] = [
    "Querya diagnostics",
    `Generated: ${now.toISOString()}`,
    `Version: ${info.version}`,
    `OS: ${info.os}`,
    `Runtime: ${info.stack}`,
    "",
    `Last ${logLines.length} log lines:`,
  ];
  if (logLines.length === 0) {
    out.push("(the log is empty)");
  } else {
    out.push(...logLines);
  }
  return out.join("\n");
}

/** Copies the diagnostics report to the clipboard (Flutter
 * `copyDiagnostics` parity); resolves with what was copied. */
export async function copyDiagnostics(): Promise<string> {
  const [info, lines] = await Promise.all([
    invoke<AppInfo>("app_info"),
    invoke<string[]>("log_tail", { count: DIAGNOSTICS_LOG_LINES }),
  ]);
  const report = buildDiagnosticsReport(info, lines);
  await navigator.clipboard.writeText(report);
  return report;
}