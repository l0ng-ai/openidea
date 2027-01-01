//! The Unity Editor Console: captured output entries, Unity stack frames and Problems diagnostics.
//!
//! The pipeline's `console get` command returns captured entries with a cursor and session to
//! follow incrementally. [`ConsoleTracker`] deduplicates repeated entries, retains the warning and
//! error entries that still belong to the Console, and clears stale diagnostics after a clean poll.
//! Parsing stays pure so stack frames, severities and clearing can be tested without an Editor.

use ide_core::event::{UnityConsoleEntry, UnityConsoleLevel, UnityConsoleLocation};
use ide_core::{Diagnostic, Pos, Range, Severity};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// The producer name of Unity Console diagnostics in Problems.
pub const CONSOLE_DIAGNOSTICS_SOURCE: &str = "unity-console";

/// Counts of entries the Editor's Console buffer retains per severity.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ConsoleCounts {
    pub errors: u32,
    pub warnings: u32,
    pub logs: u32,
}

/// One page of console entries returned by `console get`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConsolePoll {
    pub entries: Vec<UnityConsoleEntry>,
    pub cursor: Option<u64>,
    pub session: Option<String>,
    pub reset: bool,
    pub dropped: bool,
    pub counts: Option<ConsoleCounts>,
    /// What the Editor's Console window shows now. `counts` describe the pipeline's own capture
    /// buffer, which keeps entries after the Console is cleared or the domain reloads.
    pub shown: Option<ConsoleCounts>,
}

/// New entries to show in the output view and the complete current Problems diagnostics.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConsoleUpdate {
    pub entries: Vec<UnityConsoleEntry>,
    pub diagnostics: BTreeMap<PathBuf, Vec<Diagnostic>>,
}

/// Parses a `console get` result into deduplicated entries and the follow cursor metadata.
pub fn parse_console_poll(root: &Path, value: &Value) -> ConsolePoll {
    let decoded = match value {
        Value::String(text) => serde_json::from_str::<Value>(text).ok(),
        _ => None,
    };
    let value = decoded.as_ref().unwrap_or(value);
    let entries = field(value, &["entries"])
        .and_then(Value::as_array)
        .map(|items| dedup_entries(items.iter().filter_map(|item| parse_entry(root, item)).collect()))
        .unwrap_or_default();
    let cursor = field_u64(value, &["cursor"]);
    let session =
        field_str(value, &["session"]).map(str::trim).filter(|session| !session.is_empty()).map(str::to_owned);
    let reset = field(value, &["reset"]).and_then(Value::as_bool).unwrap_or(false);
    let dropped = field(value, &["dropped"]).and_then(Value::as_bool).unwrap_or(false);
    let counts = field(value, &["counts"]).and_then(parse_counts);
    let shown = field(value, &["groundTruth", "ground_truth"]).and_then(parse_shown_counts);
    ConsolePoll { entries, cursor, session, reset, dropped, counts, shown }
}

fn parse_entry(root: &Path, value: &Value) -> Option<UnityConsoleEntry> {
    let message = field_str(value, &["message"]).unwrap_or_default().to_owned();
    let stack_trace = field_str(value, &["stackTrace", "stack_trace"])
        .map(str::trim)
        .filter(|trace| !trace.is_empty())
        .map(str::to_owned);
    let timestamp = field(value, &["timestampUtc", "timestamp_utc", "timestamp"])
        .and_then(|value| match value {
            Value::String(text) => Some(text.trim().to_owned()),
            Value::Number(number) => Some(number.to_string()),
            _ => None,
        })
        .filter(|timestamp| !timestamp.is_empty());
    let location = stack_trace
        .as_deref()
        .and_then(|trace| parse_stack_location(root, trace))
        .or_else(|| parse_stack_location(root, &message));
    Some(UnityConsoleEntry {
        seq: field_u64(value, &["seq"]).unwrap_or(0),
        level: parse_level(value),
        message,
        stack_trace,
        timestamp,
        location,
    })
}

fn parse_level(value: &Value) -> UnityConsoleLevel {
    let level = field_str(value, &["level"]).unwrap_or_default().trim();
    let log_type = field_str(value, &["logType", "log_type"]).unwrap_or_default().trim();
    let raw = if level.is_empty() { log_type } else { level };
    match raw.to_ascii_lowercase().as_str() {
        "error" | "exception" | "assert" | "fatal" => UnityConsoleLevel::Error,
        "warn" | "warning" => UnityConsoleLevel::Warning,
        "log" | "info" | "debug" => UnityConsoleLevel::Log,
        _ => match log_type.to_ascii_lowercase().as_str() {
            "error" | "exception" | "assert" => UnityConsoleLevel::Error,
            "warning" => UnityConsoleLevel::Warning,
            _ => UnityConsoleLevel::Log,
        },
    }
}

fn parse_counts(value: &Value) -> Option<ConsoleCounts> {
    if !value.is_object() {
        return None;
    }
    Some(ConsoleCounts {
        errors: field_u32(value, &["error", "errors"]).unwrap_or(0),
        warnings: field_u32(value, &["warn", "warnings"]).unwrap_or(0),
        logs: field_u32(value, &["log", "logs"]).unwrap_or(0),
    })
}

/// `None` unless both severities that become diagnostics are reported.
fn parse_shown_counts(value: &Value) -> Option<ConsoleCounts> {
    Some(ConsoleCounts {
        errors: field_u32(value, &["consoleErrors", "console_errors"])?,
        warnings: field_u32(value, &["consoleWarnings", "console_warnings"])?,
        logs: field_u32(value, &["consoleLogs", "console_logs"]).unwrap_or(0),
    })
}

fn dedup_entries(entries: Vec<UnityConsoleEntry>) -> Vec<UnityConsoleEntry> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        if seen.insert(entry_key(&entry)) {
            out.push(entry);
        }
    }
    out
}

/// The identity of a console entry for deduplicating repeated polls of the same output.
pub fn entry_key(entry: &UnityConsoleEntry) -> String {
    if entry.seq > 0 {
        format!("seq:{}", entry.seq)
    } else {
        format!(
            "{}|{}|{}|{}",
            level_name(entry.level),
            entry.timestamp.as_deref().unwrap_or_default(),
            entry.message,
            entry.stack_trace.as_deref().unwrap_or_default()
        )
    }
}

fn level_name(level: UnityConsoleLevel) -> &'static str {
    match level {
        UnityConsoleLevel::Log => "log",
        UnityConsoleLevel::Warning => "warning",
        UnityConsoleLevel::Error => "error",
    }
}

/// Follows the Console cursor and keeps the warning/error entries currently in the Console.
#[derive(Default)]
pub struct ConsoleTracker {
    session: Option<String>,
    cursor: Option<u64>,
    /// De-duplication keys of the entries the latest poll reported. Replaced on every poll so a
    /// long-lived session does not accumulate the keys of entries the Editor no longer returns.
    seen: BTreeSet<String>,
    retained: Vec<UnityConsoleEntry>,
    /// Diagnostic identities of `retained`, so repeated reports of one message keep one entry.
    retained_keys: BTreeSet<String>,
}

impl ConsoleTracker {
    /// The `since` cursor and session to send with the next `console get` request.
    pub fn request(&self) -> (Option<u64>, Option<String>) {
        (self.cursor, self.session.clone())
    }

    /// Applies one poll, returning newly seen output entries and the diagnostics of the retained
    /// warning and error entries. A clean poll (no retained warnings or errors) clears them.
    pub fn apply(&mut self, root: &Path, poll: ConsolePoll) -> ConsoleUpdate {
        let session_changed = matches!((&poll.session, &self.session), (Some(next), Some(current)) if next != current);
        if session_changed {
            self.seen.clear();
            self.clear_retained();
        }
        let has_warning_or_error = poll.entries.iter().any(|entry| entry.level != UnityConsoleLevel::Log);
        let empty = |counts: ConsoleCounts| counts.errors == 0 && counts.warnings == 0;
        let clean = match poll.shown {
            Some(shown) => empty(shown),
            None => !has_warning_or_error && poll.counts.is_some_and(empty),
        };
        if clean {
            self.clear_retained();
        } else {
            // A reset or dropped response is a fresh snapshot rather than a continuation.
            if poll.reset || poll.dropped || session_changed {
                self.clear_retained();
            }
            for entry in &poll.entries {
                if entry.level != UnityConsoleLevel::Log {
                    self.retain(entry);
                }
            }
        }

        let mut new_entries = Vec::new();
        let mut poll_keys = BTreeSet::new();
        for entry in &poll.entries {
            let key = entry_key(entry);
            if !poll_keys.insert(key.clone()) {
                continue;
            }
            if !self.seen.contains(&key) {
                new_entries.push(entry.clone());
            }
        }
        // Only the latest poll's entries can be returned again: drop the keys of older output.
        self.seen = poll_keys;
        if let Some(cursor) = poll.cursor {
            self.cursor = Some(cursor);
        }
        if let Some(session) = poll.session {
            self.session = Some(session);
        }
        let diagnostics = console_diagnostics(root, &self.retained);
        ConsoleUpdate { entries: new_entries, diagnostics }
    }

    fn clear_retained(&mut self) {
        self.retained.clear();
        self.retained_keys.clear();
    }

    fn retain(&mut self, entry: &UnityConsoleEntry) {
        let key = diagnostic_identity(entry);
        if self.retained_keys.insert(key) {
            self.retained.push(entry.clone());
        }
    }
}

fn diagnostic_identity(entry: &UnityConsoleEntry) -> String {
    format!("{}|{}", level_name(entry.level), diagnostic_message(entry))
}

/// Builds per-file Problems diagnostics from Console warning and error entries with workspace
/// stack frames. Repeated entries and diagnostics are listed once.
pub fn console_diagnostics(root: &Path, entries: &[UnityConsoleEntry]) -> BTreeMap<PathBuf, Vec<Diagnostic>> {
    let mut files: BTreeMap<PathBuf, Vec<Diagnostic>> = BTreeMap::new();
    let mut seen_entries = BTreeSet::new();
    for entry in entries {
        // Roslyn and Unity's compiler diagnostics already report what the C# compiler printed.
        if entry.level == UnityConsoleLevel::Log || is_compiler_message(&entry.message) {
            continue;
        }
        let Some(location) = entry_location(root, entry) else { continue };
        if !seen_entries.insert(diagnostic_identity(entry)) {
            continue;
        }
        let severity = if entry.level == UnityConsoleLevel::Warning { Severity::Warning } else { Severity::Error };
        let line = location.line.max(1) - 1;
        let column = location.column.max(1) - 1;
        let range = Range::new(Pos::new(line, column), Pos::new(line, column.saturating_add(1)));
        let message = diagnostic_message(entry);
        let path = PathBuf::from(&location.file);
        let items = files.entry(path).or_default();
        if items.iter().any(|item| item.range == range && item.severity == severity && item.message == message) {
            continue;
        }
        items.push(Diagnostic {
            range,
            severity,
            message,
            source: Some(CONSOLE_DIAGNOSTICS_SOURCE.to_owned()),
            code: None,
            unnecessary: false,
            deprecated: false,
            server: Some(CONSOLE_DIAGNOSTICS_SOURCE.to_owned()),
        });
    }
    files
}

fn entry_location(root: &Path, entry: &UnityConsoleEntry) -> Option<UnityConsoleLocation> {
    if let Some(location) = &entry.location {
        return Some(UnityConsoleLocation {
            file: resolve_location_file(root, &location.file),
            line: location.line.max(1),
            column: location.column.max(1),
        });
    }
    entry
        .stack_trace
        .as_deref()
        .and_then(|trace| parse_stack_location(root, trace))
        .or_else(|| parse_stack_location(root, &entry.message))
}

fn diagnostic_message(entry: &UnityConsoleEntry) -> String {
    if let Some(line) = entry.message.lines().map(str::trim).find(|line| !line.is_empty()) {
        return line.to_owned();
    }
    match entry.level {
        UnityConsoleLevel::Warning => "Unity warning".to_owned(),
        _ => "Unity error".to_owned(),
    }
}

fn resolve_location_file(root: &Path, file: &str) -> String {
    let normalized = file.replace('\\', "/");
    let bytes = normalized.as_bytes();
    let absolute = bytes.first() == Some(&b'/')
        || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/');
    if absolute { normalized } else { root.join(normalized).to_string_lossy().into_owned() }
}

/// The first `Assets/` or `Packages/` stack frame in `text`, resolved to a workspace file.
pub fn parse_stack_location(root: &Path, text: &str) -> Option<UnityConsoleLocation> {
    for line in text.lines() {
        if let Some(location) = parse_frame(root, line) {
            return Some(location);
        }
    }
    None
}

fn parse_frame(root: &Path, line: &str) -> Option<UnityConsoleLocation> {
    let normalized = line.replace('\\', "/");
    let marker = ["Assets/", "Packages/"].iter().filter_map(|marker| normalized.find(marker)).min()?;
    let rest = &normalized[marker..];
    let (raw_path, line_no, column) = parse_paren_location(rest)
        .or_else(|| parse_colon_location(rest))
        .or_else(|| parse_plain_path(rest).map(|path| (path, 1, 1)))?;
    let path = raw_path.trim().trim_end_matches(['.', ',', ';']);
    if path.is_empty() {
        return None;
    }
    Some(UnityConsoleLocation {
        file: root.join(path).to_string_lossy().into_owned(),
        line: line_no.max(1),
        column: column.max(1),
    })
}

/// `Assets/Scripts/Player.cs(12,5)` from compiler output.
fn parse_paren_location(rest: &str) -> Option<(&str, u32, u32)> {
    let open = rest.find('(')?;
    let raw_path = rest[..open].trim();
    if raw_path.is_empty() {
        return None;
    }
    let inside = rest[open + 1..].trim_start();
    let (line_digits, after_line) = take_digits(inside)?;
    let line: u32 = line_digits.parse().ok()?;
    let after_line = after_line.trim_start();
    let column = if let Some(after_comma) = after_line.strip_prefix(',') {
        let (col_digits, _) = take_digits(after_comma.trim_start())?;
        col_digits.parse::<u32>().ok()?
    } else if after_line.starts_with(')') {
        1
    } else {
        return None;
    };
    Some((raw_path, line, column))
}

/// `Assets/Scripts/Player.cs:12` or `Assets/Scripts/Player.cs:12:5`.
fn parse_colon_location(rest: &str) -> Option<(&str, u32, u32)> {
    for (index, _) in rest.match_indices(':') {
        let raw_path = rest[..index].trim_end();
        if raw_path.is_empty() {
            continue;
        }
        let after = &rest[index + 1..];
        let Some((line_digits, after_line)) = take_digits(after) else { continue };
        let Ok(line) = line_digits.parse::<u32>() else { continue };
        let after_line = after_line.trim_start();
        let column = if let Some(after_colon) = after_line.strip_prefix(':') {
            match take_digits(after_colon.trim_start()) {
                Some((col_digits, _)) => col_digits.parse::<u32>().unwrap_or(1),
                None => 1,
            }
        } else {
            1
        };
        return Some((raw_path, line, column));
    }
    None
}

/// A path mentioned without a line number, e.g. `Assets/Art/Player.png is missing`.
fn parse_plain_path(rest: &str) -> Option<&str> {
    let end =
        rest.find(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | ',' | '\'' | '"' | ':')).unwrap_or(rest.len());
    let path = rest[..end].trim_end_matches(['.', ',', ';']);
    (path.len() > "Assets/".len() && path.contains('.')).then_some(path)
}

/// `Assets/Scripts/Player.cs(12,5): warning CS0168: …`, as the C# compiler prints it.
fn is_compiler_message(message: &str) -> bool {
    let Some(line) = message.lines().map(str::trim).find(|line| !line.is_empty()) else { return false };
    let Some((_, rest)) = line.split_once("): ") else { return false };
    let Some(rest) = rest.strip_prefix("error ").or_else(|| rest.strip_prefix("warning ")) else { return false };
    let Some((code, _)) = rest.split_once(':') else { return false };
    let digits = code.trim_start_matches(|c: char| c.is_ascii_uppercase());
    digits.len() < code.len() && take_digits(digits).is_some_and(|(_, after)| after.is_empty())
}

fn take_digits(text: &str) -> Option<(&str, &str)> {
    let end = text.find(|c: char| !c.is_ascii_digit()).unwrap_or(text.len());
    (end > 0).then(|| (&text[..end], &text[end..]))
}

fn field<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Value> {
    let object = value.as_object()?;
    for name in names {
        if let Some(found) = object.get(*name) {
            return Some(found);
        }
    }
    object.iter().find(|(key, _)| names.iter().any(|name| key.eq_ignore_ascii_case(name))).map(|(_, value)| value)
}

fn field_str<'a>(value: &'a Value, names: &[&str]) -> Option<&'a str> {
    field(value, names).and_then(Value::as_str)
}

fn field_u64(value: &Value, names: &[&str]) -> Option<u64> {
    field(value, names)
        .and_then(|value| value.as_u64().or_else(|| value.as_i64().and_then(|number| u64::try_from(number).ok())))
}

fn field_u32(value: &Value, names: &[&str]) -> Option<u32> {
    field(value, names).and_then(Value::as_u64).and_then(|number| u32::try_from(number).ok())
}

#[cfg(test)]
mod tests;
