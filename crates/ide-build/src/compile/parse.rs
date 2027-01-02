//! Compiler output → messages. One [`OutputParser`] per build step consumes the
//! output line by line; multi-line messages (javac's source / caret lines,
//! `symbol:` / `location:` details, tsc message chains) are completed by the
//! following lines, so callers must call [`OutputParser::finish`] at the end.
//!
//! Positions are kept as printed (1-based, in the unit of the producing tool);
//! [`super::resolve`] turns them into IDE coordinates.

use ide_core::Severity;
pub(crate) use ide_core::output_encoding::strip_ansi;
use serde_json::Value;

/// Output dialect of a build step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Format {
    /// Maven: `[ERROR] /p/A.java:[12,5] msg`, plus Kotlin and javac forms.
    Maven,
    /// Gradle: javac's `A.java:12: error: msg` and Kotlin's `e: file:///p/A.kt:12:5 msg`.
    Gradle,
    /// [`Format::Gradle`] for a build of Android modules, with the messages of AAPT2, the resource
    /// and manifest mergers, KSP, R8 and D8 ([`super::android::Output`]).
    AndroidGradle,
    /// `cargo --message-format=json`.
    Cargo,
    /// `tsc`: `a.ts(12,5): error TS2322: msg` or the pretty `a.ts:12:5 - error TS2322: msg`.
    Tsc,
    /// `go build`: `./a.go:12:5: msg`.
    Go,
    /// GCC / Clang (through `cmake --build`): `src/a.cpp:12:5: error: msg`.
    Gcc,
    /// MSBuild (`dotnet build`): `C:\p\A.cs(12,5): error CS1002: msg [C:\p\App.csproj]`.
    Msbuild,
    /// UnrealBuildTool: MSVC's `C:\p\A.cpp(12,5): error C2065: msg`, its linker's
    /// `A.cpp.obj : error LNK2019: msg` and UnrealHeaderTool's `C:\p\A.h(12): Error: msg`.
    Unreal,
    /// `dotnet-t4`: `/tmp/t4-x1y2/Model.tt(12,5): ERROR: msg`, with the template copied to a temp folder.
    T4,
    /// `xcodebuild`: swiftc / clang lines like [`Format::Gcc`], their notes (`path:3:6: note:` or
    /// Swift's `` `- note: `` in the code excerpt), `App.xcodeproj: App: ld: warning: msg` and
    /// `Undefined symbols for architecture arm64:` with its indented details.
    Xcode,
}

/// What a printed column counts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ColUnit {
    /// Unicode scalar values (kotlinc, rustc).
    Char,
    /// UTF-16 code units (javac carets, tsc).
    Utf16,
    /// Bytes (go).
    Byte,
}

/// A message as printed: path as written, 1-based line / column.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RawMessage {
    pub severity: Severity,
    pub text: String,
    pub path: Option<String>,
    pub line: Option<u32>,
    pub col: Option<u32>,
    pub end_line: Option<u32>,
    pub end_col: Option<u32>,
    pub unit: ColUnit,
    pub code: Option<String>,
    /// Directory relative paths resolve against first (cargo: the package of the message).
    pub base: Option<String>,
    /// Android: the Gradle task that failed with the message, or a file of the module it is about.
    pub origin: Option<String>,
}

impl RawMessage {
    pub(super) fn new(severity: Severity, text: impl Into<String>, unit: ColUnit) -> Self {
        RawMessage {
            severity,
            text: text.into(),
            path: None,
            line: None,
            col: None,
            end_line: None,
            end_col: None,
            unit,
            code: None,
            base: None,
            origin: None,
        }
    }

    pub(super) fn at(mut self, path: &str, line: u32, col: Option<u32>) -> Self {
        self.path = Some(path.to_owned());
        self.line = Some(line);
        self.col = col;
        self
    }
}

/// What a line contributes: messages completed by it and the console text to
/// show instead of the raw line (cargo's JSON becomes the rendered diagnostic).
#[derive(Debug, Default)]
pub(crate) struct Parsed {
    pub messages: Vec<RawMessage>,
    /// `None` = show the line as is; `Some("")` = hide it.
    pub console: Option<String>,
}

/// A message waiting for its detail lines.
struct Pending {
    msg: RawMessage,
    /// javac (Gradle) prints the source line and a caret line after the header: lines still expected.
    source_lines: u8,
}

pub(crate) struct OutputParser {
    format: Format,
    pending: Option<Pending>,
    android: super::android::Output,
}

fn num(s: &str) -> Option<u32> {
    s.trim().parse().ok().filter(|n| *n > 0)
}

/// `path:12:5` / `path:12` at the start of `s` (path may contain `:` on Windows) → (path, line, col, rest).
pub(super) fn path_line_col(s: &str) -> Option<(&str, u32, Option<u32>, &str)> {
    // Scan `:` positions; the first one followed by digits and `:` / end is the line.
    let bytes = s.as_bytes();
    let mut i = 0;
    while let Some(off) = s[i..].find(':') {
        let colon = i + off;
        let digits = s[colon + 1..].bytes().take_while(u8::is_ascii_digit).count();
        let after = colon + 1 + digits;
        if colon > 0 && digits > 0 && (after == s.len() || bytes[after] == b':' || bytes[after] == b' ') {
            let path = &s[..colon];
            let line = num(&s[colon + 1..after])?;
            if after < s.len() && bytes[after] == b':' {
                let cdigits = s[after + 1..].bytes().take_while(u8::is_ascii_digit).count();
                if cdigits > 0 {
                    let end = after + 1 + cdigits;
                    return Some((path, line, num(&s[after + 1..end]), &s[end..]));
                }
            }
            return Some((path, line, None, &s[after..]));
        }
        i = colon + 1;
    }
    None
}

fn looks_like_source_path(p: &str) -> bool {
    // Reject leading prose, but allow spaces after a path separator (e.g. C:\Users\Jane Doe).
    let first = p.split(['/', '\\']).next().unwrap_or_default();
    !first.contains(' ') && p.rsplit(['/', '\\']).next().is_some_and(|name| name.contains('.'))
}

/// `[12,5] msg` (Maven) → (12, 5, msg).
fn bracket_pos(s: &str) -> Option<(u32, Option<u32>, &str)> {
    let inner = s.strip_prefix('[')?;
    let (pos, rest) = inner.split_once(']')?;
    let (line, col) = match pos.split_once(',') {
        Some((l, c)) => (num(l)?, num(c)),
        None => (num(pos)?, None),
    };
    Some((line, col, rest.trim_start()))
}

/// `/C:/p/A.java` → `C:/p/A.java`: Maven and file URIs put a `/` before the drive letter on Windows.
/// Joined as is, it would become the drive-relative `C:p/A.java`.
fn drive_path(p: &str) -> &str {
    let b = p.as_bytes();
    if b.len() > 2 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' { &p[1..] } else { p }
}

/// `file:///p/A.kt` → `/p/A.kt` (percent-decoded).
fn from_file_uri(s: &str) -> String {
    let Some(rest) = s.strip_prefix("file://") else { return s.to_owned() };
    let hex = |b: u8| (b as char).to_digit(16).and_then(|d| u8::try_from(d).ok());
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let (Some(h), Some(l)) = (bytes.get(i + 1).and_then(|b| hex(*b)), bytes.get(i + 2).and_then(|b| hex(*b)))
        {
            out.push(h * 16 + l);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    drive_path(&String::from_utf8_lossy(&out)).to_owned()
}

/// Kotlin: `file:///p/A.kt:12:5 msg` or `/p/A.kt: (12, 5): msg`, after the `e: ` / `w: ` prefix.
fn kotlin_location(s: &str, severity: Severity) -> Option<RawMessage> {
    if let Some((path, rest)) = s.split_once(": (") {
        let (pos, msg) = rest.split_once(')')?;
        let (l, c) = pos.split_once(',')?;
        let msg = msg.trim_start_matches(':').trim();
        return Some(RawMessage::new(severity, msg, ColUnit::Char).at(&from_file_uri(path), num(l)?, num(c)));
    }
    let (path, line, col, rest) = path_line_col(s)?;
    let msg = rest.trim_start_matches(':').trim();
    if !looks_like_source_path(path) || msg.is_empty() {
        return None;
    }
    Some(RawMessage::new(severity, msg, ColUnit::Char).at(&from_file_uri(path), line, col))
}

pub(super) fn kotlin_line(line: &str) -> Option<RawMessage> {
    let (severity, rest) = if let Some(r) = line.strip_prefix("e: ") {
        (Severity::Error, r)
    } else {
        let r = line.strip_prefix("w: ")?;
        (Severity::Warning, r)
    };
    kotlin_location(rest, severity)
}

/// javac: `A.java:12: error: msg` / `A.java:12: warning: [deprecation] msg`
/// (and localized javac prefixes such as Chinese/Japanese `错误:` / `錯誤:` / `エラー:` / `警告:`).
fn javac_header(line: &str) -> Option<RawMessage> {
    let (path, ln, col, rest) = path_line_col(line)?;
    looks_like_source_path(path).then(|| javac_message(path, ln, col, rest))?
}

/// The message after javac's `A.java:12`.
pub(super) fn javac_message(path: &str, ln: u32, col: Option<u32>, rest: &str) -> Option<RawMessage> {
    let rest = rest.trim_start_matches(':').trim_start();
    let (severity, msg) = ["error:", "错误:", "錯誤:", "エラー:"]
        .into_iter()
        .find_map(|prefix| rest.strip_prefix(prefix).map(|m| (Severity::Error, m)))
        .or_else(|| {
            ["warning:", "警告:"]
                .into_iter()
                .find_map(|prefix| rest.strip_prefix(prefix).map(|m| (Severity::Warning, m)))
        })?;
    Some(RawMessage::new(severity, msg.trim(), ColUnit::Char).at(path, ln, col))
}

/// Maven: `[ERROR] /p/A.java:[12,5] msg`, `[WARNING] …`, and Kotlin / javac forms after the level.
fn maven_line(line: &str) -> Option<RawMessage> {
    let (severity, rest) = if let Some(r) = line.strip_prefix("[ERROR] ") {
        (Severity::Error, r)
    } else {
        let r = line.strip_prefix("[WARNING] ")?;
        (Severity::Warning, r)
    };
    let rest = rest.trim_start();
    if let Some((path, pos)) = rest.split_once(":[")
        && looks_like_source_path(path)
        && let Some((ln, col, msg)) = bracket_pos(&format!("[{pos}"))
    {
        return Some(RawMessage::new(severity, msg, ColUnit::Char).at(drive_path(path), ln, col));
    }
    if let Some(m) = kotlin_line(rest) {
        return Some(m);
    }
    if rest.starts_with("file://") || rest.contains(": (") {
        return kotlin_location(rest, severity);
    }
    None
}

/// tsc: `a.ts(12,5): error TS2322: msg` or `a.ts:12:5 - error TS2322: msg`.
fn tsc_line(line: &str) -> Option<RawMessage> {
    let (path, ln, col, rest) = if let Some(open) = line.find('(')
        && let Some(close) = line[open..].find("):")
    {
        let (l, c) = line[open + 1..open + close].split_once(',')?;
        (&line[..open], num(l)?, num(c), &line[open + close + 2..])
    } else {
        let (path, ln, col, rest) = path_line_col(line)?;
        (path, ln, col, rest.strip_prefix(" -")?)
    };
    if !looks_like_source_path(path) {
        return None;
    }
    let rest = rest.trim_start();
    let (severity, rest) = if let Some(r) = rest.strip_prefix("error") {
        (Severity::Error, r)
    } else {
        let r = rest.strip_prefix("warning")?;
        (Severity::Warning, r)
    };
    let (code, msg) = match rest.trim_start().split_once(':') {
        Some((code, msg)) if code.starts_with("TS") => (Some(code.to_owned()), msg.trim()),
        _ => (None, rest.trim_start_matches(':').trim()),
    };
    let mut m = RawMessage::new(severity, msg, ColUnit::Utf16).at(path.trim(), ln, col);
    m.code = code;
    Some(m)
}

/// MSBuild's canonical form: `path(12,5): error CS1002: msg [project]`, `path(12,5,12,9): …`,
/// or `path : error NU1101: msg [project]` for a project-level message (no position).
/// The path may contain spaces (`C:\Users\Jane Doe\…`); "error" / "warning" are never localized.
fn msbuild_line(line: &str) -> Option<RawMessage> {
    let line = line.trim();
    // The project the message came from, appended by the console logger.
    let line = match line.rfind(" [") {
        Some(i) if line.ends_with(']') => &line[..i],
        _ => line,
    };
    let (head, severity, rest) =
        [(" error ", Severity::Error), (" warning ", Severity::Warning)].into_iter().find_map(|(word, severity)| {
            let i = line.find(&format!(":{word}"))?;
            Some((&line[..i], severity, &line[i + word.len() + 1..]))
        })?;
    let (code, msg) = rest.split_once(':')?;
    let code = code.trim();
    if code.is_empty() || code.contains(' ') {
        return None;
    }
    let head = head.trim_end();
    let (path, pos) = match head.strip_suffix(')').and_then(|h| h.rsplit_once('(')) {
        Some((path, pos)) => (path, pos.split(',').map(num).collect::<Vec<_>>()),
        None => (head, Vec::new()),
    };
    let at = |i: usize| pos.get(i).copied().flatten();
    // `MSBUILD : error MSB1009` and the like name no file.
    let file = path.rsplit(['/', '\\']).next().is_some_and(|n| n.contains('.'));
    let mut m = RawMessage::new(severity, msg.trim(), ColUnit::Utf16);
    if file {
        m.path = Some(path.trim().to_owned());
        (m.line, m.col, m.end_line, m.end_col) = (at(0), at(1), at(2), at(3));
    }
    m.code = Some(code.to_owned());
    Some(m)
}

/// Text after the `[2027.01.02-12.58.08:644][  0]` of an Unreal Editor log line.
fn unreal_log(line: &str) -> Option<&str> {
    let (time, rest) = line.strip_prefix('[')?.split_once("][")?;
    let (frame, text) = rest.split_once(']')?;
    (time.starts_with(|c: char| c.is_ascii_digit()) && frame.trim().parse::<u32>().is_ok()).then_some(text)
}

fn unreal_line(line: &str) -> Option<RawMessage> {
    let line = line.trim();
    if let Some(log) = unreal_log(line) {
        let (category, rest) = log.split_once(": ")?;
        let (severity, text) = match rest.split_once(": ")? {
            ("Error", text) => (Severity::Error, text),
            ("Warning", text) => (Severity::Warning, text),
            _ => return None,
        };
        return Some(RawMessage::new(severity, format!("{category}: {}", text.trim()), ColUnit::Utf16));
    }
    let words = [
        (": fatal error ", Severity::Error),
        (": error ", Severity::Error),
        (": warning ", Severity::Warning),
        (": error: ", Severity::Error),
        (": warning: ", Severity::Warning),
        (": Error: ", Severity::Error),
        (": Warning: ", Severity::Warning),
    ];
    let (at, word, severity) = words
        .into_iter()
        .filter_map(|(word, severity)| Some((line.find(word)?, word, severity)))
        .min_by_key(|w| w.0)?;
    let (head, rest) = (line[..at].trim_end(), &line[at + word.len()..]);
    // Clang and UnrealHeaderTool print no code.
    let (code, text) = if word.ends_with(": ") {
        (None, rest)
    } else {
        let (code, text) = rest.split_once(':').filter(|(code, _)| !code.is_empty() && !code.contains(' '))?;
        (Some(code.to_owned()), text)
    };
    let mut m = RawMessage::new(severity, text.trim(), ColUnit::Utf16);
    m.code = code;
    match head.strip_suffix(')').and_then(|h| h.rsplit_once('(')) {
        Some((path, pos)) => {
            let mut pos = pos.split(',').map(num);
            m.line = Some(pos.next().flatten()?);
            m.col = pos.next().flatten();
            m.path = Some(path.trim().to_owned());
        }
        // The linker names an object file or a library, which has no source to open.
        None if m.code.is_some() => m.text = format!("{head}: {}", m.text),
        None => return None,
    }
    Some(m)
}

/// dotnet-t4: `<path>(12,5): ERROR: msg` or `WARNING:`. `t4` runs a copy of the template in a `t4-*`
/// folder under the temp directory, so a path there is reduced to the file name, which resolves against the
/// template's folder (the step's working directory).
fn t4_line(line: &str) -> Option<RawMessage> {
    let line = line.trim();
    let (head, severity, msg) = [(": ERROR: ", Severity::Error), (": WARNING: ", Severity::Warning)]
        .into_iter()
        .find_map(|(word, severity)| line.find(word).map(|i| (&line[..i], severity, &line[i + word.len()..])))?;
    let (path, pos) = match head.strip_suffix(')').and_then(|h| h.rsplit_once('(')) {
        Some((path, pos)) => (path, pos.split(',').map(num).collect::<Vec<_>>()),
        None => (head, Vec::new()),
    };
    // The copy lives in a `t4-<random>` folder (its parent can be a short 8.3 path on Windows); split
    // on both separators so the same line is read the same on every platform.
    let mut parts = path.rsplit(['/', '\\']);
    let (name, folder) = (parts.next().unwrap_or(path), parts.next().unwrap_or(""));
    let mut m = RawMessage::new(severity, msg.trim(), ColUnit::Utf16);
    m.path = Some(if folder.starts_with("t4-") { name } else { path }.to_owned());
    (m.line, m.col) = (pos.first().copied().flatten(), pos.get(1).copied().flatten());
    Some(m)
}

/// go: `./a.go:12:5: msg` (errors only; `go vet` style `a.go:12: msg` too).
fn go_line(line: &str) -> Option<RawMessage> {
    let (path, ln, col, rest) = path_line_col(line)?;
    if !path.ends_with(".go") && !path.ends_with(".s") {
        return None;
    }
    let msg = rest.strip_prefix(':')?.trim();
    (!msg.is_empty()).then(|| RawMessage::new(Severity::Error, msg, ColUnit::Byte).at(path, ln, col))
}

/// A GCC / Clang diagnostic line; notes and the context lines after it are left as output.
fn gcc_line(line: &str) -> Option<RawMessage> {
    let (path, ln, col, rest) = path_line_col(line)?;
    let rest = rest.strip_prefix(':')?.trim_start();
    let (severity, msg) =
        [("fatal error:", Severity::Error), ("error:", Severity::Error), ("warning:", Severity::Warning)]
            .into_iter()
            .find_map(|(prefix, severity)| rest.strip_prefix(prefix).map(|m| (severity, m.trim())))?;
    (!msg.is_empty()).then(|| RawMessage::new(severity, msg, ColUnit::Byte).at(path, ln, col))
}

const UNDEFINED_SYMBOLS: &str = "Undefined symbols";

/// An `xcodebuild` message: a compiler line, a linker / build-system line without a location, or
/// the start of an undefined symbols list. Its architecture is dropped: every one prints the same.
fn xcode_line(line: &str) -> Option<RawMessage> {
    if let Some(m) = gcc_line(line) {
        return Some(m);
    }
    if line.starts_with("Undefined symbols for architecture ") {
        return Some(RawMessage::new(Severity::Error, UNDEFINED_SYMBOLS, ColUnit::Byte));
    }
    // `/p/App.xcodeproj: App: ld: warning: msg`, `error: msg`, `xcodebuild: error: msg`.
    let rest = [".xcodeproj: ", ".xcworkspace: "]
        .into_iter()
        .find_map(|c| line.find(c).map(|i| &line[i + c.len()..]))
        .or_else(|| (!line.starts_with(char::is_whitespace)).then_some(line))?;
    let (severity, msg) =
        [("error: ", Severity::Error), ("warning: ", Severity::Warning)].into_iter().find_map(|(word, severity)| {
            let at = rest.match_indices(word).map(|(i, _)| i).find(|&i| i == 0 || rest[..i].ends_with(": "))?;
            // Only `tool: ` / `target: ` words may come before the severity, not a sentence.
            rest[..at].split(": ").all(|w| !w.contains(' ')).then(|| (severity, rest[at + word.len()..].trim()))
        })?;
    (!msg.is_empty()).then(|| RawMessage::new(severity, msg, ColUnit::Byte))
}

/// Whether `line` belongs to the pending `xcodebuild` message (and is folded into it).
fn xcode_detail(msg: &mut RawMessage, line: &str) -> bool {
    let t = line.trim_start();
    // A `note:` with a location, as clang and `-diagnostic-style llvm` print it.
    if let Some((_, _, _, rest)) = path_line_col(line)
        && let Some(note) = rest.strip_prefix(':').and_then(|r| r.trim_start().strip_prefix("note:"))
    {
        msg.text.push_str("\nnote: ");
        msg.text.push_str(note.trim());
        return true;
    }
    // The code excerpt: ` 9 |     switch s {`, `   |     `- note: add missing case`.
    let excerpt = t.trim_start_matches(|c: char| c.is_ascii_digit()).trim_start().starts_with('|');
    if excerpt {
        if let Some(i) = t.find("- note: ") {
            msg.text.push_str("\nnote: ");
            msg.text.push_str(t[i + "- note: ".len()..].trim());
        }
        return true;
    }
    if msg.text.starts_with(UNDEFINED_SYMBOLS) && t.len() < line.len() && !t.is_empty() {
        msg.text.push('\n');
        msg.text.push_str(t);
        return true;
    }
    false
}

/// rustc's JSON diagnostic (`reason: compiler-message`) → message and its rendered text.
fn cargo_json(v: &Value) -> Option<(Option<RawMessage>, String)> {
    if v.get("reason")?.as_str()? != "compiler-message" {
        return Some((None, String::new()));
    }
    let msg = v.get("message")?;
    let rendered = msg.get("rendered").and_then(Value::as_str).unwrap_or_default().trim_end().to_owned();
    let severity = match msg.get("level")?.as_str()? {
        "error" | "error: internal compiler error" => Severity::Error,
        "warning" => Severity::Warning,
        "note" | "help" => Severity::Info,
        _ => return Some((None, rendered)),
    };
    let text = msg.get("message")?.as_str()?.to_owned();
    let span = msg
        .get("spans")
        .and_then(Value::as_array)
        .and_then(|s| s.iter().find(|s| s.get("is_primary").and_then(Value::as_bool) == Some(true)));
    let Some(span) = span else {
        // Span-less summaries ("2 warnings emitted", "aborting due to…") repeat the real messages.
        let summary = text.starts_with("aborting due to")
            || text.ends_with("emitted")
            || text.contains("generated") && text.contains("warning");
        let keep = severity == Severity::Error && !summary;
        return Some((keep.then(|| RawMessage::new(severity, text, ColUnit::Char)), rendered));
    };
    let u = |k: &str| span.get(k).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok());
    let mut m = RawMessage::new(severity, text, ColUnit::Char).at(
        span.get("file_name")?.as_str()?,
        u("line_start")?,
        u("column_start"),
    );
    m.end_line = u("line_end");
    m.end_col = u("column_end");
    m.code = msg.get("code").and_then(|c| c.get("code")).and_then(Value::as_str).map(str::to_owned);
    m.base = v
        .get("manifest_path")
        .and_then(Value::as_str)
        .and_then(|p| std::path::Path::new(p).parent())
        .map(|p| p.to_string_lossy().into_owned());
    Some((Some(m), rendered))
}

impl OutputParser {
    pub(crate) fn new(format: Format) -> Self {
        OutputParser { format, pending: None, android: Default::default() }
    }

    fn flush(&mut self, out: &mut Vec<RawMessage>) {
        if let Some(p) = self.pending.take()
            && !(self.format == Format::AndroidGradle && super::android::is_noise(&p.msg))
        {
            out.push(p.msg);
        }
    }

    /// Source, caret and detail lines that belong to the pending message; `true` when consumed.
    fn continue_pending(&mut self, line: &str) -> bool {
        let format = self.format;
        let Some(p) = &mut self.pending else { return false };
        // Gradle prints its task headers on the other stream: one may come between a message's lines.
        if format == Format::AndroidGradle && line.starts_with("> Task ") {
            return true;
        }
        // So may another tool's message, where javac's source line is expected.
        if format == Format::AndroidGradle && super::android::starts_message(line) {
            return false;
        }
        if p.source_lines > 0 {
            let t = line.trim_end();
            if t.trim_start() == "^" {
                if p.msg.col.is_none() {
                    // javac pads the caret with one space per UTF-16 code unit, preserving tabs.
                    p.msg.col = u32::try_from(t.chars().count()).ok();
                    p.msg.unit = ColUnit::Utf16;
                }
                p.source_lines = 0;
                return true;
            }
            if p.source_lines == 2 {
                p.source_lines = 1;
                return true;
            }
            p.source_lines = 0;
        }
        // Maven repeats compiler messages in its failure summary with every line prefixed.
        let body = match format {
            Format::Maven => line
                .strip_prefix("[ERROR]")
                .or_else(|| line.strip_prefix("[WARNING]"))
                .map_or(line, |r| r.strip_prefix(' ').unwrap_or(r)),
            _ => line,
        };
        if format == Format::Xcode {
            return xcode_detail(&mut p.msg, line);
        }
        if matches!(format, Format::Maven | Format::Gradle | Format::AndroidGradle | Format::Tsc)
            && (body.starts_with("  ") || format == Format::AndroidGradle && body.starts_with('\t'))
            && !body.trim().is_empty()
        {
            // A manifest merger message has no text on its first line.
            if !p.msg.text.is_empty() {
                p.msg.text.push('\n');
            }
            p.msg.text.push_str(body.trim());
            return true;
        }
        false
    }

    pub(crate) fn feed(&mut self, raw: &str) -> Parsed {
        let line = strip_ansi(raw);
        let mut out = Parsed::default();
        if self.format == Format::Cargo {
            if line.starts_with('{')
                && let Ok(v) = serde_json::from_str::<Value>(&line)
            {
                let (msg, rendered) = cargo_json(&v).unwrap_or_default();
                out.messages.extend(msg);
                out.console = Some(if rendered.is_empty() { String::new() } else { format!("{rendered}\n") });
            }
            return out;
        }
        if self.continue_pending(&line) {
            return out;
        }
        self.flush(&mut out.messages);
        if self.format == Format::AndroidGradle
            && let Some(messages) = self.android.feed(&line)
        {
            out.messages.extend(messages);
            return out;
        }
        let parsed = match self.format {
            Format::Maven => maven_line(&line),
            Format::Gradle => javac_header(&line).or_else(|| kotlin_line(&line)),
            Format::AndroidGradle => super::android::compiler_line(&line),
            Format::Tsc => tsc_line(&line),
            Format::Go => go_line(&line),
            Format::Gcc => gcc_line(&line),
            Format::Msbuild => msbuild_line(&line),
            Format::Unreal => unreal_line(&line),
            Format::T4 => t4_line(&line),
            Format::Xcode => xcode_line(&line),
            Format::Cargo => None,
        };
        if let Some(msg) = parsed {
            let javac = matches!(self.format, Format::Gradle | Format::AndroidGradle)
                && !msg.text.is_empty()
                && msg.unit == ColUnit::Char
                && !line.starts_with("e: ")
                && !line.starts_with("w: ");
            self.pending = Some(Pending { msg, source_lines: if javac { 2 } else { 0 } });
        }
        out
    }

    pub(crate) fn finish(&mut self) -> Vec<RawMessage> {
        let mut out = Vec::new();
        self.flush(&mut out);
        out.extend(self.android.finish());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(format: Format, text: &str) -> Vec<RawMessage> {
        let mut p = OutputParser::new(format);
        let mut out = Vec::new();
        for line in text.lines() {
            out.extend(p.feed(line).messages);
        }
        out.extend(p.finish());
        out
    }

    fn pos(m: &RawMessage) -> (Severity, &str, u32, Option<u32>) {
        (m.severity, m.path.as_deref().unwrap(), m.line.unwrap(), m.col)
    }

    #[test]
    fn maven_javac() {
        let out = parse(
            Format::Maven,
            "[INFO] --- compiler:3.13.0:compile (default-compile) @ demo ---\n\
             [ERROR] COMPILATION ERROR : \n\
             [ERROR] /p/src/main/java/a/A.java:[12,5] cannot find symbol\n\
             \x20 symbol:   class Foo\n\
             \x20 location: class a.A\n\
             [WARNING] /p/src/main/java/a/B.java:[3,8] [deprecation] old() in a.C has been deprecated\n\
             [INFO] 1 error\n\
             [ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.13.0:compile\n",
        );
        assert_eq!(out.len(), 2, "{out:?}");
        assert_eq!(pos(&out[0]), (Severity::Error, "/p/src/main/java/a/A.java", 12, Some(5)));
        assert_eq!(out[0].text, "cannot find symbol\nsymbol:   class Foo\nlocation: class a.A");
        assert_eq!(pos(&out[1]), (Severity::Warning, "/p/src/main/java/a/B.java", 3, Some(8)));
        assert_eq!(out[1].unit, ColUnit::Char);
    }

    #[test]
    fn maven_windows_paths_drop_the_slash_before_the_drive() {
        let out = parse(
            Format::Maven,
            "[ERROR] /C:/dev/p/src/main/java/a/A.java:[18,41] package a.b does not exist\n\
             [ERROR] C:\\dev\\p\\B.java:[3,8] cannot find symbol\n\
             [ERROR] file:///C:/dev/p/K.kt:4:9 Unresolved reference 'x'.\n",
        );
        assert_eq!(out.len(), 3, "{out:?}");
        assert_eq!(pos(&out[0]), (Severity::Error, "C:/dev/p/src/main/java/a/A.java", 18, Some(41)));
        assert_eq!(pos(&out[1]), (Severity::Error, "C:\\dev\\p\\B.java", 3, Some(8)));
        assert_eq!(pos(&out[2]), (Severity::Error, "C:/dev/p/K.kt", 4, Some(9)));
    }

    #[test]
    fn maven_detail_lines_with_level_prefix_and_kotlin() {
        let out = parse(
            Format::Maven,
            "[ERROR] /p/A.java:[7,20] incompatible types: String cannot be converted to int\n\
             [ERROR] -> [Help 1]\n\
             [ERROR] file:///p/src/K%20t.kt:4:9 Unresolved reference 'x'.\n\
             [WARNING] /p/src/K.kt: (2, 3): Variable 'y' is never used\n",
        );
        assert_eq!(out.len(), 3, "{out:?}");
        assert_eq!(out[0].text, "incompatible types: String cannot be converted to int");
        assert_eq!(pos(&out[1]), (Severity::Error, "/p/src/K t.kt", 4, Some(9)));
        assert_eq!(pos(&out[2]), (Severity::Warning, "/p/src/K.kt", 2, Some(3)));
        assert_eq!(out[2].text, "Variable 'y' is never used");
    }

    #[test]
    fn compiler_paths_with_spaces_keep_their_locations() {
        let javac = parse(
            Format::Gradle,
            "/work/my project/src/Example.java:1: error: cannot find symbol\nclass Example { Missing field; }\n                ^\n",
        );
        assert_eq!(javac.len(), 1);
        assert_eq!(pos(&javac[0]), (Severity::Error, "/work/my project/src/Example.java", 1, Some(17)));

        let maven = parse(Format::Maven, "[WARNING] C:\\Users\\Jane Doe\\A.java:[3,8] unchecked conversion\n");
        assert_eq!(maven.len(), 1);
        assert_eq!(pos(&maven[0]), (Severity::Warning, "C:\\Users\\Jane Doe\\A.java", 3, Some(8)));
        assert!(parse(Format::Maven, "[ERROR] Failed to compile src/A.java:[3,8] error\n").is_empty());

        let kotlin = parse(Format::Gradle, "e: src/my module/A.kt:4:9 Unresolved reference 'x'.\n");
        assert_eq!(pos(&kotlin[0]), (Severity::Error, "src/my module/A.kt", 4, Some(9)));
        let ts = parse(Format::Tsc, "src/my module/A.ts(2,7): error TS2304: Cannot find name 'x'.\n");
        assert_eq!(pos(&ts[0]), (Severity::Error, "src/my module/A.ts", 2, Some(7)));
    }

    #[test]
    fn javac_caret_after_a_supplementary_character_is_already_utf16() {
        let source = r#"class Example { String s = "😀"; Missing value; }"#;
        let log = format!("/p/Example.java:1: error: cannot find symbol\n{source}\n{}^\n", " ".repeat(33));
        for format in [Format::Gradle, Format::AndroidGradle] {
            let out = parse(format, &log);
            let msg = &out[0];
            let column = crate::compile::utf16_col(Some(source), msg.col.unwrap(), msg.unit);
            assert_eq!(column, 33);
        }
    }

    #[test]
    fn gradle_javac_with_caret_column() {
        let out = parse(
            Format::Gradle,
            "> Task :compileJava\n\
             /p/src/main/java/a/A.java:12: error: cannot find symbol\n\
             \x20       Foo foo = new Foo();\n\
             \x20       ^\n\
             \x20 symbol:   class Foo\n\
             \x20 location: class A\n\
             /p/src/main/java/a/A.java:20: warning: [removal] finalize() has been deprecated\n\
             \x20   protected void finalize() {}\n\
             \x20                  ^\n\
             1 error\n\
             1 warning\n\
             > Task :compileJava FAILED\n",
        );
        assert_eq!(out.len(), 2, "{out:?}");
        assert_eq!(pos(&out[0]), (Severity::Error, "/p/src/main/java/a/A.java", 12, Some(9)));
        assert_eq!(out[0].text, "cannot find symbol\nsymbol:   class Foo\nlocation: class A");
        assert_eq!(pos(&out[1]), (Severity::Warning, "/p/src/main/java/a/A.java", 20, Some(20)));
        assert_eq!(out[1].text, "[removal] finalize() has been deprecated");
    }

    #[test]
    fn localized_javac_errors_and_warnings() {
        let out = parse(
            Format::Gradle,
            "/p/src/A.java:12: 错误: 找不到符号\n\
             \x20       Foo foo = new Foo();\n\
             \x20       ^\n\
             \x20 符号:   类 Foo\n\
             \x20 位置: 类 A\n\
             /p/src/B.java:5: 錯誤: 需要 ';'\n\
             \x20   int x = 1\n\
             \x20            ^\n\
             /p/src/C.java:8: 警告: [deprecation] old() 已过时\n\
             \x20   old();\n\
             \x20   ^\n",
        );
        assert_eq!(out.len(), 3, "{out:?}");
        assert_eq!(pos(&out[0]), (Severity::Error, "/p/src/A.java", 12, Some(9)));
        assert_eq!(out[0].text, "找不到符号\n符号:   类 Foo\n位置: 类 A");
        assert_eq!(pos(&out[1]), (Severity::Error, "/p/src/B.java", 5, Some(14)));
        assert_eq!(out[1].text, "需要 ';'");
        assert_eq!(pos(&out[2]), (Severity::Warning, "/p/src/C.java", 8, Some(5)));
        assert_eq!(out[2].text, "[deprecation] old() 已过时");
    }

    #[test]
    fn gradle_kotlin() {
        let out = parse(
            Format::Gradle,
            "> Task :app:compileKotlin FAILED\n\
             e: file:///p/app/src/main/kotlin/Main.kt:12:5 Unresolved reference: foo\n\
             w: file:///p/app/src/main/kotlin/Main.kt:3:9 Parameter 'args' is never used\n\
             e: Compilation error. See log for more details\n",
        );
        assert_eq!(out.len(), 2, "{out:?}");
        assert_eq!(pos(&out[0]), (Severity::Error, "/p/app/src/main/kotlin/Main.kt", 12, Some(5)));
        assert_eq!(out[0].text, "Unresolved reference: foo");
        assert_eq!(pos(&out[1]), (Severity::Warning, "/p/app/src/main/kotlin/Main.kt", 3, Some(9)));
    }

    #[test]
    fn cargo_json_messages() {
        let err = r#"{"reason":"compiler-message","package_id":"p 0.1.0","manifest_path":"/w/crates/p/Cargo.toml","target":{},"message":{"rendered":"error[E0425]: cannot find value `x`\n --> src/main.rs:2:5\n","$message_type":"diagnostic","children":[],"code":{"code":"E0425","explanation":null},"level":"error","message":"cannot find value `x` in this scope","spans":[{"byte_end":20,"byte_start":19,"column_end":6,"column_start":5,"expansion":null,"file_name":"src/main.rs","is_primary":true,"label":null,"line_end":2,"line_start":2,"suggested_replacement":null,"suggestion_applicability":null,"text":[]}]}}"#;
        let summary = r#"{"reason":"compiler-message","manifest_path":"/w/Cargo.toml","message":{"rendered":"error: aborting due to 1 previous error\n","children":[],"code":null,"level":"error","message":"aborting due to 1 previous error","spans":[]}}"#;
        let artifact = r#"{"reason":"compiler-artifact","package_id":"p"}"#;
        let mut p = OutputParser::new(Format::Cargo);
        let a = p.feed(err);
        assert_eq!(a.console.as_deref(), Some("error[E0425]: cannot find value `x`\n --> src/main.rs:2:5\n"));
        let m = &a.messages[0];
        assert_eq!(pos(m), (Severity::Error, "src/main.rs", 2, Some(5)));
        assert_eq!((m.end_line, m.end_col, m.code.as_deref()), (Some(2), Some(6), Some("E0425")));
        assert_eq!(m.base.as_deref(), Some("/w/crates/p"));
        let s = p.feed(summary);
        assert!(s.messages.is_empty());
        assert_eq!(s.console.as_deref(), Some("error: aborting due to 1 previous error\n"));
        let a = p.feed(artifact);
        assert!(a.messages.is_empty() && a.console.as_deref() == Some(""));
        let plain = p.feed("   Compiling p v0.1.0 (/w/crates/p)");
        assert!(plain.messages.is_empty() && plain.console.is_none());
    }

    #[test]
    fn msbuild_canonical_messages() {
        let out = parse(
            Format::Msbuild,
            "  Determining projects to restore...\n\
             C:\\Users\\Jane Doe\\App\\Program.cs(12,5): error CS1002: ; expected [C:\\Users\\Jane Doe\\App\\App.csproj]\n\
             /p/App/Models/User.cs(3,8,3,12): warning CS0168: The variable 'e' is declared but never used [/p/App/App.csproj]\n\
             /p/App/App.csproj : error NU1101: Unable to find package Foo. [/p/App/App.csproj]\n\
             MSBUILD : error MSB1009: Project file does not exist.\n\
             Build FAILED.\n",
        );
        assert_eq!(out.len(), 4, "{out:?}");
        assert_eq!(pos(&out[0]), (Severity::Error, "C:\\Users\\Jane Doe\\App\\Program.cs", 12, Some(5)));
        assert_eq!((out[0].code.as_deref(), out[0].text.as_str()), (Some("CS1002"), "; expected"));
        assert_eq!(pos(&out[1]), (Severity::Warning, "/p/App/Models/User.cs", 3, Some(8)));
        assert_eq!((out[1].end_line, out[1].end_col), (Some(3), Some(12)));
        assert_eq!((out[2].path.as_deref(), out[2].line), (Some("/p/App/App.csproj"), None));
        assert_eq!(out[2].text, "Unable to find package Foo.");
        assert_eq!((out[3].path.as_deref(), out[3].code.as_deref()), (None, Some("MSB1009")));
    }

    #[test]
    fn unreal_cook_messages_are_listed_once() {
        let out = parse(
            Format::Unreal,
            "[2027.01.02-12.58.08:644][  0]LogTemp: Error: Cook problem: 42\n\
             [2027.01.02-12.58.09:001][ 12]LogCook: Warning: Unable to find package /Game/Map\n\
             [2027.01.02-12.58.17:803][  0]LogInit: Display: Warning/Error Summary (Unique only)\n\
             [2027.01.02-12.58.17:803][  0]LogInit: Display: LogTemp: Error: Cook problem: 42\n\
             [2027.01.02-12.58.17:803][  0]LogInit: Display: Failure - 1 error(s), 1 warning(s)\n\
             [2027.01.02-12.58.18:253][  0]LogShaderCompilers: Display: Exiting\n",
        );
        let found: Vec<_> = out.iter().map(|m| (m.severity, m.text.as_str(), m.path.as_deref())).collect();
        let warning = "LogCook: Unable to find package /Game/Map";
        assert_eq!(found, [(Severity::Error, "LogTemp: Cook problem: 42", None), (Severity::Warning, warning, None)]);
    }

    #[test]
    fn unreal_compiler_linker_and_header_tool_messages() {
        let out = parse(
            Format::Unreal,
            "[1/4] Compile [x64] Probe.cpp\n\
             C:\\My Games\\Probe\\Source\\Probe.cpp(12,5): error C2065: 'Foo': undeclared identifier\n\
             \x20   Foo = 1;\n\
             \x20   ^\n\
             C:\\My Games\\Probe\\Source\\Probe.cpp(3,10): fatal error C1083: Cannot open include file: 'X.h': No such file or directory\n\
             C:\\My Games\\Probe\\Source\\Probe.cpp(7,1): note: see declaration of 'Bar'\n\
             C:\\My Games\\Probe\\Source\\Probe.h(9): Error: Unrecognized type 'FFoo'\n\
             C:\\My Games\\Probe\\Source\\Probe.cpp(20,2): warning C4996: 'Old': deprecated\n\
             Module.Probe.cpp.obj : error LNK2019: unresolved external symbol \"void Bar()\"\n\
             UnrealEditor-Probe.dll : fatal error LNK1120: 1 unresolved externals\n\
             Result: Failed (OtherCompilationError)\n",
        );
        assert_eq!(out.len(), 6, "{out:?}");
        let cpp = "C:\\My Games\\Probe\\Source\\Probe.cpp";
        assert_eq!(pos(&out[0]), (Severity::Error, cpp, 12, Some(5)));
        assert_eq!((out[0].code.as_deref(), out[0].text.as_str()), (Some("C2065"), "'Foo': undeclared identifier"));
        assert_eq!(pos(&out[1]), (Severity::Error, cpp, 3, Some(10)));
        assert_eq!(out[1].text, "Cannot open include file: 'X.h': No such file or directory");
        assert_eq!(pos(&out[2]), (Severity::Error, "C:\\My Games\\Probe\\Source\\Probe.h", 9, None));
        assert_eq!((out[2].code.as_deref(), out[2].text.as_str()), (None, "Unrecognized type 'FFoo'"));
        assert_eq!(pos(&out[3]), (Severity::Warning, cpp, 20, Some(2)));
        assert_eq!(out[4].path, None);
        assert_eq!(out[4].text, "Module.Probe.cpp.obj: unresolved external symbol \"void Bar()\"");
        assert_eq!((out[5].path.as_deref(), out[5].code.as_deref()), (None, Some("LNK1120")));
    }

    #[test]
    fn t4_errors_name_the_template_not_its_temp_copy() {
        let out = parse(
            Format::T4,
            "Processing 'Model.tt' failed.\n\
             /var/folders/j2/T/t4-SMi5th/Model.tt(2,10): ERROR: Cannot implicitly convert type 'string' to 'int'\n\
             /p/Shared.ttinclude(4,1): WARNING: Unused\n\
             C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\t4-bt15h2yo.ixs\\Model.tt(3,1): ERROR: Windows copy\n",
        );
        assert_eq!(out.len(), 3, "{out:?}");
        assert_eq!(pos(&out[2]), (Severity::Error, "Model.tt", 3, Some(1)));
        assert_eq!(pos(&out[0]), (Severity::Error, "Model.tt", 2, Some(10)));
        assert_eq!(out[0].text, "Cannot implicitly convert type 'string' to 'int'");
        assert_eq!(pos(&out[1]), (Severity::Warning, "/p/Shared.ttinclude", 4, Some(1)));
    }

    #[test]
    fn tsc_plain_and_pretty() {
        let out = parse(
            Format::Tsc,
            "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n\
             src/b.ts(3,1): error TS2345: Argument of type 'A' is not assignable to parameter of type 'B'.\n\
             \x20 Property 'x' is missing in type 'A'.\n\
             \x1b[96msrc/c.tsx\x1b[0m:\x1b[93m7\x1b[0m:\x1b[93m10\x1b[0m - \x1b[91merror\x1b[0m\x1b[90m TS2304: \x1b[0mCannot find name 'foo'.\n\
             \n\
             Found 3 errors in 3 files.\n",
        );
        assert_eq!(out.len(), 3, "{out:?}");
        assert_eq!(pos(&out[0]), (Severity::Error, "src/a.ts", 12, Some(5)));
        assert_eq!(out[0].code.as_deref(), Some("TS2322"));
        assert_eq!(out[0].unit, ColUnit::Utf16);
        assert!(out[1].text.ends_with("\nProperty 'x' is missing in type 'A'."));
        assert_eq!(pos(&out[2]), (Severity::Error, "src/c.tsx", 7, Some(10)));
        assert_eq!(out[2].text, "Cannot find name 'foo'.");
    }

    #[test]
    fn gcc_errors_and_warnings() {
        let out = parse(
            Format::Gcc,
            "[1/2] Building CXX object CMakeFiles/app.dir/main.cpp.o\n\
             /p/src/main.cpp:12:5: error: use of undeclared identifier 'foo'\n\
             \x20  12 |     foo();\n\
             /p/src/util.h:3:10: warning: unused variable 'x' [-Wunused-variable]\n\
             /p/src/main.cpp:4:10: fatal error: 'missing.h' file not found\n\
             /p/src/main.cpp:2:1: note: in file included from here\n",
        );
        assert_eq!(out.len(), 3, "{out:?}");
        assert_eq!(out[0].severity, Severity::Error);
        assert_eq!(out[0].text, "use of undeclared identifier 'foo'");
        assert_eq!(out[1].severity, Severity::Warning);
        assert_eq!(out[2].text, "'missing.h' file not found");
    }

    // Real `xcodebuild build` output (Xcode 27.1, iOS Simulator, two architectures), paths shortened.
    #[test]
    fn xcodebuild_swift_error_warning_and_note() {
        let out = parse(
            Format::Xcode,
            "SwiftCompile normal x86_64 Compiling\\ Warn.swift /p/Demo/Warn.swift (in target 'Demo' from project 'Demo')\n\
             /p/Demo/Warn.swift:2:9: warning: variable 'count' was never mutated; consider changing to 'let' constant [#VariableNeverMutated]\n\
             \x201 | func warnMe() -> Int {\n\
             \x202 |     var count = 1\n\
             \x20  |         `- warning: variable 'count' was never mutated; consider changing to 'let' constant [#VariableNeverMutated]\n\
             \x203 |     return count\n\
             \x204 | }\n\
             \n\
             /p/Demo/Warn.swift:9:5: error: switch must be exhaustive\n\
             \x207 | \n\
             \x208 | func name(_ s: Shade) -> String {\n\
             \x209 |     switch s {\n\
             \x20  |     |- error: switch must be exhaustive\n\
             \x20  |     `- note: add missing case: '.dark'\n\
             10 |     case .light: return \"light\"\n\
             11 |     }\n\
             \n\
             [#VariableNeverMutated]: <https://docs.swift.org/compiler/documentation/diagnostics/variable-never-mutated>\n\
             Failed frontend command:\n\
             note: Removed stale file '/p/dd/Demo.swiftmodule'\n",
        );
        assert_eq!(out.len(), 2, "{out:?}");
        assert_eq!(out[0].severity, Severity::Warning);
        assert_eq!((out[0].path.as_deref(), out[0].line, out[0].col), (Some("/p/Demo/Warn.swift"), Some(2), Some(9)));
        assert!(out[0].text.starts_with("variable 'count' was never mutated"), "{}", out[0].text);
        assert_eq!(out[1].severity, Severity::Error);
        assert_eq!(out[1].text, "switch must be exhaustive\nnote: add missing case: '.dark'");
        assert_eq!((out[1].line, out[1].col), (Some(9), Some(5)));
    }

    #[test]
    fn xcodebuild_clang_errors_with_note() {
        let out = parse(
            Format::Xcode,
            "/p/Demo/Legacy.m:2:29: error: use of undeclared identifier 'undeclared_thing'\n\
             \x20   2 | void legacy(void) { int x = undeclared_thing; }\n\
             \x20     |                             ^~~~~~~~~~~~~~~~\n\
             /p/Demo/Legacy.m:4:6: error: redefinition of 'twice'\n\
             \x20   4 | void twice(void) {}\n\
             \x20     |      ^\n\
             /p/Demo/Legacy.m:3:6: note: previous definition is here\n\
             \x20   3 | void twice(void) {}\n\
             \x20     |      ^\n\
             2 errors generated.\n",
        );
        assert_eq!(out.len(), 2, "{out:?}");
        assert_eq!(out[0].text, "use of undeclared identifier 'undeclared_thing'");
        assert_eq!((out[0].line, out[0].col), (Some(2), Some(29)));
        assert_eq!(out[1].text, "redefinition of 'twice'\nnote: previous definition is here");
        assert_eq!((out[1].line, out[1].col), (Some(4), Some(6)));
    }

    #[test]
    fn xcodebuild_linker_errors_without_location() {
        let out = parse(
            Format::Xcode,
            "Ld /p/dd/Demo.debug.dylib normal arm64 (in target 'Demo' from project 'Demo')\n\
             \x20   cd /p/Demo\n\
             \x20   /Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang -Xlinker -reproducible -target arm64-apple-ios16.0-simulator -ferror-limit 19\n\
             /p/Demo/Demo.xcodeproj: Demo: ld: warning: Could not find or use auto-linked framework 'UIUtilities': framework 'UIUtilities' not found\n\
             Undefined symbols for architecture arm64:\n\
             \x20 \"_missing_symbol_xyz\", referenced from:\n\
             \x20     Demo.callMissing() -> () in Missing.o\n\
             ld: symbol(s) not found for architecture arm64\n\
             /p/Demo/Demo.xcodeproj: Demo: clang: error: linker command failed with exit code 1 (use -v to see invocation)\n\
             \n\
             ** BUILD FAILED **\n\
             \n\
             The following build commands failed:\n\
             \tLd /p/dd/Demo.debug.dylib normal arm64 (in target 'Demo' from project 'Demo')\n\
             xcodebuild: error: Unable to find a destination matching the provided destination specifier\n",
        );
        let found: Vec<_> = out.iter().map(|m| (m.severity, m.text.as_str(), m.path.is_none())).collect();
        assert_eq!(
            found,
            [
                (
                    Severity::Warning,
                    "Could not find or use auto-linked framework 'UIUtilities': framework 'UIUtilities' not found",
                    true
                ),
                (
                    Severity::Error,
                    "Undefined symbols\n\"_missing_symbol_xyz\", referenced from:\nDemo.callMissing() -> () in Missing.o",
                    true
                ),
                (Severity::Error, "linker command failed with exit code 1 (use -v to see invocation)", true),
                (Severity::Error, "Unable to find a destination matching the provided destination specifier", true),
            ]
        );
    }

    #[test]
    fn go_errors() {
        let out = parse(
            Format::Go,
            "# example.com/demo\n\
             ./main.go:12:5: undefined: foo\n\
             pkg/util.go:3:2: \"fmt\" imported and not used\n\
             note: module requires Go 1.22\n",
        );
        assert_eq!(out.len(), 2, "{out:?}");
        assert_eq!(pos(&out[0]), (Severity::Error, "./main.go", 12, Some(5)));
        assert_eq!(out[0].text, "undefined: foo");
        assert_eq!(out[1].unit, ColUnit::Byte);
        assert_eq!(pos(&out[1]), (Severity::Error, "pkg/util.go", 3, Some(2)));
    }

    #[test]
    fn helpers() {
        assert_eq!(strip_ansi("\x1b[1;31merror\x1b[0m: x"), "error: x");
        assert_eq!(from_file_uri("file:///a/b%20c.kt"), "/a/b c.kt");
        assert_eq!(from_file_uri("file:///C:/a.kt"), "C:/a.kt");
        assert_eq!(path_line_col("C:\\a\\b.go:3:4: x"), Some(("C:\\a\\b.go", 3, Some(4), ": x")));
        assert_eq!(path_line_col("no position here"), None);
    }
}
