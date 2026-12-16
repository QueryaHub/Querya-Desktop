//! #2691: the app's persistent log — the Tauri parity of Flutter
//! `QueryaLog` (`lib/core/util/querya_log.dart`): timestamped lines in
//! `{data root}/logs/querya.log`, rotated by size, credentials redacted by
//! the same rules as `McpRedaction`. Installed as the process-wide `log`
//! facade ([`install`]), so every crate's output lands in the same file in
//! the Flutter line shape: `<utc-iso> <LEVEL> [area] message`.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use log::{Level, LevelFilter, Log, Metadata, Record};
use regex::Regex;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub const FILE_NAME: &str = "querya.log";
/// A file is rotated before a line would take it past this size
/// (Flutter parity).
pub const MAX_BYTES: u64 = 2 * 1024 * 1024;
/// The current file plus the older ones kept (`querya.1.log`, ...).
pub const MAX_FILES: usize = 5;
/// How many log lines the diagnostics tail carries (Flutter
/// `diagnosticsLogLines`).
pub const DEFAULT_TAIL: usize = 200;

/// The logs directory: `{data root}/logs` — the portable root when
/// portable (Flutter parity: `SandboxLogPaths.logsDirectory`).
pub fn logs_directory() -> PathBuf {
    crate::portable::data_directory().join("logs")
}

/// The credential-removal rules of Flutter `McpRedaction` (`mcp_redaction.dart`):
/// URI user info, `password=`-style options, PEM private-key blocks.
fn redact(text: &str) -> String {
    static URI_USER_INFO: OnceLock<Regex> = OnceLock::new();
    static KEY_VALUE: OnceLock<Regex> = OnceLock::new();
    static PEM_BLOCK: OnceLock<Regex> = OnceLock::new();
    const MASK: &str = "***";

    let uri = URI_USER_INFO.get_or_init(|| {
        Regex::new(r"([a-zA-Z][a-zA-Z0-9+.\-]*://)[^/@\s]*@").expect("uri user info regex")
    });
    let key_value = KEY_VALUE.get_or_init(|| {
        Regex::new(
            r##"(?i)\b(password|passwd|pwd|passphrase|secret|token|api[_-]?key)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&)]+)"##,
        )
        .expect("key value regex")
    });
    let pem = PEM_BLOCK.get_or_init(|| {
        Regex::new(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)",
        )
        .expect("pem regex")
    });

    let out = pem.replace_all(text, "[private key removed]");
    let out = uri.replace_all(&out, format!("$1{MASK}@"));
    let out = key_value.replace_all(&out, format!("$1$2{MASK}"));
    out.into_owned()
}

/// One log line in the Flutter shape: the padded level tag, the `[target]`
/// area, the redacted body (continuation lines indented, Flutter
/// `QueryaLog.write` parity).
fn format_line(level: Level, target: &str, message: &str) -> String {
    let tag = format!("{:<5}", level.as_str().to_uppercase());
    let stamp = OffsetDateTime::now_utc().format(&Rfc3339).unwrap_or_default();
    let body = redact(message).trim_end().replace('\n', "\n    ");
    format!("{stamp} {tag} [{target}] {body}\n")
}

/// The append-with-rotation writer behind [`FileLogger`].
pub struct QueryaLog {
    directory: PathBuf,
    size: Mutex<u64>,
    max_bytes: u64,
    max_files: usize,
}

impl QueryaLog {
    /// Opens (creating) the log in `directory`; [`Self::directory`] holds
    /// the current file's size so rotation can trigger before a write
    /// would overshoot.
    pub fn open(directory: &Path) -> std::io::Result<Self> {
        fs::create_dir_all(directory)?;
        let current = directory.join(FILE_NAME);
        let size = if current.exists() {
            fs::metadata(&current)?.len()
        } else {
            0
        };
        Ok(Self::with_limits(directory, MAX_BYTES, MAX_FILES, size))
    }

    fn with_limits(directory: &Path, max_bytes: u64, max_files: usize, size: u64) -> Self {
        Self {
            directory: directory.to_path_buf(),
            size: Mutex::new(size),
            max_bytes,
            max_files,
        }
    }

    fn file(&self, index: usize) -> PathBuf {
        if index == 0 {
            self.directory.join(FILE_NAME)
        } else {
            self.directory.join(format!("querya.{index}.log"))
        }
    }

    /// Writes one line; never panics — a file that cannot be written is
    /// only reported on the console (Flutter parity).
    fn write_line(&self, line: &str) {
        let mut size = self.size.lock().unwrap_or_else(|e| e.into_inner());
        let bytes = line.len() as u64;
        if *size > 0 && *size + bytes > self.max_bytes {
            if let Err(e) = self.rotate() {
                eprintln!("QueryaLog: could not rotate: {e}");
                *size = 0;
            }
        }
        match OpenOptions::new()
            .append(true)
            .create(true)
            .open(self.file(0))
        {
            Ok(mut file) => match file.write_all(line.as_bytes()).and_then(|_| file.flush()) {
                Ok(()) => *size += bytes,
                Err(e) => eprintln!("QueryaLog: could not write: {e}"),
            },
            Err(e) => eprintln!("QueryaLog: could not open log: {e}"),
        }
    }

    /// Deletes the oldest file and shifts the rest down (Flutter
    /// `QueryaLog._rotate` parity).
    fn rotate(&self) -> std::io::Result<()> {
        let oldest = self.file(self.max_files - 1);
        if oldest.exists() {
            fs::remove_file(&oldest)?;
        }
        for index in (0..self.max_files - 1).rev() {
            let from = self.file(index);
            if from.exists() {
                fs::rename(&from, self.file(index + 1))?;
            }
        }
        Ok(())
    }
}

/// The `log` facade adapter: formats and writes every record through
/// [`QueryaLog`]. Levels above INFO are dropped (Flutter parity — the log
/// carries info/warn/error).
struct FileLogger {
    inner: QueryaLog,
}

impl Log for FileLogger {
    fn enabled(&self, metadata: &Metadata) -> bool {
        metadata.level() <= Level::Info
    }

    fn log(&self, record: &Record) {
        if self.enabled(record.metadata()) {
            self.inner
                .write_line(&format_line(record.level(), record.target(), &record.args().to_string()));
        }
    }

    fn flush(&self) {}
}

/// Console-only logger for when the directory cannot be created.
struct ConsoleLogger;

impl Log for ConsoleLogger {
    fn enabled(&self, metadata: &Metadata) -> bool {
        metadata.level() <= Level::Info
    }

    fn log(&self, record: &Record) {
        if self.enabled(record.metadata()) {
            eprintln!("{} {}", record.level().as_str().to_uppercase(), record.args());
        }
    }

    fn flush(&self) {}
}

/// Installs the file logger (max level INFO). Returns false when the log
/// directory is unusable and the log stays console-only.
pub fn install() -> bool {
    log::set_max_level(LevelFilter::Info);
    match QueryaLog::open(&logs_directory()) {
        // The facade needs a 'static logger — leak the one per process.
        Ok(log) => log::set_logger(Box::leak(Box::new(FileLogger { inner: log }))).is_ok(),
        Err(e) => {
            eprintln!("QueryaLog.init: {e}");
            log::set_logger(&ConsoleLogger).is_ok()
        }
    }
}

/// The last `count` lines of the current and the older files, oldest
/// first; empty when there is no log (Flutter `QueryaLog.tail` parity).
pub fn tail(directory: &Path, count: usize) -> Vec<String> {
    let mut lines = Vec::new();
    for index in (0..MAX_FILES).rev() {
        let name = if index == 0 {
            FILE_NAME.to_string()
        } else {
            format!("querya.{index}.log")
        };
        if let Ok(text) = fs::read_to_string(directory.join(name)) {
            lines.extend(text.lines().map(str::to_string));
        }
    }
    if lines.len() > count {
        lines.split_off(lines.len() - count)
    } else {
        lines
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "querya-log-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).expect("create tmp dir");
        dir
    }

    #[test]
    fn format_line_matches_the_flutter_shape() {
        let line = format_line(Level::Error, "querya", "it broke");
        // `<utc-iso>Z ERROR [querya] it broke\n` — padded 5-wide tag.
        assert!(line.starts_with(|c: char| c.is_ascii_digit()));
        assert!(line.contains(" ERROR [querya] it broke\n"), "{line}");
    }

    #[test]
    fn redact_masks_credentials_like_mcp_redaction() {
        let redacted = redact("postgres://user:secret@db/app password=hunter2 -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----");
        assert!(redacted.contains("://***@db/app"), "{redacted}");
        assert!(redacted.contains("password=***"), "{redacted}");
        assert!(redacted.contains("[private key removed]"), "{redacted}");
    }

    #[test]
    fn write_rotates_and_tail_reads_oldest_first() {
        let dir = tmp_dir("rotate");
        // Tiny limits: one line per rotation, two files kept.
        let log = QueryaLog::with_limits(&dir, 40, 2, 0);
        log.write_line(&format_line(Level::Info, "t", "one"));
        log.write_line(&format_line(Level::Warn, "t", "two"));
        log.write_line(&format_line(Level::Error, "t", "three"));
        assert!(dir.join(FILE_NAME).exists());
        assert!(dir.join("querya.1.log").exists(), "rotation kept an older file");
        let lines = tail(&dir, 10);
        assert!(lines.len() >= 2 && lines.len() <= 3);
        // The surviving lines are in file order, oldest first.
        let order: Vec<usize> = lines
            .iter()
            .map(|l| {
                let n = l.split("] ").nth(1).expect("body");
                n.as_bytes()[0] as usize - usize::from(b'0')
            })
            .collect();
        let sorted = {
            let mut s = order.clone();
            s.sort_unstable();
            s
        };
        assert_eq!(order, sorted, "{lines:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tail_truncates_to_count_and_empty_dir_is_empty() {
        let dir = tmp_dir("tail");
        assert!(tail(&dir, 5).is_empty());
        let log = QueryaLog::with_limits(&dir, u64::MAX, MAX_FILES, 0);
        for i in 0..10 {
            log.write_line(&format_line(Level::Info, "t", &format!("line-{i}")));
        }
        let lines = tail(&dir, 3);
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains("line-7"), "{lines:?}");
        assert!(lines[2].contains("line-9"), "{lines:?}");
        let _ = fs::remove_dir_all(&dir);
    }
}