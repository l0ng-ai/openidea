//! Sessions the user started outside OpenIDEA (a terminal, another editor, the CLI):
//! scanned so they can be listed and imported as tasks instead of re-explained (#312).
//!
//! Only the native providers keep transcripts on disk in a readable form: Claude Code
//! (`<config>/projects/*/<id>.jsonl`, see `native::claude::history`), Codex
//! (`<home>/.codex/sessions/**`, rollout files with a `session_meta` line, named in
//! `<home>/.codex/session_index.jsonl`), Copilot
//! (`<config>/session-state/<id>/workspace.yaml` plus `events.jsonl`), and Jcode
//! (`<home>/.jcode/sessions/session_*.json`, primarily indexed in
//! `<home>/.jcode/session-metadata-v1.sqlite3`; sessions missing from the index fall
//! back to streaming their snapshot).
//!
//! A scanner takes the roots to list: every root the user asked for is scanned, and `None`
//! means every session on the machine, whatever folder it ran in.

use super::native::claude::history;
use crate::automation::parse_iso_timestamp_ms;
use ide_core::{IdeResult, IpcPath};
use ide_vcs::Repo;
use serde::Serialize;
use specta::Type;
use std::collections::HashMap;
use std::io::{BufRead, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Which sessions to list: those of the open project, of its repository, or every session on the
/// machine.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, serde::Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SessionScope {
    /// Sessions that ran in the project (or a folder below it), the default.
    #[default]
    Project,
    /// Sessions that ran in any worktree of the Git repository the project is in.
    Repository,
    /// Every session on this machine, whatever project it belongs to.
    All,
}

/// The worktree of the project's repository a session ran in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionWorktree {
    pub path: IpcPath,
    /// The branch checked out there now; `None` when HEAD is detached.
    pub branch: Option<String>,
    /// The folder the session ran in is gone: the agent can't start there.
    pub missing: bool,
}

/// A folder whose sessions are listed, with the worktree they are shown under.
pub(crate) struct SessionFolder {
    pub path: PathBuf,
    pub worktree: Option<SessionWorktree>,
}

impl SessionFolder {
    /// The innermost of `folders` that `cwd` is in: worktrees may lie inside one another.
    pub fn of<'a>(cwd: &Path, folders: &'a [SessionFolder]) -> Option<&'a SessionFolder> {
        folders.iter().filter(|f| cwd.starts_with(&f.path)).max_by_key(|f| f.path.components().count())
    }
}

/// The folders of [`SessionScope::Repository`]: every worktree `git worktree list` names for each of
/// `repos`, and each of `projects` as it is spelled there (it may be a link, or in no repository).
/// Fails when Git can't list the worktrees of any of them.
pub(crate) fn repository_folders(projects: &[PathBuf], repos: &[Arc<Repo>]) -> IdeResult<Vec<SessionFolder>> {
    let mut folders: Vec<SessionFolder> = Vec::new();
    let mut failed = None;
    for repo in repos {
        match repo.worktrees() {
            Ok(worktrees) => folders.extend(worktrees.into_iter().map(|w| SessionFolder {
                // Git names it with `/` on Windows too; agents compare the text with a session's folder.
                path: w.path.0.components().collect(),
                worktree: Some(SessionWorktree { path: w.path, branch: w.branch, missing: false }),
            })),
            Err(e) => {
                tracing::warn!("listing the worktrees of {}: {e}", repo.root().display());
                failed = Some(e);
            }
        }
    }
    if let Some(e) = failed.filter(|_| folders.is_empty()) {
        return Err(e);
    }
    for project in projects {
        let canonical = ide_core::canonicalize(project).unwrap_or_else(|_| project.clone());
        let worktree = SessionFolder::of(&canonical, &folders).and_then(|f| f.worktree.clone());
        folders.push(SessionFolder { path: project.clone(), worktree });
    }
    Ok(folders)
}

/// Keeps the `sessions` that ran in one of `folders` and names the worktree of each. One without a
/// folder stays: its agent listed it for one of them.
pub(crate) fn place_sessions(sessions: &mut Vec<ExternalSession>, folders: &[SessionFolder]) {
    sessions.retain_mut(|s| {
        let Some(cwd) = s.cwd.as_deref().map(Path::new) else { return true };
        let Some(folder) = SessionFolder::of(cwd, folders) else { return false };
        s.worktree = folder.worktree.clone();
        if let Some(worktree) = &mut s.worktree
            && !cwd.is_dir()
        {
            worktree.missing = true;
            // It may have been a worktree of its own that Git no longer lists.
            if worktree.path.0.is_dir() {
                worktree.branch = None;
            }
        }
        true
    });
}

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
    /// When the session started, when the transcript names it; else unknown.
    pub created_ms: Option<f64>,
    /// Another live process (VS Code, a terminal Copilot CLI, a running Codex or Jcode) has it
    /// open: importing would let two apps write the same session, so forking a copy is the safe
    /// choice.
    pub in_use: bool,
    /// Forking copies its transcript into a new session; a session an ACP agent lists
    /// (`session/list`) can only be imported.
    pub forkable: bool,
    /// The session that started this one, when the agent records it: a subagent's session. Import
    /// lists it under its parent; importing pulls only the parent, as the tree shows.
    pub parent_session_id: Option<String>,
    /// Set by [`SessionScope::Repository`] only.
    pub worktree: Option<SessionWorktree>,
}

/// OpenCode's session database: `$OPENCODE_DB`, else under `$XDG_DATA_HOME` or `~/.local/share`.
/// The protocol's `session/list` does not name a session's parent, but the database does.
pub(crate) fn opencode_db_path(home: Option<&Path>) -> Option<PathBuf> {
    if let Some(db) = std::env::var_os("OPENCODE_DB") {
        return Some(PathBuf::from(db));
    }
    let data =
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| home.map(|home| home.join(".local/share")))?;
    Some(data.join("opencode").join("opencode.db"))
}

/// The parent of every OpenCode session that has one, read from its database.
///
/// `session/list` carries no parent field, and the sessions it returns are flat, so this map is
/// what lets the import dialog nest a subagent under the session that started it. Any failure
/// (no database, an older schema, a locked file) yields an empty map: the list stays flat.
pub async fn opencode_parents(db: &Path) -> HashMap<String, String> {
    use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
    let mut out = HashMap::new();
    if !tokio::fs::metadata(db).await.is_ok_and(|m| m.is_file()) {
        return out;
    }
    let options =
        SqliteConnectOptions::new().filename(db).read_only(true).busy_timeout(std::time::Duration::from_millis(150));
    let Ok(mut conn) = SqliteConnection::connect_with(&options).await else {
        return out;
    };
    // OpenCode 2 keeps the authoritative table; older databases only have `session`.
    for sql in [
        "SELECT id, parent_id FROM session_v2 WHERE parent_id IS NOT NULL",
        "SELECT id, parent_id FROM session WHERE parent_id IS NOT NULL",
    ] {
        let rows: Result<Vec<(String, String)>, _> = sqlx::query_as(sql).fetch_all(&mut conn).await;
        if let Ok(rows) = rows {
            for (id, parent) in rows {
                out.entry(id).or_insert(parent);
            }
        }
    }
    out
}

/// Leaves out what `held` names, and with it the sessions it started: without their parent they
/// would look like sessions of their own.
pub(crate) fn drop_held(sessions: &mut Vec<ExternalSession>, held: impl Fn(&str, &str) -> bool) {
    let parents: HashMap<(String, String), String> = sessions
        .iter()
        .filter_map(|s| Some(((s.provider.clone(), s.session_id.clone()), s.parent_session_id.clone()?)))
        .collect();
    sessions.retain(|s| {
        let mut id = s.session_id.clone();
        // Bounded: recorded parents may form a cycle.
        for _ in 0..=parents.len() {
            if held(&s.provider, &id) {
                return false;
            }
            match parents.get(&(s.provider.clone(), id)) {
                Some(parent) => id = parent.clone(),
                None => return true,
            }
        }
        true
    });
}

/// Modification time of `path` in ms, else 0.
fn mtime(path: &Path) -> f64 {
    modified_ms(path.metadata().and_then(|m| m.modified()).ok())
}

fn modified_ms(modified: Option<std::time::SystemTime>) -> f64 {
    modified.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as f64).unwrap_or(0.0)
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

/// Whether a session that ran in `cwd` belongs to one of `roots` (in it or below it).
/// `None` lists sessions from every folder on the machine.
fn in_project(cwd: Option<&str>, roots: Option<&[PathBuf]>) -> bool {
    let Some(roots) = roots else { return true };
    cwd.is_some_and(|cwd| roots.iter().any(|root| Path::new(cwd).starts_with(root)))
}

/// The ISO `timestamp` of a transcript entry, in ms, when it carries one.
fn entry_timestamp(e: &serde_json::Value) -> Option<f64> {
    e.get("timestamp").and_then(serde_json::Value::as_str).and_then(|t| parse_iso_timestamp_ms(t).ok())
}

const CLAUDE_METADATA_BYTES: u64 = 64 * 1024;

fn transcript_entries(bytes: &[u8]) -> Vec<serde_json::Value> {
    bytes.split(|&byte| byte == b'\n').filter_map(|line| serde_json::from_slice(line).ok()).collect()
}

struct ClaudeListing {
    entries: Vec<serde_json::Value>,
    tail_title: Option<String>,
    /// The folder `/cd` last moved the session to.
    relocated: Option<String>,
    updated_ms: f64,
}

fn entry_cwd(entry: &serde_json::Value) -> Option<&str> {
    entry.get("cwd").and_then(serde_json::Value::as_str)
}

/// The folder the last `relocated` record of `entries` names: Claude Code writes one after `/cd`
/// and repeats it through the transcript.
fn relocated_cwd(entries: &[serde_json::Value]) -> Option<String> {
    let of = |entry: &serde_json::Value| {
        (entry.get("type")?.as_str()? == "relocated").then(|| entry.get("relocatedCwd")?.as_str().map(str::to_owned))?
    };
    entries.iter().rev().find_map(of)
}

/// Inspect the beginning for cwd, creation time and the first prompt, and the end for a recent
/// title and folder.
fn claude_metadata(path: &Path) -> std::io::Result<ClaudeListing> {
    let mut file = std::fs::File::open(path)?;
    let metadata = file.metadata()?;
    let size = metadata.len();
    let head_bytes = size.min(CLAUDE_METADATA_BYTES);
    let mut bytes = Vec::with_capacity(head_bytes as usize);
    (&mut file).take(head_bytes).read_to_end(&mut bytes)?;
    let mut entries = transcript_entries(&bytes);
    if size > head_bytes && !entries.iter().any(|entry| entry_cwd(entry).is_some()) {
        // A first prompt with an attachment may be larger than the regular metadata
        // read. Look for its cwd before dropping the session as unrelated.
        file.rewind()?;
        if let Some(entry) = std::io::BufReader::new(&mut file)
            .take(4 * 1024 * 1024)
            .split(b'\n')
            .map_while(Result::ok)
            .filter_map(|line| serde_json::from_slice(&line).ok())
            .find(|entry| entry_cwd(entry).is_some())
        {
            entries.push(entry);
        }
    }
    let (tail_title, tail_relocated) = if size > CLAUDE_METADATA_BYTES {
        file.seek(SeekFrom::Start(size - CLAUDE_METADATA_BYTES))?;
        bytes.clear();
        file.take(CLAUDE_METADATA_BYTES).read_to_end(&mut bytes)?;
        // The tail may start in the middle of a JSON record.
        let tail = bytes.iter().position(|&byte| byte == b'\n').map(|end| transcript_entries(&bytes[end + 1..]));
        tail.map(|tail| (history::title(&tail), relocated_cwd(&tail))).unwrap_or_default()
    } else {
        (None, None)
    };
    let relocated = tail_relocated.or_else(|| relocated_cwd(&entries));
    Ok(ClaudeListing { entries, tail_title, relocated, updated_ms: modified_ms(metadata.modified().ok()) })
}

/// Claude Code transcripts: `<config>/projects/<escaped cwd>/<id>.jsonl`.
///
/// With `roots` the folders named after one of them (or a folder below it) are read, so other
/// projects' transcripts (often gigabytes) are never opened. Without roots every folder is read,
/// one transcript at a time: the escaping is lossy, so the transcript's own `cwd` decides.
pub fn claude_sessions(config_dir: &Path, roots: Option<&[PathBuf]>) -> Vec<ExternalSession> {
    let mut out = Vec::new();
    let projects = config_dir.join("projects");
    let escapers: Vec<String> =
        roots.map(|roots| roots.iter().map(|root| history::escape(root)).collect()).unwrap_or_default();
    let dirs: Vec<PathBuf> = std::fs::read_dir(&projects)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|d| {
            if roots.is_none() {
                return true;
            }
            let name = d.file_name().to_string_lossy().into_owned();
            escapers.iter().any(|escaped| name == *escaped || name.starts_with(&format!("{escaped}-")))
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
            let Ok(ClaudeListing { entries, tail_title, relocated, updated_ms }) = claude_metadata(&path) else {
                continue;
            };
            let title = tail_title
                .or_else(|| history::title(&entries))
                .or_else(|| entries.iter().filter(|e| history::is_turn_start(e)).filter_map(message_text).next())
                .map(|t| short(&t))
                .unwrap_or_else(|| format!("Claude Code session {}", &id[..id.len().min(8)]));
            let cwd = relocated.or_else(|| entries.iter().find_map(entry_cwd).map(str::to_owned));
            let created_ms = entries.iter().filter_map(entry_timestamp).next();
            // Escaping is lossy (`a/b-c` and `a/b/c` share a folder): the transcript decides.
            if !in_project(cwd.as_deref(), roots) {
                continue;
            }
            let parent = ExternalSession {
                provider: "claude".to_owned(),
                session_id: id.clone(),
                title,
                cwd,
                updated_ms,
                created_ms,
                in_use: false,
                forkable: true,
                parent_session_id: None,
                worktree: None,
            };
            // Claude Code keeps a subagent's transcript in `<id>/subagents/<child>.jsonl`; when
            // that folder exists, they are listed under the session that started them.
            let subagents = dir.join(&id).join("subagents");
            let children: Vec<ExternalSession> = if subagents.is_dir() {
                std::fs::read_dir(&subagents)
                    .into_iter()
                    .flatten()
                    .flatten()
                    .map(|d| d.path())
                    .filter(|p| p.extension().is_some_and(|e| e == "jsonl"))
                    .filter_map(|p| claude_subagent(&p, &parent))
                    .collect()
            } else {
                Vec::new()
            };
            out.push(parent);
            out.extend(children);
        }
    }
    out
}

/// A Claude Code subagent transcript, under its parent's `<id>/subagents/` folder: listed under
/// the parent, never a task of its own to import.
fn claude_subagent(path: &Path, parent: &ExternalSession) -> Option<ExternalSession> {
    let session_id = path.file_stem()?.to_str().filter(|id| !id.is_empty())?.to_owned();
    let file = std::fs::File::open(path).ok()?;
    // The few words Claude Code shows for it, when it recorded them; else its prompt.
    let mut title = std::fs::read(path.with_extension("meta.json"))
        .ok()
        .and_then(|meta| serde_json::from_slice::<serde_json::Value>(&meta).ok())
        .and_then(|meta| meta.get("description")?.as_str().map(short))
        .filter(|title| !title.is_empty());
    let mut created_ms: Option<f64> = None;
    let mut cwd: Option<String> = None;
    for line in std::io::BufReader::new(file).lines().take(200) {
        let Ok(line) = line else { break };
        let Ok(e) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if title.is_none()
            && let Some(t) = message_text(&e)
                .or_else(|| e.pointer("/message/content").and_then(serde_json::Value::as_str).map(str::to_owned))
        {
            title = Some(short(&t));
        }
        if created_ms.is_none() {
            created_ms = entry_timestamp(&e);
        }
        if cwd.is_none() {
            cwd = entry_cwd(&e).map(str::to_owned);
        }
        if title.is_some() && created_ms.is_some() {
            break;
        }
    }
    Some(ExternalSession {
        provider: "claude".to_owned(),
        title: title.unwrap_or_else(|| format!("Claude Code subagent {}", &session_id[..session_id.len().min(8)])),
        session_id,
        cwd: cwd.or_else(|| parent.cwd.clone()),
        updated_ms: mtime(path),
        created_ms,
        in_use: false,
        forkable: false,
        parent_session_id: Some(parent.session_id.clone()),
        worktree: parent.worktree.clone(),
    })
}

/// The `session_meta` line of a Codex rollout file: `(id, cwd, parent thread)`, across shapes.
fn codex_meta(line: &serde_json::Value) -> Option<(String, Option<String>, Option<String>)> {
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
    // A thread the user forked has `forked_from_id` alone; only a spawned one names a parent.
    let parent = ["/parent_thread_id", "/source/subagent/thread_spawn/parent_thread_id", "/parentThreadId"]
        .iter()
        .find_map(|key| inner.pointer(key)?.as_str().filter(|p| !p.is_empty()))
        .map(str::to_owned);
    Some((id, cwd, parent))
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
    let mut id: Option<(String, Option<String>, Option<String>)> = None;
    let mut title: Option<String> = None;
    let mut created_ms: Option<f64> = None;
    // `session_meta` is first, but cap the scan: giant rollouts must not stall listing.
    for (index, line) in std::io::BufReader::new(file).take(1024 * 1024).lines().take(400).enumerate() {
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
        if created_ms.is_none() {
            created_ms = entry_timestamp(&v);
        }
        // Old rollouts may lack timestamps. Look a little past the title without
        // making timestamp discovery as expensive as the full title scan.
        if id.is_some() && title.is_some() && (created_ms.is_some() || index >= 15) {
            break;
        }
    }
    let (session_id, cwd, parent) = id?;
    Some(ExternalSession {
        provider: "codex".to_owned(),
        title: title.unwrap_or_else(|| format!("Codex session {}", &session_id[..session_id.len().min(8)])),
        session_id,
        cwd,
        updated_ms: mtime(path),
        created_ms,
        in_use: false,
        // A spawned agent's thread resumes on its own, but importing one is the parent's job.
        forkable: parent.is_none(),
        parent_session_id: parent,
        worktree: None,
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

/// Codex sessions: `<home>/.codex/sessions/**`, titled by their thread names, else by their
/// first prompts. `roots` filters them to the projects asked for; `None` lists every one.
pub fn codex_sessions(codex_home: &Path, roots: Option<&[PathBuf]>) -> Vec<ExternalSession> {
    let mut files = Vec::new();
    rollout_files(&codex_home.join("sessions"), 4, &mut files);
    let locks = codex_writer_locks(codex_home);
    let mut sessions: Vec<ExternalSession> = files
        .iter()
        .filter_map(|p| codex_file(p))
        .filter(|s| in_project(s.cwd.as_deref(), roots))
        .map(|mut s| {
            // A lock whose holder already exited is stale; only a live one counts.
            s.in_use = locks.get(&s.session_id).is_some_and(|path| lock_held(path));
            s
        })
        .collect();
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

/// Codex's writer locks by thread id: `<home>/.codex/thread-writer-locks/<id>.lock`, held by the
/// process writing the session.
fn codex_writer_locks(codex_home: &Path) -> HashMap<String, PathBuf> {
    std::fs::read_dir(codex_home.join("thread-writer-locks"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let id = entry.file_name().to_str()?.strip_suffix(".lock")?.to_owned();
            (id != ".coordination").then(|| (id, entry.path()))
        })
        .collect()
}

/// Whether another process holds an advisory lock on `path`.
///
/// `flock` locks belong to the open file, so a probe on a second descriptor sees a holder and a
/// lock nobody holds reads as free; a lock file that cannot be opened reads as free too.
#[cfg(unix)]
fn lock_held(path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(path) else { return false };
    // The probe's own handle is enough on macOS and BSD; Linux takes the lock per open file too.
    file.try_lock().is_err()
}

/// Whether another process holds `path`: Windows has no `flock`, so an open handle that denies
/// sharing is the closest signal and the lock file only counts while it is open.
#[cfg(windows)]
fn lock_held(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    match std::fs::OpenOptions::new().read(true).share_mode(0).open(path) {
        Ok(_) => false,
        Err(e) => e.raw_os_error() == Some(ERROR_SHARING_VIOLATION),
    }
}

/// Whether `raw` is a YAML block-scalar header (`|`, `|-`, `|+`, `>`, `>-`, `>+`, with optional indent digit).
fn is_yaml_block_header(raw: &str) -> bool {
    let mut chars = raw.chars();
    matches!(chars.next(), Some('|' | '>')) && chars.all(|c| matches!(c, '-' | '+') || c.is_ascii_digit())
}

/// Header fields of one Jcode session file: `(id, title, custom_title, working_dir)`. Real
/// snapshots put `working_dir` after `messages`, an array that can be tens of megabytes, so
/// the whole object is streamed through serde and only the wanted string fields are kept;
/// everything else (above all `messages`) is skipped without being materialized.
type JcodeHeader = (String, Option<String>, Option<String>, Option<String>);

struct JcodeHeaderVisitor;

impl<'de> serde::de::Visitor<'de> for JcodeHeaderVisitor {
    type Value = JcodeHeader;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("a jcode session snapshot object")
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: serde::de::MapAccess<'de>,
    {
        use serde::de::IgnoredAny;
        let (mut id, mut title, mut custom_title, mut working_dir) = (None, None, None, None);
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "id" => id = map.next_value()?,
                "title" => title = map.next_value()?,
                "custom_title" => custom_title = map.next_value()?,
                "working_dir" => working_dir = map.next_value()?,
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok((id.unwrap_or_default(), title, custom_title, working_dir))
    }
}

fn jcode_header(path: &Path) -> Option<JcodeHeader> {
    let file = std::fs::File::open(path).ok()?;
    let mut de = serde_json::Deserializer::from_reader(std::io::BufReader::new(file));
    use serde::Deserializer as _;
    de.deserialize_map(JcodeHeaderVisitor).ok()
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

/// One row of Jcode's `session-metadata-v1.sqlite3` index.
type JcodeIndexRow = (String, Option<String>, Option<String>, Option<String>, Option<String>, f64, bool);

/// Rows of the `recent_sessions` table, newest first. Read through a read-only connection
/// like [`read_vscode_chat_rows`]. Newer Jcode builds add `is_debug`; an older schema falls
/// back to a query without it.
async fn read_jcode_index_rows(path: &Path) -> Vec<JcodeIndexRow> {
    use sqlx::{Connection, Row};
    const FULL_QUERY: &str = "\
        SELECT session_id, working_dir, custom_title, todo_title, generated_title, \
               COALESCE(last_active_at_ms, updated_at_ms), is_debug \
        FROM recent_sessions \
        ORDER BY COALESCE(last_active_at_ms, updated_at_ms) DESC";
    const FALLBACK_QUERY: &str = "\
        SELECT session_id, working_dir, custom_title, todo_title, generated_title, \
               COALESCE(last_active_at_ms, updated_at_ms), 0 \
        FROM recent_sessions \
        ORDER BY COALESCE(last_active_at_ms, updated_at_ms) DESC";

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
    rows.iter()
        .map(|row| {
            let string = |i: usize| row.try_get::<Option<String>, _>(i).ok().flatten();
            let updated = row.try_get::<Option<i64>, _>(5).ok().flatten().unwrap_or_default() as f64;
            let is_debug = row.try_get::<bool, usize>(6).unwrap_or(false);
            (
                row.try_get::<String, _>(0).unwrap_or_default(),
                string(1),
                string(2),
                string(3),
                string(4),
                updated,
                is_debug,
            )
        })
        .collect()
}

/// Title of an index row, in Jcode's own precedence: custom, todo, then generated (non-empty).
fn jcode_index_title(custom: Option<&str>, todo: Option<&str>, generated: Option<&str>) -> Option<String> {
    custom.or(todo).or(generated).and_then(|t| if t.trim().is_empty() { None } else { Some(short(t)) })
}

/// Jcode sessions: `session_*.json` under `<home>/.jcode/sessions`, primarily from the
/// `session-metadata-v1.sqlite3` index Jcode keeps beside every save. Sessions missing from the
/// index (older installs) or missing fields fall back to streaming their snapshot header.
/// `busy-*`, `coord` and `edit-stats` files are store state, not sessions. `roots` filters them
/// to the projects asked for; `None` lists every one.
///
/// A session whose `<home>/.jcode/active_pids/<id>` names a live process is in use: Jcode writes
/// that entry while a client is attached.
pub fn jcode_sessions(jcode_home: &Path, roots: Option<&[PathBuf]>) -> Vec<ExternalSession> {
    let dir = jcode_home.join("sessions");
    let mut out = Vec::new();
    let mut indexed: HashMap<String, ()> = HashMap::new();
    // Callers are sync and may run on a runtime thread or none: a private runtime on its own
    // thread works from either without blocking a runtime worker.
    let index_rows: Vec<JcodeIndexRow> = std::thread::scope(|scope| {
        scope
            .spawn(|| {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
                    return Vec::new();
                };
                rt.block_on(read_jcode_index_rows(&jcode_home.join("session-metadata-v1.sqlite3")))
            })
            .join()
            .unwrap_or_default()
    });
    for (session_id, working_dir, custom_title, todo_title, generated_title, updated_ms, is_debug) in index_rows {
        if is_debug || !session_id.starts_with("session_") || indexed.insert(session_id.clone(), ()).is_some() {
            continue;
        }
        let path = dir.join(format!("{session_id}.json"));
        if !path.is_file() {
            continue;
        }
        // Rows without a working dir are resolved from the snapshot; the file decides membership.
        let mut header = None;
        let cwd = match working_dir {
            Some(dir) if in_project(Some(&dir), roots) => Some(dir),
            _ => {
                let Some(h) = jcode_header(&path) else { continue };
                let Some(cwd) = h.3.clone().filter(|c| in_project(Some(c), roots)) else { continue };
                header = Some(h);
                Some(cwd)
            }
        };
        let title = jcode_index_title(custom_title.as_deref(), todo_title.as_deref(), generated_title.as_deref())
            .or_else(|| {
                let (id, file_title, file_custom, _) = header.clone().or_else(|| jcode_header(&path))?;
                file_custom
                    .map(|t| short(&t))
                    .or_else(|| file_title.map(|t| short(&t)))
                    .or_else(|| jcode_first_prompt(&path))
                    .or_else(|| Some(format!("Jcode session {}", &id[..id.len().min(8)])))
            })
            .unwrap_or_else(|| format!("Jcode session {}", &session_id[..session_id.len().min(8)]));
        out.push(ExternalSession {
            provider: "jcode".to_owned(),
            session_id: session_id.clone(),
            title,
            cwd,
            updated_ms: if updated_ms > 0.0 { updated_ms } else { mtime(&path) },
            created_ms: None,
            in_use: jcode_session_in_use(jcode_home, &session_id),
            forkable: true,
            parent_session_id: None,
            worktree: None,
        });
    }
    // Files not in the index (older installs): streamed once each; `messages` is skipped
    // without being materialized, but the whole file passes through the reader.
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with("session_") || !name.ends_with(".json") {
            continue;
        }
        let stem = name.trim_end_matches(".json");
        if indexed.contains_key(stem) {
            continue;
        }
        let Some((id, title, custom_title, cwd)) = jcode_header(&path) else { continue };
        if id.is_empty() {
            continue;
        }
        if !in_project(cwd.as_deref(), roots) {
            continue;
        }
        let title = custom_title
            .map(|t| short(&t))
            .or_else(|| title.map(|t| short(&t)))
            .or_else(|| jcode_first_prompt(&path))
            .unwrap_or_else(|| format!("Jcode session {}", &id[..id.len().min(8)]));
        indexed.insert(stem.to_owned(), ());
        out.push(ExternalSession {
            provider: "jcode".to_owned(),
            session_id: id.clone(),
            title,
            cwd,
            updated_ms: mtime(&path),
            created_ms: None,
            in_use: jcode_session_in_use(jcode_home, &id),
            forkable: true,
            parent_session_id: None,
            worktree: None,
        });
    }
    out
}

/// Whether Jcode has a live client on session `session_id`: it names the client's pid in
/// `<home>/.jcode/active_pids/<session_id>` while attached, and a pid that already exited is a
/// leftover from a crash.
fn jcode_session_in_use(jcode_home: &Path, session_id: &str) -> bool {
    if !plain_id(session_id) {
        return false;
    }
    let Ok(raw) = std::fs::read_to_string(jcode_home.join("active_pids").join(session_id)) else { return false };
    raw.trim().parse::<u32>().is_ok_and(ide_core::process::process_alive)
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

/// Whether `id` can be joined onto a directory: the CLIs' session ids are UUIDs, so a path
/// separator or a dot never belongs in one.
fn plain_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// What Claude Code keeps of session `id`: its transcript and the folder beside it (subagents,
/// tool results).
pub fn claude_session_files(config_dir: &Path, cwd: &Path, id: &str) -> Vec<PathBuf> {
    if !plain_id(id) {
        return Vec::new();
    }
    let projects = config_dir.join("projects");
    let direct = projects.join(history::escape(cwd)).join(format!("{id}.jsonl"));
    // Long paths are shortened in the folder name; the session id is unique anyway.
    let transcript = std::iter::once(direct)
        .chain(
            std::fs::read_dir(&projects).into_iter().flatten().flatten().map(|d| d.path().join(format!("{id}.jsonl"))),
        )
        .find(|p| p.is_file());
    let Some(transcript) = transcript else { return Vec::new() };
    let folder = transcript.with_file_name(id);
    std::iter::once(transcript).chain(folder.is_dir().then_some(folder)).collect()
}

/// Codex's rollout of thread `id`: `<home>/.codex/sessions/**/rollout-<time>-<id>.jsonl`.
pub fn codex_session_files(codex_home: &Path, id: &str) -> Vec<PathBuf> {
    if !plain_id(id) {
        return Vec::new();
    }
    let mut files = Vec::new();
    rollout_files(&codex_home.join("sessions"), 4, &mut files);
    let suffix = format!("-{id}.jsonl");
    files.retain(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(&suffix)));
    files
}

/// Copilot's state folder of session `id`: `<config>/session-state/<id>`.
pub fn copilot_session_files(copilot_home: &Path, id: &str) -> Vec<PathBuf> {
    if !plain_id(id) {
        return Vec::new();
    }
    let dir = copilot_home.join("session-state").join(id);
    if dir.is_dir() { vec![dir] } else { Vec::new() }
}

/// Copilot sessions: `<config>/session-state/<id>`, titled by VS Code's Agent Host
/// summary/rename (when started from VS Code), their recorded CLI name, or first prompt.
/// Directories without an event log are unfinished sessions and are not listed. `roots` filters
/// them to the projects asked for; `None` lists every one.
pub fn copilot_sessions(copilot_home: &Path, home: Option<&Path>, roots: Option<&[PathBuf]>) -> Vec<ExternalSession> {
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
            if !in_project(cwd.as_deref(), roots) {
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
                created_ms: None,
                in_use: copilot_session_in_use(&dir),
                forkable: true,
                parent_session_id: None,
                worktree: None,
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
            "message": {"role": "user", "content": text}, "cwd": "/work/app",
            "timestamp": "2026-01-02T03:04:05Z"})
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
        let sessions = claude_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]));
        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        assert_eq!((s.provider.as_str(), s.session_id.as_str()), ("claude", "abc123"));
        assert_eq!(s.title, "Login fix");
        assert_eq!(s.cwd.as_deref(), Some("/work/app"));
        assert!(s.updated_ms > 0.0);
        assert_eq!(s.created_ms, Some(parse_iso_timestamp_ms("2026-01-02T03:04:05Z").unwrap()));
    }

    #[test]
    fn claude_listing_uses_head_metadata_and_a_recent_tail_title() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            &tmp.path().join("projects/-work-app/session.jsonl"),
            &[
                claude_user("first", "First prompt"),
                json!({"type": "tool", "output": "x".repeat(256 * 1024)}),
                json!({"type": "custom-title", "customTitle": "Renamed"}),
            ],
        );
        let sessions = claude_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].title, "Renamed");
        assert_eq!(sessions[0].created_ms, Some(parse_iso_timestamp_ms("2026-01-02T03:04:05Z").unwrap()));
    }

    #[test]
    fn a_claude_session_moved_with_cd_is_listed_in_its_last_folder() {
        let moved = |to: &str| json!({"type": "relocated", "relocatedCwd": to, "sessionId": "s"});
        let filler = json!({"type": "tool", "output": "x".repeat(256 * 1024)});
        for large in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let mut lines = vec![claude_user("first", "First prompt"), moved("/work/lib")];
            lines.extend(large.then(|| filler.clone()));
            lines.push(moved("/work/tool"));
            write(&tmp.path().join("projects/-work-tool/session.jsonl"), &lines);
            let listed = |root: &str| claude_sessions(tmp.path(), Some(&[PathBuf::from(root)]));
            assert_eq!(listed("/work/tool")[0].cwd.as_deref(), Some("/work/tool"), "large: {large}");
            assert!(listed("/work/app").is_empty());
        }
    }

    #[test]
    fn claude_listing_finds_cwd_in_a_large_first_prompt() {
        let tmp = tempfile::tempdir().unwrap();
        write(&tmp.path().join("projects/-work-app/session.jsonl"), &[claude_user("first", &"x".repeat(128 * 1024))]);
        let sessions = claude_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].cwd.as_deref(), Some("/work/app"));
    }

    #[test]
    fn codex_creation_time_can_follow_the_title() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("rollout.jsonl");
        write(
            &path,
            &[
                json!({"type": "session_meta", "payload": {"id": "thread-1", "cwd": "/work/app"}}),
                json!({"type": "event_msg", "payload": {"type": "user_message", "message": "Add tests"}}),
                json!({"timestamp": "2026-01-02T03:04:05Z"}),
            ],
        );
        assert_eq!(
            codex_file(&path).unwrap().created_ms,
            Some(parse_iso_timestamp_ms("2026-01-02T03:04:05Z").unwrap())
        );
    }

    #[test]
    fn claude_title_falls_back_to_the_first_prompt() {
        let tmp = tempfile::tempdir().unwrap();
        write(&tmp.path().join("projects/-work-app/def456.jsonl"), &[claude_user("u1", "hello there")]);
        let sessions = claude_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].title, "hello there");
    }

    #[test]
    fn claude_subagent_transcripts_are_listed_under_their_parent() {
        let tmp = tempfile::tempdir().unwrap();
        let projects = tmp.path().join("projects/-work-app");
        write(&projects.join("abc.jsonl"), &[claude_user("u1", "parent work")]);
        write(&projects.join("abc/subagents/child.jsonl"), &[claude_user("u2", "child work")]);
        let sessions = claude_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]));
        let by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        assert_eq!(by_id["abc"].parent_session_id, None);
        assert_eq!(by_id["child"].parent_session_id.as_deref(), Some("abc"));
        assert_eq!(by_id["child"].title, "child work");
        assert!(!by_id["child"].forkable, "a subagent is not imported on its own");

        std::fs::write(projects.join("abc/subagents/child.meta.json"), r#"{"description":"Check the totals"}"#)
            .unwrap();
        let sessions = claude_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]));
        assert_eq!(sessions.iter().find(|s| s.session_id == "child").unwrap().title, "Check the totals");
    }

    #[test]
    fn a_held_session_takes_the_ones_it_started_with_it() {
        let session = |provider: &str, id: &str, parent: Option<&str>| ExternalSession {
            provider: provider.into(),
            session_id: id.into(),
            title: id.into(),
            cwd: None,
            updated_ms: 0.0,
            created_ms: None,
            in_use: false,
            forkable: false,
            parent_session_id: parent.map(str::to_owned),
            worktree: None,
        };
        let mut sessions = vec![
            session("codex", "root", None),
            session("codex", "child", Some("root")),
            session("codex", "grandchild", Some("child")),
            session("claude", "child", Some("root")),
            session("codex", "other", Some("elsewhere")),
            session("codex", "a", Some("b")),
            session("codex", "b", Some("a")),
        ];
        drop_held(&mut sessions, |provider, id| provider == "codex" && id == "root");
        let left: Vec<_> = sessions.iter().map(|s| (s.provider.as_str(), s.session_id.as_str())).collect();
        assert_eq!(left, [("claude", "child"), ("codex", "other"), ("codex", "a"), ("codex", "b")]);
    }

    #[test]
    fn codex_spawned_threads_name_their_parent() {
        let tmp = tempfile::tempdir().unwrap();
        // As Codex writes them; releases without the top-level key have the source alone.
        let source = json!({"subagent": {"thread_spawn": {"parent_thread_id": "parent", "depth": 1}}});
        for (id, meta) in [
            (
                "child",
                json!({"id": "child", "cwd": "/work/app", "forked_from_id": "parent",
                "parent_thread_id": "parent", "source": source}),
            ),
            ("older", json!({"id": "older", "cwd": "/work/app", "source": source})),
            ("fork", json!({"id": "fork", "cwd": "/work/app", "forked_from_id": "parent", "source": "vscode"})),
        ] {
            write(
                &tmp.path().join(format!("sessions/2026/01/02/rollout-{id}.jsonl")),
                &[json!({"type": "session_meta", "payload": meta})],
            );
        }
        let sessions = codex_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]));
        let by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        for id in ["child", "older"] {
            assert_eq!(by_id[id].parent_session_id.as_deref(), Some("parent"), "{id}");
            assert!(!by_id[id].forkable);
        }
        assert_eq!(by_id["fork"].parent_session_id, None);
        assert!(by_id["fork"].forkable);
    }

    #[test]
    fn codex_meta_accepts_current_and_legacy_shapes() {
        let meta = json!({"id": "thread-1", "cwd": "/work/app"});
        for line in [
            json!({"type": "session_meta", "payload": meta}),
            json!({"payload": {"type": "session_meta", "payload": meta}}),
            json!({"type": "session_meta", "id": "thread-1", "cwd": "/work/app"}),
        ] {
            assert_eq!(codex_meta(&line), Some(("thread-1".to_owned(), Some("/work/app".to_owned()), None)));
        }
    }

    #[test]
    fn lists_codex_rollouts_with_meta() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            &tmp.path().join("sessions/2026/01/02/rollout-01.jsonl"),
            &[
                json!({"timestamp": "2026-01-02T03:04:05Z", "type": "session_meta",
                    "payload": {"id": "thread-1", "cwd": "/work/app"}}),
                json!({"timestamp": "t", "type": "event_msg",
                    "payload": {"type": "user_message", "message": "add tests"}}),
            ],
        );
        write(&tmp.path().join("sessions/notes.jsonl"), &[json!({"nope": true})]);
        let sessions = codex_sessions(tmp.path(), Some(&[PathBuf::from("/work")]));
        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        assert_eq!((s.provider.as_str(), s.session_id.as_str()), ("codex", "thread-1"));
        assert_eq!(s.title, "add tests");
        assert_eq!(s.cwd.as_deref(), Some("/work/app"));
        assert_eq!(s.created_ms, Some(parse_iso_timestamp_ms("2026-01-02T03:04:05Z").unwrap()));

        write(
            &tmp.path().join("session_index.jsonl"),
            &[
                json!({"id": "thread-1", "thread_name": "Add tests", "updated_at": "t1"}),
                json!({"id": "thread-2", "thread_name": "Other", "updated_at": "t1"}),
                json!({"id": "thread-1", "thread_name": "Add parser tests", "updated_at": "t2"}),
            ],
        );
        assert_eq!(codex_sessions(tmp.path(), Some(&[PathBuf::from("/work")]))[0].title, "Add parser tests");
    }

    /// Writes a Jcode snapshot in the real key order: `messages` early, `working_dir` after
    /// it (tens of megabytes on real machines), so header fields are only reachable by
    /// streaming past the array. `json!` sorts keys, so the shape is built by hand.
    fn jcode_snapshot(
        sessions_dir: &Path,
        id: &str,
        cwd: &str,
        title: Option<&str>,
        custom_title: Option<&str>,
        filler: usize,
    ) {
        let filler_text = "x".repeat(filler);
        let field = |v: Option<&str>| match v {
            Some(v) => format!("\"{}\"", v.replace('\\', "\\\\")),
            None => "null".to_owned(),
        };
        let content = format!(
            "{{\"id\":\"{id}\",\"parent_id\":null,\"title\":{title},\
             \"messages\":[{{\"id\":\"m1\",\"role\":\"user\",\
             \"content\":[{{\"type\":\"text\",\"text\":\"{filler_text}\"}}]}}],\
             \"working_dir\":\"{cwd_escaped}\",\"custom_title\":{custom},\
             \"saved\":true}}",
            title = field(title),
            custom = field(custom_title),
            cwd_escaped = cwd.replace('\\', "\\\\"),
            filler_text = filler_text,
        );
        std::fs::create_dir_all(sessions_dir).unwrap();
        std::fs::write(sessions_dir.join(format!("{id}.json")), content).unwrap();
    }

    #[test]
    fn lists_jcode_sessions_with_titles_and_fallbacks() {
        let tmp = tempfile::tempdir().unwrap();
        let sessions_dir = tmp.path().join("sessions");
        let project = tmp.path().join("work/app");
        std::fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        // Titled session.
        jcode_snapshot(&sessions_dir, "session_one", &cwd, None, Some("My custom name"), 20_000);
        // Untitled session falls back to its first prompt.
        let cwd_escaped = cwd.replace('\\', "\\\\");
        std::fs::write(
            sessions_dir.join("session_two.json"),
            format!(
                "{{\"id\":\"session_two\",\"messages\":[{{\"id\":\"m1\",\"role\":\"user\",\
                 \"content\":[{{\"type\":\"text\",\
                 \"text\":\"<system-reminder>context</system-reminder>fix the parser\"}}]}}],\
                 \"working_dir\":\"{cwd_escaped}\",\"custom_title\":null,\"saved\":true}}"
            ),
        )
        .unwrap();
        // No prompt either: the id becomes the title.
        std::fs::write(
            sessions_dir.join("session_three.json"),
            format!(
                "{{\"id\":\"session_three\",\"messages\":[],\
                 \"working_dir\":\"{cwd_escaped}\",\"custom_title\":null,\"saved\":true}}"
            ),
        )
        .unwrap();
        // Store state, not sessions.
        std::fs::write(sessions_dir.join("busy-worker.json"), "{}").unwrap();
        std::fs::write(sessions_dir.join("coord.json"), "{}").unwrap();
        std::fs::create_dir_all(sessions_dir.join("edit-stats")).unwrap();
        // Another project's session.
        jcode_snapshot(&sessions_dir, "session_other", "/elsewhere", None, None, 20_000);
        // The generated `title` field still names a session without a custom one.
        jcode_snapshot(&sessions_dir, "session_four", &cwd, Some("Generated title"), None, 20_000);

        let sessions = jcode_sessions(tmp.path(), Some(std::slice::from_ref(&project)));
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
    fn jcode_header_streams_fields_after_messages() {
        let tmp = tempfile::tempdir().unwrap();
        let sessions_dir = tmp.path().join("sessions");
        let project = tmp.path().join("work/app");
        std::fs::create_dir_all(&project).unwrap();
        // A multi-megabyte `messages` array ahead of `working_dir`: the header must still
        // stream through it without materializing the array.
        jcode_snapshot(&sessions_dir, "session_big", &project.to_string_lossy(), None, None, 3_000_000);
        let sessions = jcode_sessions(tmp.path(), Some(std::slice::from_ref(&project)));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, "session_big");
        assert_eq!(sessions[0].title, "Jcode session session_");
    }

    #[test]
    fn jcode_index_is_the_primary_source() {
        let tmp = tempfile::tempdir().unwrap();
        let sessions_dir = tmp.path().join("sessions");
        let project = tmp.path().join("work/app");
        std::fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        // Row 1 matches the project with a full title; its file exists.
        jcode_snapshot(&sessions_dir, "session_indexed", &cwd, None, None, 20_000);
        // Row 2 belongs to another project. Row 3 matches but its file is missing.
        jcode_snapshot(&sessions_dir, "session_elsewhere", "/elsewhere", None, None, 20_000);
        exec_sqlite(
            &tmp.path().join("session-metadata-v1.sqlite3"),
            "CREATE TABLE recent_sessions (session_id TEXT PRIMARY KEY, working_dir TEXT, \
             generated_title TEXT, custom_title TEXT, todo_title TEXT, \
             updated_at_ms INTEGER NOT NULL, last_active_at_ms INTEGER, saved INTEGER NOT NULL DEFAULT 0, \
             save_label TEXT, is_debug INTEGER NOT NULL DEFAULT 0);
             INSERT INTO recent_sessions VALUES ('session_indexed', '<cwd>', null, 'Custom title', 'Todo title', 500, 900, 1, null, 0);
             INSERT INTO recent_sessions VALUES ('session_elsewhere', '/elsewhere', 'Else', null, null, 400, null, 1, null, 0);
             INSERT INTO recent_sessions VALUES ('session_missing', '<cwd>', 'Gone', null, null, 600, null, 1, null, 0);"
                .replace("<cwd>", &cwd)
                .leak() as &'static str,
        );

        let sessions = jcode_sessions(tmp.path(), Some(std::slice::from_ref(&project)));
        let by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        let indexed = by_id.get("session_indexed").expect("indexed session is listed");
        assert_eq!(indexed.title, "Custom title");
        assert_eq!(indexed.cwd.as_deref(), Some(cwd.as_str()));
        assert_eq!(indexed.updated_ms, 900.0);
        assert!(!by_id.contains_key("session_elsewhere"), "other project stays out");
        assert!(!by_id.contains_key("session_missing"), "row without a file is skipped");
        assert!(!by_id.contains_key("session_elsewhere"));
    }

    #[test]
    fn jcode_index_rows_without_working_dir_are_resolved_from_the_file() {
        let tmp = tempfile::tempdir().unwrap();
        let sessions_dir = tmp.path().join("sessions");
        let project = tmp.path().join("work/app");
        std::fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        // Both files stream their own `working_dir` after a messages array.
        jcode_snapshot(&sessions_dir, "session_null_here", &cwd, None, None, 20_000);
        jcode_snapshot(&sessions_dir, "session_null_away", "/elsewhere", None, None, 20_000);
        exec_sqlite(
            &tmp.path().join("session-metadata-v1.sqlite3"),
            "CREATE TABLE recent_sessions (session_id TEXT PRIMARY KEY, working_dir TEXT, \
             generated_title TEXT, custom_title TEXT, todo_title TEXT, \
             updated_at_ms INTEGER NOT NULL, last_active_at_ms INTEGER, saved INTEGER NOT NULL DEFAULT 0);
             INSERT INTO recent_sessions VALUES ('session_null_here', null, null, null, null, 500, null, 1);
             INSERT INTO recent_sessions VALUES ('session_null_away', null, null, null, null, 400, null, 1);",
        );

        let sessions = jcode_sessions(tmp.path(), Some(std::slice::from_ref(&project)));
        let ids: Vec<&str> = sessions.iter().map(|s| s.session_id.as_str()).collect();
        assert_eq!(ids, ["session_null_here"], "only the file that names this project is kept");
    }

    #[test]
    fn missing_directories_list_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(claude_sessions(&tmp.path().join("nope"), Some(&[PathBuf::from("/work")])).is_empty());
        assert!(codex_sessions(&tmp.path().join("nope"), Some(&[PathBuf::from("/work")])).is_empty());
        assert!(copilot_sessions(&tmp.path().join("nope"), None, Some(&[PathBuf::from("/work")])).is_empty());
        assert!(jcode_sessions(&tmp.path().join("nope"), Some(&[PathBuf::from("/work")])).is_empty());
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

        let sessions = copilot_sessions(&copilot_home, Some(tmp.path()), Some(&[PathBuf::from("/work")]));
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
        let mut ids: Vec<String> = claude_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]))
            .into_iter()
            .map(|s| s.session_id)
            .collect();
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
        let codex: Vec<String> = codex_sessions(&tmp.path().join("codex"), Some(&[PathBuf::from("/work/app")]))
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert_eq!(codex, ["mine"]);
    }

    #[test]
    fn every_projects_sessions_are_listed_without_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let user = |cwd: &str| {
            json!({"type": "user", "uuid": "u1", "parentUuid": null,
                "message": {"role": "user", "content": "hi"}, "cwd": cwd})
        };
        write(&tmp.path().join("projects/-work-app/a.jsonl"), &[user("/work/app")]);
        write(&tmp.path().join("projects/-other/b.jsonl"), &[user("/other")]);
        let mut ids: Vec<String> = claude_sessions(tmp.path(), None).into_iter().map(|s| s.session_id).collect();
        ids.sort();
        assert_eq!(ids, ["a", "b"], "no roots lists the whole machine");

        let project: Vec<String> = claude_sessions(tmp.path(), Some(&[PathBuf::from("/work/app")]))
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert_eq!(project, ["a"], "a root still filters");
    }

    #[test]
    fn a_session_whose_writer_holds_its_lock_is_in_use() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            &tmp.path().join("sessions/2026/01/02/rollout-live.jsonl"),
            &[json!({"payload": {"type": "session_meta", "payload": {"id": "live", "cwd": "/work"}}})],
        );
        write(
            &tmp.path().join("sessions/2026/01/02/rollout-idle.jsonl"),
            &[json!({"payload": {"type": "session_meta", "payload": {"id": "idle", "cwd": "/work"}}})],
        );
        // A lock file nobody holds is what a crash leaves behind: the session reads as idle.
        let locks = tmp.path().join("thread-writer-locks");
        std::fs::create_dir_all(&locks).unwrap();
        std::fs::write(locks.join("live.lock"), b"").unwrap();
        let sessions = codex_sessions(tmp.path(), None);
        assert!(sessions.iter().all(|s| !s.in_use), "a stale lock is not in use: {sessions:?}");

        // The writer's own descriptor keeps the advisory lock while it runs.
        let held = std::fs::File::open(locks.join("live.lock")).unwrap();
        held.lock().unwrap();
        let sessions = codex_sessions(tmp.path(), None);
        let by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        assert!(by_id["live"].in_use, "the held lock marks the session: {by_id:?}");
        assert!(!by_id["idle"].in_use);
    }

    #[test]
    fn a_jcode_session_with_a_live_client_is_in_use() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().to_path_buf();
        let sessions_dir = tmp.path().join("sessions");
        jcode_snapshot(&sessions_dir, "session_live", &project.to_string_lossy(), Some("Live"), None, 10_000);
        jcode_snapshot(&sessions_dir, "session_idle", &project.to_string_lossy(), Some("Idle"), None, 20_000);
        let pids = tmp.path().join("active_pids");
        std::fs::create_dir_all(&pids).unwrap();
        std::fs::write(pids.join("session_live"), std::process::id().to_string()).unwrap();
        // A pid that already exited is what a crash leaves behind.
        std::fs::write(pids.join("session_idle"), "0").unwrap();

        let sessions = jcode_sessions(tmp.path(), None);
        let by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        assert!(by_id["session_live"].in_use, "{by_id:?}");
        assert!(!by_id["session_idle"].in_use);
    }

    #[tokio::test]
    async fn opencode_parents_reads_the_database_and_tolerates_a_missing_one() {
        use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
        let tmp = tempfile::tempdir().unwrap();

        // No database at all: nothing to nest.
        assert!(opencode_parents(&tmp.path().join("absent.db")).await.is_empty());

        // An older schema with no session_v2 table still reports its parents.
        let db = tmp.path().join("opencode.db");
        let mut conn =
            SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&db).create_if_missing(true))
                .await
                .unwrap();
        sqlx::query("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT)").execute(&mut conn).await.unwrap();
        sqlx::query("INSERT INTO session VALUES ('child', 'parent'), ('root', NULL)").execute(&mut conn).await.unwrap();
        drop(conn);
        let parents = opencode_parents(&db).await;
        assert_eq!(parents.get("child").map(String::as_str), Some("parent"));
        assert!(!parents.contains_key("root"));

        // A database with no such table is flat, not an error.
        let empty = tmp.path().join("empty.db");
        SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&empty).create_if_missing(true))
            .await
            .unwrap();
        assert!(opencode_parents(&empty).await.is_empty());
    }
}
