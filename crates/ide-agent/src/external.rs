//! Sessions the user started outside OpenIDEA (a terminal, another editor, the CLI):
//! scanned so they can be listed and imported as tasks instead of re-explained (#312).
//!
//! Only the native providers keep transcripts on disk in a readable form: Claude Code
//! (`<config>/projects/*/<id>.jsonl`, see `native::claude::history`), Codex
//! (`<home>/.codex/sessions/**`, rollout files with a `session_meta` line, named in
//! `<home>/.codex/session_index.jsonl`), and Copilot
//! (`<config>/session-state/<id>/workspace.yaml` plus `events.jsonl`).

use super::native::claude::history;
use serde::Serialize;
use specta::Type;
use std::collections::HashMap;
use std::io::BufRead;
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

/// One scalar at the root of Copilot's `workspace.yaml`.
///
/// Copilot writes a flat mapping of scalar values. Most values are plain, while names can
/// be JSON-compatible double-quoted YAML strings (including `\n`).
fn yaml_scalar(line: &str) -> Option<(String, String)> {
    let (key, raw) = line.split_once(':')?;
    let key = key.trim();
    let raw = raw.trim();
    if key.is_empty() || raw.is_empty() || line.starts_with(char::is_whitespace) {
        return None;
    }
    let value = if raw.starts_with('"') {
        serde_json::from_str(raw).unwrap_or_else(|_| raw.trim_matches('"').to_owned())
    } else if raw.starts_with('\'') && raw.ends_with('\'') && raw.len() >= 2 {
        raw[1..raw.len() - 1].replace("''", "'")
    } else {
        raw.to_owned()
    };
    Some((key.to_owned(), value))
}

/// Metadata for one Copilot session, read without opening its potentially multi-gigabyte event log.
fn copilot_metadata(path: &Path) -> Option<HashMap<String, String>> {
    let file = std::fs::File::open(path).ok()?;
    let metadata = std::io::BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| yaml_scalar(&line))
        .collect::<HashMap<_, _>>();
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

/// Copilot sessions of the project at `root`: `<config>/session-state/<id>`, titled by
/// their recorded name or first prompt. Directories without an event log are unfinished
/// sessions and are not listed.
pub fn copilot_sessions(copilot_home: &Path, root: &Path) -> Vec<ExternalSession> {
    std::fs::read_dir(copilot_home.join("session-state"))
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
            let title = metadata
                .get("name")
                .map(String::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(short)
                .or_else(|| copilot_prompt(&events))
                .unwrap_or_else(|| format!("Copilot session {}", &session_id[..session_id.len().min(8)]));
            Some(ExternalSession { provider: "copilot".to_owned(), session_id, title, cwd, updated_ms: mtime(&events) })
        })
        .collect()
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
    fn missing_directories_list_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(claude_sessions(&tmp.path().join("nope"), Path::new("/work")).is_empty());
        assert!(codex_sessions(&tmp.path().join("nope"), Path::new("/work")).is_empty());
        assert!(copilot_sessions(&tmp.path().join("nope"), Path::new("/work")).is_empty());
    }

    #[test]
    fn lists_copilot_sessions_with_names_and_prompt_fallbacks() {
        let tmp = tempfile::tempdir().unwrap();
        let session = tmp.path().join("session-state/copilot-1");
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

        let unnamed = tmp.path().join("session-state/copilot-2");
        write(
            &unnamed.join("events.jsonl"),
            &[json!({"type": "user.message", "data": {"content": "add a regression test"}})],
        );
        std::fs::write(unnamed.join("workspace.yaml"), "id: copilot-2\ncwd: /work/app\n").unwrap();

        let empty = tmp.path().join("session-state/copilot-empty");
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(empty.join("workspace.yaml"), "id: copilot-empty\ncwd: /work/app\n").unwrap();

        let other = tmp.path().join("session-state/copilot-other");
        write(
            &other.join("events.jsonl"),
            &[json!({"type": "user.message", "data": {"content": "unrelated project"}})],
        );
        std::fs::write(other.join("workspace.yaml"), "id: copilot-other\ncwd: /other\n").unwrap();

        let sessions = copilot_sessions(tmp.path(), Path::new("/work"));
        assert_eq!(sessions.len(), 2);
        let mut by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        let named = by_id.remove("copilot-1").unwrap();
        assert_eq!((named.provider.as_str(), named.title.as_str()), ("copilot", "Fix parser and tests"));
        assert_eq!(named.cwd.as_deref(), Some("/work/app/api"));
        assert_eq!(by_id.remove("copilot-2").unwrap().title, "add a regression test");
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
