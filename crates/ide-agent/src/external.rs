//! Sessions the user started outside OpenIDEA (a terminal, another editor, the CLI):
//! scanned so they can be listed and imported as tasks instead of re-explained (#312).
//!
//! Only the native providers keep transcripts on disk in a readable form: Claude Code
//! (`<config>/projects/*/<id>.jsonl`, see `native::claude::history`), Codex
//! (`<home>/.codex/sessions/**`, rollout files with a `session_meta` line, named in
//! `<home>/.codex/session_index.jsonl`), Copilot
//! (`<config>/session-state/<id>/workspace.yaml` plus `events.jsonl`), and Jcode
//! (`<home>/.jcode/sessions/session_*.json`, indexed in
//! `<home>/.jcode/session-metadata-v1.sqlite3`).

use super::native::claude::history;
use serde::Serialize;
use specta::Type;
use std::collections::HashMap;
use std::io::{BufRead, Read};
use std::path::{Path, PathBuf};

/// A session on this machine that no task holds yet.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSession {
    /// The [`crate::AgentProvider`] id that owns it (`claude`, `codex`, `copilot`).
    pub provider: String,
    /// The id resuming it names (`--resume`, `thread/resume`).
    pub session_id: String,
    pub title: String,
    /// Where it ran, when the transcript names one.
    pub cwd: Option<String>,
    /// File modification time, ms since the epoch.
    pub updated_ms: f64,
    /// Another live process (VS Code, a terminal Copilot CLI) has it open: importing would let two
    /// apps write the same session, so forking a copy is the safe choice.
    pub in_use: bool,
}

/// Modification time of `path` in ms, else 0.
fn mtime(path: &Path) -> f64 {
    path.metadata()
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Short display text: collapsed whitespace, truncated to `MAX_TITLE` chars.
fn short(text: &str) -> String {
    const MAX_TITLE: usize = 80;
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= MAX_TITLE {
        flat
    } else {
        format!("{}…", flat.chars().take(MAX_TITLE - 1).collect::<String>())
    }
}

/// The text of a Claude Code transcript entry's message, when it carries prose.
fn message_text(e: &serde_json::Value) -> Option<String> {
    match e.pointer("/message/content") {
        Some(serde_json::Value::String(s)) => Some(s.clone()),
        Some(serde_json::Value::Array(blocks)) => {
            let text: Vec<&str> = blocks
                .iter()
                .filter(|b| b.get("type").and_then(serde_json::Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
                .collect();
            (!text.is_empty()).then(|| text.join("\n"))
        }
        _ => None,
    }
}

/// Whether a session that ran in `cwd` belongs to the project at `root` (in it or below it).
fn in_project(cwd: Option<&str>, root: &Path) -> bool {
    cwd.is_some_and(|cwd| Path::new(cwd).starts_with(root))
}

/// Claude Code transcripts of the project at `root`: `<config>/projects/<escaped cwd>/<id>.jsonl`.
/// Only the folders named after `root` or a folder below it are read, so other projects'
/// transcripts (often gigabytes) are never opened.
pub fn claude_sessions(config_dir: &Path, root: &Path) -> Vec<ExternalSession> {
    let mut out = Vec::new();
    let projects = config_dir.join("projects");
    let escaped = history::escape(root);
    let dirs: Vec<PathBuf> = std::fs::read_dir(&projects)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|d| {
            let name = d.file_name().to_string_lossy().into_owned();
            name == escaped || name.starts_with(&format!("{escaped}-"))
        })
        .map(|d| d.path())
        .collect();
    for dir in dirs {
        let files: Vec<PathBuf> = std::fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|d| d.path())
            .filter(|p| p.extension().is_some_and(|e| e == "jsonl"))
            .collect();
        for path in files {
            let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default().to_owned();
            if id.is_empty() {
                continue;
            }
            let entries = history::read(&path).unwrap_or_default();
            if entries.is_empty() {
                continue;
            }
            let title = history::title(&entries)
                .or_else(|| entries.iter().filter(|e| history::is_turn_start(e)).filter_map(message_text).next())
                .map(|t| short(&t))
                .unwrap_or_else(|| format!("Claude Code session {}", &id[..id.len().min(8)]));
            let cwd = entries
                .iter()
                .filter_map(|e| e.get("cwd").and_then(serde_json::Value::as_str))
                .next()
                .map(str::to_owned);
            // Escaping is lossy (`a/b-c` and `a/b/c` share a folder): the transcript decides.
            if !in_project(cwd.as_deref(), root) {
                continue;
            }
            out.push(ExternalSession {
                provider: "claude".to_owned(),
                session_id: id,
                title,
                cwd,
                updated_ms: mtime(&path),
                in_use: false,
            });
        }
    }
    out
}

/// The `session_meta` line of a Codex rollout file: `(id, cwd)`, across shapes.
fn codex_meta(line: &serde_json::Value) -> Option<(String, Option<String>)> {
    let payload =
        line.get("payload").filter(|p| p.get("type").and_then(serde_json::Value::as_str) == Some("session_meta"));
    let inner = payload.and_then(|p| p.get("payload")).or_else(|| {
        line.get("type")
            .and_then(serde_json::Value::as_str)
            .filter(|t| *t == "session_meta")
            .map(|_| line.get("payload").unwrap_or(line))
    })?;
    let id = inner.get("id").and_then(serde_json::Value::as_str)?.to_owned();
    let cwd = inner.get("cwd").and_then(serde_json::Value::as_str).map(str::to_owned);
    Some((id, cwd))
}

/// A prose line of a Codex rollout file (a user message), across shapes.
fn codex_user_text(line: &serde_json::Value) -> Option<String> {
    let payload = line.get("payload")?;
    let ty = payload.get("type").and_then(serde_json::Value::as_str)?;
    if !(ty == "user_message" || ty == "userMessage" || ty == "event_msg") {
        return None;
    }
    let inner = payload.get("payload").unwrap_or(&serde_json::Value::Null);
    for v in [payload, inner] {
        if let Some(s) = v.get("message").and_then(serde_json::Value::as_str) {
            return Some(s.to_owned());
        }
        if let Some(s) = v.get("text").and_then(serde_json::Value::as_str) {
            return Some(s.to_owned());
        }
    }
    None
}

/// One rollout file's session, or `None` when it names no `session_meta`.
fn codex_file(path: &Path) -> Option<ExternalSession> {
    let file = std::fs::File::open(path).ok()?;
    let mut id: Option<(String, Option<String>)> = None;
    let mut title: Option<String> = None;
    // `session_meta` is first, but cap the scan: giant rollouts must not stall listing.
    for line in std::io::BufReader::new(file).lines().take(400) {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if id.is_none()
            && let Some(meta) = codex_meta(&v)
        {
            id = Some(meta);
        }
        if title.is_none()
            && let Some(t) = codex_user_text(&v)
        {
            title = Some(short(&t));
        }
        if id.is_some() && title.is_some() {
            break;
        }
    }
    let (session_id, cwd) = id?;
    Some(ExternalSession {
        provider: "codex".to_owned(),
        title: title.unwrap_or_else(|| format!("Codex session {}", &session_id[..session_id.len().min(8)])),
        session_id,
        cwd,
        updated_ms: mtime(path),
        in_use: false,
    })
}

/// Collects `*.jsonl` below `dir`, up to 4 levels (`sessions/YYYY/MM/DD/<rollout>`).
fn rollout_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth == 0 {
        return;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            rollout_files(&path, depth - 1, out);
        } else if path.extension().is_some_and(|e| e == "jsonl") {
            out.push(path);
        }
    }
}

/// Thread names Codex keeps in `session_index.jsonl`, by thread id. A rename adds a line,
/// so the last one wins.
fn codex_names(codex_home: &Path) -> HashMap<String, String> {
    let Ok(file) = std::fs::File::open(codex_home.join("session_index.jsonl")) else { return HashMap::new() };
    let mut names = HashMap::new();
    for line in std::io::BufReader::new(file).lines() {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        let id = v.get("id").and_then(serde_json::Value::as_str);
        let name = v.get("thread_name").and_then(serde_json::Value::as_str).map(str::trim).filter(|n| !n.is_empty());
        if let (Some(id), Some(name)) = (id, name) {
            names.insert(id.to_owned(), name.to_owned());
        }
    }
    names
}

/// Codex sessions of the project at `root`: `<home>/.codex/sessions/**`, titled by their
/// thread names, else by their first prompts.
pub fn codex_sessions(codex_home: &Path, root: &Path) -> Vec<ExternalSession> {
    let mut files = Vec::new();
    rollout_files(&codex_home.join("sessions"), 4, &mut files);
    let mut sessions: Vec<ExternalSession> =
        files.iter().filter_map(|p| codex_file(p)).filter(|s| in_project(s.cwd.as_deref(), root)).collect();
    if !sessions.is_empty() {
        let names = codex_names(codex_home);
        for s in &mut sessions {
            if let Some(name) = names.get(&s.session_id) {
                s.title = short(name);
            }
        }
    }
    sessions
}

/// Whether `raw` is a YAML block-scalar header (`|`, `|-`, `|+`, `>`, `>-`, `>+`, with optional indent digit).
fn is_yaml_block_header(raw: &str) -> bool {
    let mut chars = raw.chars();
    matches!(chars.next(), Some('|' | '>')) && chars.all(|c| matches!(c, '-' | '+') || c.is_ascii_digit())
}

/// Header fields of one Jcode session file: `(id, title, custom_title, working_dir)`, read
/// without parsing its messages: a single JSON object whose `messages` array can be tens of
/// megabytes, so only the bytes before the array are decoded and everything else is skipped.
type JcodeHeader = (String, Option<String>, Option<String>, Option<String>);

fn jcode_header(path: &Path) -> Option<JcodeHeader> {
    const PEEK: usize = 8 * 1024;
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity(PEEK);
    let n = std::io::Read::take(&mut file, PEEK as u64).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
    // A file longer than the peek is cut inside `messages`; only the keys above it are wanted,
    // so the object is closed there and the array (often tens of megabytes) is never parsed.
    let header: serde_json::Value = if n >= PEEK {
        let before = text.find("\"messages\"")?;
        // Drop the half-seen `messages` key and close the object around the keys above it.
        let mut patched = text[..before].trim_end().trim_end_matches(',').to_owned();
        patched.push('}');
        serde_json::from_str(&patched).ok()?
    } else {
        serde_json::from_str(&text).ok()?
    };
    let str_field = |key: &str| header.get(key).and_then(serde_json::Value::as_str).map(str::to_owned);
    Some((str_field("id")?, str_field("title"), str_field("custom_title"), str_field("working_dir")))
}

/// The first user prompt in a Jcode session file, used when the session has no title. Like
/// [`jcode_header`], only the first bytes are read: the first prompt is at the start of `messages`.
fn jcode_first_prompt(path: &Path) -> Option<String> {
    const PEEK: usize = 128 * 1024;
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = vec![0u8; PEEK];
    let n = std::io::Read::read(&mut file, &mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf[..n]);
    let start = text.find("\"messages\"")? + "\"messages\"".len();
    let after = text[start..].trim_start().strip_prefix(':')?;
    let rest = match after.strip_prefix('[') {
        Some(rest) => rest,
        None => after.strip_prefix('{')?,
    };
    let open = rest.find('{')?;
    let bytes = rest.as_bytes();
    let (mut depth, mut in_str, mut escaped, mut end) = (0i32, false, false, None);
    for (i, &b) in bytes[open..].iter().enumerate() {
        if escaped {
            escaped = false;
        } else if in_str {
            if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
        } else {
            match b {
                b'"' => in_str = true,
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(open + i + 1);
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    let message: serde_json::Value = serde_json::from_str(&rest[open..end?]).ok()?;
    if message.get("role").and_then(serde_json::Value::as_str) != Some("user") {
        return None;
    }
    let blocks = message.get("content").and_then(serde_json::Value::as_array)?;
    let text = blocks
        .iter()
        .filter(|b| b.get("type").and_then(serde_json::Value::as_str) == Some("text"))
        .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
        .find(|t| !t.trim().is_empty())?;
    let text = text.trim();
    // jcode injects a `<system-reminder>` block into the first user turn; a prompt after it is nicer.
    let shown = text
        .strip_prefix("<system-reminder>")
        .and_then(|rest| rest.split_once("</system-reminder>"))
        .map(|(_, after)| after.trim())
        .filter(|t| !t.is_empty())
        .unwrap_or(text);
    Some(short(shown))
}

/// Jcode sessions of the project at `root`: `session_*.json` under `<home>/.jcode/sessions`,
/// headed from the store's `session-metadata-v1.sqlite3` index when present (Jcode keeps it
/// beside every save), else from a bounded header peek. `busy-*`, `coord` and `edit-stats`
/// files are store state, not sessions.
pub fn jcode_sessions(jcode_home: &Path, root: &Path) -> Vec<ExternalSession> {
    let dir = jcode_home.join("sessions");
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with("session_") || !name.ends_with(".json") {
            continue;
        }
        let Some((id, title, custom_title, cwd)) = jcode_header(&path) else { continue };
        if id.is_empty() {
            continue;
        }
        if !in_project(cwd.as_deref(), root) {
            continue;
        }
        let title = custom_title
            .map(|t| short(&t))
            .or_else(|| title.map(|t| short(&t)))
            .or_else(|| jcode_first_prompt(&path))
            .unwrap_or_else(|| format!("Jcode session {}", &id[..id.len().min(8)]));
        out.push(ExternalSession {
            provider: "jcode".to_owned(),
            session_id: id,
            title,
            cwd,
            updated_ms: mtime(&path),
            in_use: false,
        });
    }
    out
}

/// Unquotes a single-line YAML scalar value from Copilot's `workspace.yaml`.
fn parse_yaml_inline_value(raw: &str) -> String {
    if raw.starts_with('"') {
        serde_json::from_str(raw).unwrap_or_else(|_| raw.trim_matches('"').to_owned())
    } else if raw.starts_with('\'') && raw.ends_with('\'') && raw.len() >= 2 {
        raw[1..raw.len() - 1].replace("''", "'")
    } else {
        raw.to_owned()
    }
}

/// Metadata for one Copilot session, read without opening its potentially multi-gigabyte event log.
/// Supports both inline scalars (`name: "Fix\nbug"`) and block scalars (`name: |-\n  Fix\n  bug`).
fn copilot_metadata(path: &Path) -> Option<HashMap<String, String>> {
    let file = std::fs::File::open(path).ok()?;
    let mut lines = std::io::BufReader::new(file).lines().map_while(Result::ok).peekable();
    let mut metadata = HashMap::new();
    while let Some(line) = lines.next() {
        if line.is_empty() || line.starts_with(char::is_whitespace) || line.trim_start().starts_with('#') {
            continue;
        }
        let Some((key, raw)) = line.split_once(':') else { continue };
        let key = key.trim();
        let raw = raw.trim();
        if key.is_empty() {
            continue;
        }
        if is_yaml_block_header(raw) {
            let folded = raw.starts_with('>');
            let mut block = Vec::new();
            while let Some(next) = lines.peek() {
                if next.is_empty() || next.starts_with(' ') || next.starts_with('\t') {
                    block.push(lines.next().unwrap_or_default());
                } else {
                    break;
                }
            }
            while block.last().is_some_and(|l| l.trim().is_empty()) {
                block.pop();
            }
            let indent = block
                .iter()
                .filter(|l| !l.trim().is_empty())
                .map(|l| l.bytes().take_while(|&b| b == b' ').count())
                .min()
                .unwrap_or(0);
            let sep = if folded { " " } else { "\n" };
            let joined = block
                .iter()
                .map(|l| if l.len() >= indent { &l[indent..] } else { l.trim_start() })
                .collect::<Vec<_>>()
                .join(sep);
            if !joined.trim().is_empty() {
                metadata.insert(key.to_owned(), joined);
            }
        } else if !raw.is_empty() {
            metadata.insert(key.to_owned(), parse_yaml_inline_value(raw));
        }
    }
    (!metadata.is_empty()).then_some(metadata)
}

/// The first real prompt in a Copilot event log, used when an old or unnamed session has no title.
fn copilot_prompt(path: &Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    std::io::BufReader::new(file)
        .lines()
        .take(400)
        .filter_map(|line| line.ok())
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(&line).ok())
        .find_map(|event| {
            (event.get("type").and_then(serde_json::Value::as_str) == Some("user.message"))
                .then(|| event.pointer("/data/content").and_then(serde_json::Value::as_str).map(str::trim))
                .flatten()
                .filter(|text| !text.is_empty())
                .map(short)
        })
}

/// Candidate VS Code Agent Host SQLite databases (`<user>/globalStorage/agent-host.db`),
/// ordered oldest-first so a newer database wins when two editions share a session.
fn vscode_agent_host_dbs(home: &Path) -> Vec<PathBuf> {
    let mut bases = vec![home.join("Library/Application Support"), home.join(".config"), home.join("AppData/Roaming")];
    let real_home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    if real_home.as_deref().is_some_and(|h| Path::new(h) == home) {
        for var in ["XDG_CONFIG_HOME", "APPDATA"] {
            if let Some(dir) = std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from)
                && !bases.contains(&dir)
            {
                bases.push(dir);
            }
        }
    }
    let mut dbs = Vec::new();
    for base in bases {
        for app in ["Code", "Code - Insiders"] {
            dbs.push(base.join(app).join("User/globalStorage/agent-host.db"));
        }
    }
    for server in [".vscode-server", ".vscode-server-insiders"] {
        dbs.push(home.join(server).join("data/User/globalStorage/agent-host.db"));
    }
    dbs.retain(|p| p.is_file());
    dbs.sort_by(|a, b| mtime(a).total_cmp(&mtime(b)));
    dbs
}

fn is_generic_vscode_placeholder(title: &str, source: Option<&str>) -> bool {
    source != Some("user") && (title.eq_ignore_ascii_case("new session") || title.eq_ignore_ascii_case("new chat"))
}

fn pick_vscode_chat_title(
    scs_title: Option<&str>,
    scs_source: Option<&str>,
    metadata_json: Option<&str>,
    payload_json: Option<&str>,
) -> Option<String> {
    if let Some(t) = scs_title.map(str::trim).filter(|t| !t.is_empty())
        && !is_generic_vscode_placeholder(t, scs_source)
    {
        return Some(t.to_owned());
    }
    for blob in [metadata_json, payload_json].into_iter().flatten() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(blob) else { continue };
        let summary = v.pointer("/data/summary").and_then(serde_json::Value::as_str).map(str::trim);
        let source = v.pointer("/data/titleSource").and_then(serde_json::Value::as_str);
        if let Some(t) = summary.filter(|t| !t.is_empty())
            && !is_generic_vscode_placeholder(t, source)
        {
            return Some(t.to_owned());
        }
    }
    None
}

/// The rows of one `agent-host.db` that map a backing Copilot session (`sdkSessionId`) to its
/// title. Read through a read-only connection that sets no `journal_mode` or other write pragma,
/// so VS Code's database is never changed. An unknown schema (a newer VS Code) reads nothing.
async fn read_vscode_chat_rows(path: &Path) -> Vec<[Option<String>; 5]> {
    use sqlx::{Connection, Row};
    const FULL_QUERY: &str = "\
        SELECT c.provider_data, scs.title, scs.title_source, c.metadata, s.payload \
        FROM chats_v2 c \
        LEFT JOIN session_chat_state scs \
          ON scs.session_uri = c.owner_session_uri AND scs.chat_uri = c.chat_uri \
        LEFT JOIN sessions_v2 s \
          ON s.session_uri = c.owner_session_uri \
        WHERE c.tombstoned = 0 \
        ORDER BY COALESCE(s.modified_time, 0) ASC, COALESCE(c.chat_order, 0) ASC";
    const FALLBACK_QUERY: &str = "SELECT provider_data, NULL, NULL, metadata, NULL FROM chats_v2 WHERE tombstoned = 0";

    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(std::time::Duration::from_millis(200));
    let Ok(mut conn) = sqlx::SqliteConnection::connect_with(&options).await else { return Vec::new() };
    let rows = match sqlx::query(FULL_QUERY).fetch_all(&mut conn).await {
        Ok(rows) => rows,
        Err(_) => sqlx::query(FALLBACK_QUERY).fetch_all(&mut conn).await.unwrap_or_default(),
    };
    let _ = conn.close().await;
    rows.iter().map(|row| std::array::from_fn(|i| row.try_get::<Option<String>, _>(i).ok().flatten())).collect()
}

/// Session titles VS Code's Agent Host (`vscode-agent-host`) assigns to backing Copilot CLI
/// sessions (`sdkSessionId` → summary or user rename). VS Code keeps these in its own
/// `agent-host.db` rather than in Copilot's `workspace.yaml`, so without them a renamed chat
/// would be listed under its first prompt. Best-effort: any failure leaves the CLI titles.
fn vscode_copilot_titles(home: Option<&Path>) -> HashMap<String, String> {
    let Some(home) = home else { return HashMap::new() };
    let dbs = vscode_agent_host_dbs(home);
    if dbs.is_empty() {
        return HashMap::new();
    }
    // Callers are sync and may run on a runtime thread or none: a private runtime on its own
    // thread works from either without blocking a runtime worker.
    let rows: Vec<[Option<String>; 5]> = std::thread::scope(|scope| {
        scope
            .spawn(|| {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
                    return Vec::new();
                };
                rt.block_on(async {
                    let mut all = Vec::new();
                    for path in &dbs {
                        all.extend(read_vscode_chat_rows(path).await);
                    }
                    all
                })
            })
            .join()
            .unwrap_or_default()
    });
    let mut titles = HashMap::new();
    for [pdata, scs_title, scs_source, metadata, payload] in rows {
        let Some(pdata) = pdata else { continue };
        let Ok(pv) = serde_json::from_str::<serde_json::Value>(&pdata) else { continue };
        let Some(sdk_id) = pv.get("sdkSessionId").and_then(serde_json::Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(title) =
            pick_vscode_chat_title(scs_title.as_deref(), scs_source.as_deref(), metadata.as_deref(), payload.as_deref())
        {
            titles.insert(sdk_id.to_owned(), title);
        }
    }
    titles
}

/// Whether a live process holds the Copilot session in `dir`. Copilot writes `inuse.<pid>.lock`
/// while a CLI or SDK host (such as VS Code) has the session open; a crash leaves a stale one,
/// so only a lock whose process still runs counts.
fn copilot_session_in_use(dir: &Path) -> bool {
    std::fs::read_dir(dir).into_iter().flatten().flatten().any(|entry| {
        let name = entry.file_name();
        let Some(pid) = name
            .to_str()
            .and_then(|n| n.strip_prefix("inuse."))
            .and_then(|n| n.strip_suffix(".lock"))
            .and_then(|n| n.parse::<u32>().ok())
        else {
            return false;
        };
        ide_core::process::process_alive(pid)
    })
}

/// Copilot sessions of the project at `root`: `<config>/session-state/<id>`, titled by VS Code's
/// Agent Host summary/rename (when started from VS Code), their recorded CLI name, or first prompt.
/// Directories without an event log are unfinished sessions and are not listed.
pub fn copilot_sessions(copilot_home: &Path, home: Option<&Path>, root: &Path) -> Vec<ExternalSession> {
    let mut pending: Vec<(ExternalSession, bool)> = std::fs::read_dir(copilot_home.join("session-state"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let dir = entry.path();
            let events = dir.join("events.jsonl");
            if !events.is_file() {
                return None;
            }
            let metadata = copilot_metadata(&dir.join("workspace.yaml"))?;
            let session_id = metadata.get("id").cloned().or_else(|| entry.file_name().to_str().map(str::to_owned))?;
            let cwd = metadata.get("cwd").cloned().or_else(|| metadata.get("git_root").cloned());
            if !in_project(cwd.as_deref(), root) {
                return None;
            }
            let raw_name = metadata.get("name").map(String::as_str).map(str::trim).filter(|name| !name.is_empty());
            let cli_user_named = metadata.get("user_named").is_some_and(|v| v == "true")
                && raw_name.is_some_and(|n| !n.eq_ignore_ascii_case("new session"));
            let title = raw_name
                .map(short)
                .or_else(|| copilot_prompt(&events))
                .unwrap_or_else(|| format!("Copilot session {}", &session_id[..session_id.len().min(8)]));
            let session = ExternalSession {
                provider: "copilot".to_owned(),
                session_id,
                title,
                cwd,
                updated_ms: mtime(&events),
                in_use: copilot_session_in_use(&dir),
            };
            Some((session, cli_user_named))
        })
        .collect();
    if !pending.is_empty() {
        let vscode_titles = vscode_copilot_titles(home);
        for (session, cli_user_named) in &mut pending {
            if !*cli_user_named && let Some(title) = vscode_titles.get(&session.session_id) {
                session.title = short(title);
            }
        }
    }
    pending.into_iter().map(|(s, _)| s).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn write(path: &Path, lines: &[serde_json::Value]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut f = std::fs::File::create(path).unwrap();
        for line in lines {
            writeln!(f, "{line}").unwrap();
        }
    }

    fn claude_user(uuid: &str, text: &str) -> serde_json::Value {
        json!({"type": "user", "uuid": uuid, "parentUuid": null,
            "message": {"role": "user", "content": text}, "cwd": "/work/app"})
    }

    #[test]
    fn lists_claude_transcripts_with_titles() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            &tmp.path().join("projects/-work-app/abc123.jsonl"),
            &[
                claude_user("u1", "fix the login bug"),
                json!({"type": "assistant", "uuid": "a1", "parentUuid": "u1",
                    "message": {"role": "assistant", "content": []}}),
                json!({"type": "ai-title", "aiTitle": "Login fix"}),
            ],
        );
        write(&tmp.path().join("projects/-work-app/empty.jsonl"), &[]);
        let sessions = claude_sessions(tmp.path(), Path::new("/work/app"));
        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        assert_eq!((s.provider.as_str(), s.session_id.as_str()), ("claude", "abc123"));
        assert_eq!(s.title, "Login fix");
        assert_eq!(s.cwd.as_deref(), Some("/work/app"));
        assert!(s.updated_ms > 0.0);
    }

    #[test]
    fn claude_title_falls_back_to_the_first_prompt() {
        let tmp = tempfile::tempdir().unwrap();
        write(&tmp.path().join("projects/-work-app/def456.jsonl"), &[claude_user("u1", "hello there")]);
        let sessions = claude_sessions(tmp.path(), Path::new("/work/app"));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].title, "hello there");
    }

    #[test]
    fn codex_meta_accepts_current_and_legacy_shapes() {
        let meta = json!({"id": "thread-1", "cwd": "/work/app"});
        for line in [
            json!({"type": "session_meta", "payload": meta}),
            json!({"payload": {"type": "session_meta", "payload": meta}}),
            json!({"type": "session_meta", "id": "thread-1", "cwd": "/work/app"}),
        ] {
            assert_eq!(codex_meta(&line), Some(("thread-1".to_owned(), Some("/work/app".to_owned()))));
        }
    }

    #[test]
    fn lists_codex_rollouts_with_meta() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            &tmp.path().join("sessions/2026/01/02/rollout-01.jsonl"),
            &[
                json!({"timestamp": "t", "type": "session_meta",
                    "payload": {"id": "thread-1", "cwd": "/work/app"}}),
                json!({"timestamp": "t", "type": "event_msg",
                    "payload": {"type": "user_message", "message": "add tests"}}),
            ],
        );
        write(&tmp.path().join("sessions/notes.jsonl"), &[json!({"nope": true})]);
        let sessions = codex_sessions(tmp.path(), Path::new("/work"));
        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        assert_eq!((s.provider.as_str(), s.session_id.as_str()), ("codex", "thread-1"));
        assert_eq!(s.title, "add tests");
        assert_eq!(s.cwd.as_deref(), Some("/work/app"));

        write(
            &tmp.path().join("session_index.jsonl"),
            &[
                json!({"id": "thread-1", "thread_name": "Add tests", "updated_at": "t1"}),
                json!({"id": "thread-2", "thread_name": "Other", "updated_at": "t1"}),
                json!({"id": "thread-1", "thread_name": "Add parser tests", "updated_at": "t2"}),
            ],
        );
        assert_eq!(codex_sessions(tmp.path(), Path::new("/work"))[0].title, "Add parser tests");
    }

    #[test]
    fn lists_jcode_sessions_with_titles_and_fallbacks() {
        let tmp = tempfile::tempdir().unwrap();
        let sessions_dir = tmp.path().join("sessions");
        std::fs::create_dir_all(&sessions_dir).unwrap();
        let project = tmp.path().join("work/app");
        std::fs::create_dir_all(&project).unwrap();
        // Titled session.
        std::fs::write(
            sessions_dir.join("session_one.json"),
            json!({"id": "session_one", "title": null, "custom_title": "My custom name",
                "working_dir": project.to_string_lossy(),
                "messages": [{"id": "m1", "role": "user",
                    "content": [{"type": "text", "text": "hello there"}]}]})
            .to_string(),
        )
        .unwrap();
        // Untitled session falls back to its first prompt.
        std::fs::write(
            sessions_dir.join("session_two.json"),
            json!({"id": "session_two", "title": null, "custom_title": null,
                "working_dir": project.to_string_lossy(),
                "messages": [{"id": "m1", "role": "user",
                    "content": [{"type": "text",
                        "text": "<system-reminder>context</system-reminder>fix the parser"}]}]})
            .to_string(),
        )
        .unwrap();
        // No prompt either: the id becomes the title.
        std::fs::write(
            sessions_dir.join("session_three.json"),
            json!({"id": "session_three", "title": null, "custom_title": null,
                "working_dir": project.to_string_lossy(), "messages": []})
            .to_string(),
        )
        .unwrap();
        // Store state, not sessions.
        std::fs::write(sessions_dir.join("busy-worker.json"), "{}").unwrap();
        std::fs::write(sessions_dir.join("coord.json"), "{}").unwrap();
        std::fs::create_dir_all(sessions_dir.join("edit-stats")).unwrap();
        // Another project's session.
        std::fs::write(
            sessions_dir.join("session_other.json"),
            json!({"id": "session_other", "working_dir": "/elsewhere", "messages": []}).to_string(),
        )
        .unwrap();
        // The generated `title` field still names a session without a custom one.
        std::fs::write(
            sessions_dir.join("session_four.json"),
            json!({"id": "session_four", "title": "Generated title", "custom_title": null,
                "working_dir": project.to_string_lossy(), "messages": []})
            .to_string(),
        )
        .unwrap();

        let sessions = jcode_sessions(tmp.path(), &project);
        let mut by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        assert_eq!(by_id.len(), 4, "titled, prompt-fallback, id-fallback and generated-title sessions");
        let titled = by_id.remove("session_one").unwrap();
        assert_eq!((titled.provider.as_str(), titled.title.as_str()), ("jcode", "My custom name"));
        assert_eq!(titled.cwd.as_deref(), Some(project.to_string_lossy().as_ref()));
        assert!(titled.updated_ms > 0.0);
        assert_eq!(by_id.remove("session_two").unwrap().title, "fix the parser");
        assert_eq!(by_id.remove("session_three").unwrap().title, "Jcode session session_");
        assert_eq!(by_id.remove("session_four").unwrap().title, "Generated title");
    }

    #[test]
    fn jcode_headers_of_huge_sessions_are_not_fully_parsed() {
        let tmp = tempfile::tempdir().unwrap();
        let sessions_dir = tmp.path().join("sessions");
        std::fs::create_dir_all(&sessions_dir).unwrap();
        let project = tmp.path().join("work/app");
        std::fs::create_dir_all(&project).unwrap();
        // A session whose messages dwarf the header peek. `json!` sorts keys, so the raw
        // shape (header fields before `messages`) is written by hand; the working dir is
        // JSON-escaped because Windows paths carry backslashes.
        let filler = "x".repeat(200_000);
        let working_dir = project.to_string_lossy().replace('\\', "\\\\");
        std::fs::write(
            sessions_dir.join("session_big.json"),
            format!(
                "{{\"id\":\"session_big\",\"title\":null,\"custom_title\":null,\
                 \"working_dir\":\"{}\",\"messages\":[{{\"id\":\"m1\",\"role\":\"user\",\
                 \"content\":[{{\"type\":\"text\",\"text\":\"{filler}\"}}]}}}}",
                working_dir
            ),
        )
        .unwrap();
        let sessions = jcode_sessions(tmp.path(), &project);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, "session_big");
        assert_eq!(sessions[0].title, "Jcode session session_");
    }

    #[test]
    fn missing_directories_list_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(claude_sessions(&tmp.path().join("nope"), Path::new("/work")).is_empty());
        assert!(codex_sessions(&tmp.path().join("nope"), Path::new("/work")).is_empty());
        assert!(copilot_sessions(&tmp.path().join("nope"), None, Path::new("/work")).is_empty());
        assert!(jcode_sessions(&tmp.path().join("nope"), Path::new("/work")).is_empty());
    }

    fn exec_sqlite(path: &Path, sql: &'static str) {
        use sqlx::Connection;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let options = sqlx::sqlite::SqliteConnectOptions::new().filename(path).create_if_missing(true);
            let mut conn = sqlx::SqliteConnection::connect_with(&options).await.unwrap();
            sqlx::raw_sql(sql).execute(&mut conn).await.unwrap();
            conn.close().await.unwrap();
        });
    }

    #[test]
    fn lists_copilot_sessions_with_names_block_scalars_vscode_titles_and_prompt_fallbacks() {
        let tmp = tempfile::tempdir().unwrap();
        let copilot_home = tmp.path().join(".copilot");
        let session = copilot_home.join("session-state/copilot-1");
        write(
            &session.join("events.jsonl"),
            &[
                json!({"type": "session.start", "data": {}}),
                json!({"type": "user.message", "data": {"content": "fix the parser"}}),
            ],
        );
        std::fs::write(
            session.join("workspace.yaml"),
            "id: copilot-1\ncwd: /work/app/api\nname: \"Fix parser\\nand tests\"\n",
        )
        .unwrap();

        let block_scalar = copilot_home.join("session-state/copilot-block");
        write(&block_scalar.join("events.jsonl"), &[json!({"type": "session.start", "data": {}})]);
        std::fs::write(
            block_scalar.join("workspace.yaml"),
            "id: copilot-block\ncwd: /work/app\nname: |-\n  check why excalidraw font\n  is not displayed\nuser_named: false\n",
        )
        .unwrap();

        let vscode_renamed = copilot_home.join("session-state/copilot-vscode");
        write(
            &vscode_renamed.join("events.jsonl"),
            &[json!({"type": "user.message", "data": {"content": "create a branch deng/session add Create Session"}})],
        );
        std::fs::write(
            vscode_renamed.join("workspace.yaml"),
            "id: copilot-vscode\ncwd: /work/app\nclient_name: vscode-agent-host\nname: create a branch deng/session add Create Session\nuser_named: false\n",
        )
        .unwrap();

        let vscode_placeholder = copilot_home.join("session-state/copilot-placeholder");
        write(&vscode_placeholder.join("events.jsonl"), &[json!({"type": "session.start", "data": {}})]);
        std::fs::write(
            vscode_placeholder.join("workspace.yaml"),
            "id: copilot-placeholder\ncwd: /work/app\nname: Greeting exchange\nuser_named: false\n",
        )
        .unwrap();

        let unnamed = copilot_home.join("session-state/copilot-2");
        write(
            &unnamed.join("events.jsonl"),
            &[json!({"type": "user.message", "data": {"content": "add a regression test"}})],
        );
        std::fs::write(unnamed.join("workspace.yaml"), "id: copilot-2\ncwd: /work/app\n").unwrap();
        // A live holder marks the session in use; a lock left by a process that exited does not.
        std::fs::write(session.join(format!("inuse.{}.lock", std::process::id())), "").unwrap();
        std::fs::write(unnamed.join("inuse.2147483646.lock"), "").unwrap();

        let empty = copilot_home.join("session-state/copilot-empty");
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(empty.join("workspace.yaml"), "id: copilot-empty\ncwd: /work/app\n").unwrap();

        let other = copilot_home.join("session-state/copilot-other");
        write(
            &other.join("events.jsonl"),
            &[json!({"type": "user.message", "data": {"content": "unrelated project"}})],
        );
        std::fs::write(other.join("workspace.yaml"), "id: copilot-other\ncwd: /other\n").unwrap();

        exec_sqlite(
            &tmp.path().join(".config/Code/User/globalStorage/agent-host.db"),
            "CREATE TABLE sessions_v2 (session_uri TEXT PRIMARY KEY, payload TEXT, modified_time INTEGER);
             CREATE TABLE session_chat_state (session_uri TEXT, chat_uri TEXT, title TEXT, title_source TEXT);
             CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, chat_order INTEGER, provider_data TEXT, metadata TEXT, tombstoned INTEGER);
             INSERT INTO sessions_v2 VALUES ('copilotcli:/vs1', '{}', 100);
             INSERT INTO chats_v2 VALUES ('chat:/vs1', 'copilotcli:/vs1', 0, '{\"sdkSessionId\":\"copilot-vscode\"}', '{\"data\":{\"summary\":\"Session\",\"titleSource\":\"user\"}}', 0);
             INSERT INTO sessions_v2 VALUES ('copilotcli:/vs2', '{}', 100);
             INSERT INTO chats_v2 VALUES ('chat:/vs2', 'copilotcli:/vs2', 0, '{\"sdkSessionId\":\"copilot-placeholder\"}', '{\"data\":{\"summary\":\"New session\",\"titleSource\":\"auto\"}}', 0);",
        );

        let sessions = copilot_sessions(&copilot_home, Some(tmp.path()), Path::new("/work"));
        assert_eq!(sessions.len(), 5);
        let mut by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        let named = by_id.remove("copilot-1").unwrap();
        assert_eq!((named.provider.as_str(), named.title.as_str()), ("copilot", "Fix parser and tests"));
        assert_eq!(named.cwd.as_deref(), Some("/work/app/api"));
        assert!(named.in_use);
        assert_eq!(by_id.remove("copilot-block").unwrap().title, "check why excalidraw font is not displayed");
        assert_eq!(by_id.remove("copilot-vscode").unwrap().title, "Session");
        assert_eq!(by_id.remove("copilot-placeholder").unwrap().title, "Greeting exchange");
        let unnamed = by_id.remove("copilot-2").unwrap();
        assert_eq!(unnamed.title, "add a regression test");
        assert!(!unnamed.in_use);
    }

    #[test]
    fn only_sessions_of_the_project_are_listed() {
        let tmp = tempfile::tempdir().unwrap();
        let user = |cwd: &str| {
            json!({"type": "user", "uuid": "u1", "parentUuid": null,
                "message": {"role": "user", "content": "hi"}, "cwd": cwd})
        };
        write(&tmp.path().join("projects/-work-app/in-root.jsonl"), &[user("/work/app")]);
        write(&tmp.path().join("projects/-work-app-web/below.jsonl"), &[user("/work/app/web")]);
        // `/work/app-old` escapes like a folder below `/work/app`; its transcript says otherwise.
        write(&tmp.path().join("projects/-work-app-old/sibling.jsonl"), &[user("/work/app-old")]);
        write(&tmp.path().join("projects/-other/elsewhere.jsonl"), &[user("/other")]);
        let mut ids: Vec<String> =
            claude_sessions(tmp.path(), Path::new("/work/app")).into_iter().map(|s| s.session_id).collect();
        ids.sort();
        assert_eq!(ids, ["below", "in-root"]);

        let rollout = |name: &str, cwd: &str| {
            write(
                &tmp.path().join(format!("codex/sessions/2026/01/02/{name}.jsonl")),
                &[json!({"payload": {"type": "session_meta", "payload": {"id": name, "cwd": cwd}}})],
            )
        };
        rollout("mine", "/work/app/api");
        rollout("theirs", "/other");
        let codex: Vec<String> = codex_sessions(&tmp.path().join("codex"), Path::new("/work/app"))
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert_eq!(codex, ["mine"]);
    }
}
