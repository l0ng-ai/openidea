//! Full-text search over the saved conversations of a task store.
//!
//! The index is a SQLite FTS5 database in the store, `search.sqlite`. The task files stay the
//! only source: a search first reads the ones changed since the last search, so saving a
//! conversation does no work for the index, and the database can be deleted at any time.

use crate::model::AgentEntry;
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous};
use sqlx::{Connection, Row, SqliteConnection};
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const FILE: &str = "search.sqlite";
/// Bump when the tables or [`index_text`] change: the index is then built again.
const VERSION: i64 = 1;
/// How long a search waits for changed conversations before it answers from what is indexed.
const REFRESH_WAIT: Duration = Duration::from_millis(400);
/// Longer messages are searchable up to here.
const MAX_TEXT_BYTES: usize = 64 * 1024;
const HITS_PER_TASK: i64 = 3;
const SNIPPET_CHARS: usize = 150;
/// At most this much text comes before the first match, which a narrow list would cut off otherwise.
const SNIPPET_LEAD: usize = 16;

/// Who wrote a message found by a conversation search.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentSearchHitKind {
    User,
    Agent,
}

/// A range in UTF-16 units of [`AgentSearchHit::snippet`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchHighlight {
    pub start: u32,
    pub end: u32,
}

/// One message that matches.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchHit {
    /// The subagent whose conversation has the message; `None` for the task's own.
    pub subagent_id: Option<String>,
    /// Its index in that conversation.
    pub entry_index: u32,
    pub kind: AgentSearchHitKind,
    pub snippet: String,
    pub highlights: Vec<AgentSearchHighlight>,
}

/// A task with matching messages, the best few of them in `top_hits`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchTaskResult {
    pub task_id: String,
    pub match_count: u32,
    pub top_hits: Vec<AgentSearchHit>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentHistorySearchResult {
    /// Best match first.
    pub results: Vec<AgentSearchTaskResult>,
    /// Changed conversations are still being read: the same search can find more later.
    pub indexing: bool,
}

/// Ranked messages matching a query inside one task and its subagents.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskSearchResult {
    pub match_count: u32,
    /// Best match first, up to the requested limit.
    pub hits: Vec<AgentSearchHit>,
    /// Changed messages for this task are still being read: the same search can find more later.
    pub indexing: bool,
}

/// The index of one task store.
pub(crate) struct HistoryIndex {
    store: PathBuf,
    /// Held while this process writes to the index.
    writing: Arc<tokio::sync::Mutex<()>>,
}

impl HistoryIndex {
    pub fn new(store: PathBuf) -> Self {
        Self { store, writing: Arc::default() }
    }

    /// The tasks with a message that has every word of `query`, at most `limit` of them.
    pub async fn search(&self, query: &str, limit: u32) -> IdeResult<AgentHistorySearchResult> {
        let Some(expression) = match_expression(query) else { return Ok(Default::default()) };
        // On timeout the update goes on in the background.
        let indexing = tokio::time::timeout(REFRESH_WAIT, self.refresh()).await.is_err();
        let results = match self.read(&expression, query, limit).await {
            Ok(results) => results,
            // The first update is still creating the tables.
            Err(_) if indexing => Vec::new(),
            Err(e) => return Err(IdeError::internal(format!("searching conversations: {e}"))),
        };
        Ok(AgentHistorySearchResult { results, indexing })
    }

    /// The messages of `task_id` and its subagents with every word of `query`, best match first.
    /// Updates only `task_id` in the index so searching one conversation never waits for the rest
    /// of the store. When `live` is provided (for an in-flight turn not yet flushed to disk), those
    /// messages are indexed directly into `task_id` so the list stays current while streaming.
    pub async fn search_task(
        &self,
        task_id: &str,
        live: Option<Vec<Message>>,
        query: &str,
        limit: u32,
    ) -> IdeResult<AgentTaskSearchResult> {
        if !is_valid_task_id(task_id) || limit == 0 {
            return Ok(Default::default());
        }
        let Some(expression) = match_expression(query) else { return Ok(Default::default()) };
        let indexing = tokio::time::timeout(REFRESH_WAIT, self.refresh_task(task_id, live)).await.is_err();
        let (match_count, hits) = match self.read_task(task_id, &expression, query, limit).await {
            Ok(found) => found,
            Err(_) if indexing => (0, Vec::new()),
            Err(e) => return Err(IdeError::internal(format!("searching conversation {task_id}: {e}"))),
        };
        Ok(AgentTaskSearchResult { match_count, hits, indexing })
    }

    /// Indexes the task files changed since the last call, and forgets the deleted ones.
    async fn refresh(&self) {
        let writing = self.writing.clone().lock_owned().await;
        let store = self.store.clone();
        let update = tokio::spawn(async move {
            let _writing = writing;
            if let Err(e) = update(&store).await {
                tracing::warn!("indexing agent conversations: {e}");
            }
        });
        let _ = update.await;
    }

    /// Indexes only `task_id` from `live` (if in flight) or its saved files if they changed.
    async fn refresh_task(&self, task_id: &str, live: Option<Vec<Message>>) {
        let writing = self.writing.clone().lock_owned().await;
        let store = self.store.clone();
        let task_id = task_id.to_owned();
        let update = tokio::spawn(async move {
            let _writing = writing;
            if let Err(e) = update_task(&store, &task_id, live).await {
                tracing::warn!("indexing agent conversation {task_id}: {e}");
            }
        });
        let _ = update.await;
    }

    /// Removes a deleted task's messages now rather than with the next search.
    pub async fn forget(&self, task: &str) {
        let _writing = self.writing.lock().await;
        let path = self.store.join(FILE);
        if !path.exists() {
            return;
        }
        let removed = async {
            let mut db = open(&path).await?;
            replace_task(&mut db, task, None, Vec::new()).await?;
            db.close().await
        };
        if let Err(e) = removed.await {
            tracing::warn!("removing agent task {task} from the search index: {e}");
        }
    }

    async fn read(&self, expression: &str, query: &str, limit: u32) -> sqlx::Result<Vec<AgentSearchTaskResult>> {
        let path = self.store.join(FILE);
        if !path.exists() {
            return Ok(Vec::new());
        }
        let mut db = SqliteConnection::connect_with(&options(&path).create_if_missing(false).read_only(true)).await?;
        // `limit` counts tasks, so one long conversation can't push out the others.
        let rows = sqlx::query(
            "WITH matches AS MATERIALIZED (
                 SELECT rowid AS id, bm25(message_text) AS score FROM message_text WHERE message_text MATCH ?1
             ), ranked AS (
                 SELECT m.id, m.task, x.score,
                        COUNT(*) OVER (PARTITION BY m.task) AS found,
                        ROW_NUMBER() OVER (PARTITION BY m.task ORDER BY x.score, m.id) AS place
                 FROM matches x JOIN messages m ON m.id = x.id
             ), tasks_found AS (
                 SELECT task, found, score AS best FROM ranked WHERE place = 1 ORDER BY best, task LIMIT ?2
             )
             SELECT t.task, t.found, m.subagent, m.entry, m.kind, m.text
             FROM tasks_found t JOIN ranked r ON r.task = t.task AND r.place <= ?3 JOIN messages m ON m.id = r.id
             ORDER BY t.best, t.task, r.place",
        )
        .bind(expression)
        .bind(limit)
        .bind(HITS_PER_TASK)
        .fetch_all(&mut db)
        .await?;
        let _ = db.close().await;

        let words = highlight_words(query);
        let mut results: Vec<AgentSearchTaskResult> = Vec::new();
        for row in rows {
            let task: String = row.try_get(0)?;
            if results.last().is_none_or(|last| last.task_id != task) {
                results.push(AgentSearchTaskResult {
                    task_id: task,
                    match_count: row.try_get(1)?,
                    top_hits: Vec::new(),
                });
            }
            let subagent: String = row.try_get(2)?;
            let (snippet, highlights) = snippet(row.try_get(5)?, &words);
            let hit = AgentSearchHit {
                subagent_id: (!subagent.is_empty()).then_some(subagent),
                entry_index: row.try_get(3)?,
                kind: if row.try_get::<bool, _>(4)? { AgentSearchHitKind::User } else { AgentSearchHitKind::Agent },
                snippet,
                highlights,
            };
            results.last_mut().expect("just pushed").top_hits.push(hit);
        }
        Ok(results)
    }

    async fn read_task(
        &self,
        task_id: &str,
        expression: &str,
        query: &str,
        limit: u32,
    ) -> sqlx::Result<(u32, Vec<AgentSearchHit>)> {
        let path = self.store.join(FILE);
        if limit == 0 || !path.exists() {
            return Ok((0, Vec::new()));
        }
        let mut db = SqliteConnection::connect_with(&options(&path).create_if_missing(false).read_only(true)).await?;
        let rows = sqlx::query(
            "WITH matches AS MATERIALIZED (
                 SELECT rowid AS id, bm25(message_text) AS score FROM message_text WHERE message_text MATCH ?1
             ), filtered AS (
                 SELECT m.id, m.subagent, m.entry, m.kind, m.text, x.score,
                        COUNT(*) OVER () AS found
                 FROM matches x JOIN messages m ON m.id = x.id
                 WHERE m.task = ?2
             )
             SELECT found, subagent, entry, kind, text
             FROM filtered
             ORDER BY score, id
             LIMIT ?3",
        )
        .bind(expression)
        .bind(task_id)
        .bind(limit)
        .fetch_all(&mut db)
        .await?;
        let _ = db.close().await;

        let words = highlight_words(query);
        let mut match_count = 0;
        let mut hits = Vec::with_capacity(rows.len());
        for row in rows {
            if match_count == 0 {
                match_count = row.try_get(0)?;
            }
            let subagent: String = row.try_get(1)?;
            let (snippet, highlights) = snippet(row.try_get(4)?, &words);
            hits.push(AgentSearchHit {
                subagent_id: (!subagent.is_empty()).then_some(subagent),
                entry_index: row.try_get(2)?,
                kind: if row.try_get::<bool, _>(3)? { AgentSearchHitKind::User } else { AgentSearchHitKind::Agent },
                snippet,
                highlights,
            });
        }
        Ok((match_count, hits))
    }
}

// ---------------------------------------------------------------------------------------------
// Keeping the index up to date

fn options(path: &Path) -> SqliteConnectOptions {
    SqliteConnectOptions::new().filename(path).busy_timeout(Duration::from_secs(5))
}

/// Opens the index for writing. One that can't be used is built again.
async fn open(path: &Path) -> sqlx::Result<SqliteConnection> {
    match prepare(path).await {
        // SQLITE_CORRUPT, SQLITE_NOTADB
        Err(sqlx::Error::Database(e)) if matches!(e.code().as_deref(), Some("11" | "26")) => {
            for suffix in ["", "-wal", "-shm"] {
                let mut file = path.as_os_str().to_owned();
                file.push(suffix);
                remove(Path::new(&file)).await;
            }
            prepare(path).await
        }
        opened => opened,
    }
}

/// Windows deletes no open file, and a failed connection closes its file only after it has returned.
async fn remove(file: &Path) {
    for _ in 0..50 {
        match std::fs::remove_file(file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => tokio::time::sleep(Duration::from_millis(20)).await,
            _ => return,
        }
    }
}

async fn prepare(path: &Path) -> sqlx::Result<SqliteConnection> {
    let options = options(path)
        .create_if_missing(true)
        // Several windows can have the project open: searches go on while one of them writes.
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal);
    let mut db = SqliteConnection::connect_with(&options).await?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version").fetch_one(&mut *tx).await?;
    if version != VERSION {
        // `message_text` holds only the terms; `messages` has the text for the snippets.
        for statement in [
            "DROP TABLE IF EXISTS message_text",
            "DROP TABLE IF EXISTS messages",
            "DROP TABLE IF EXISTS tasks",
            "CREATE TABLE tasks (id TEXT PRIMARY KEY, stamp TEXT NOT NULL) WITHOUT ROWID",
            "CREATE TABLE messages (
                 id INTEGER PRIMARY KEY,
                 task TEXT NOT NULL,
                 subagent TEXT NOT NULL,
                 entry INTEGER NOT NULL,
                 kind INTEGER NOT NULL,
                 text TEXT NOT NULL
             )",
            "CREATE INDEX messages_task ON messages (task)",
            "CREATE VIRTUAL TABLE message_text USING fts5(
                 text, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0'
             )",
            "PRAGMA user_version = 1",
        ] {
            sqlx::query(statement).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(db)
}

async fn update(store: &Path) -> sqlx::Result<()> {
    let path = store.join(FILE);
    let files = {
        let store = store.to_owned();
        blocking(move || task_files(&store)).await?
    };
    if files.is_empty() && !path.exists() {
        return Ok(());
    }
    let mut db = open(&path).await?;
    let mut known: HashMap<String, String> =
        sqlx::query_as("SELECT id, stamp FROM tasks").fetch_all(&mut db).await?.into_iter().collect();
    for file in files {
        if known.remove(&file.id).as_ref() == Some(&file.stamp) {
            continue;
        }
        let task = file.path.clone();
        let messages = blocking(move || {
            read_messages(&task).unwrap_or_else(|e| {
                tracing::warn!("indexing agent task {}: {e}", task.display());
                Vec::new()
            })
        })
        .await?;
        replace_task(&mut db, &file.id, Some(&file.stamp), messages).await?;
    }
    for deleted in known.into_keys() {
        replace_task(&mut db, &deleted, None, Vec::new()).await?;
    }
    db.close().await
}

async fn update_task(store: &Path, task_id: &str, live: Option<Vec<Message>>) -> sqlx::Result<()> {
    if !is_valid_task_id(task_id) {
        return Ok(());
    }
    let path = store.join(FILE);
    if let Some(messages) = live {
        if messages.is_empty() && !path.exists() {
            return Ok(());
        }
        let mut db = open(&path).await?;
        // Use a non-file stamp so disk searches re-sync once the turn finishes and persists.
        replace_task(&mut db, task_id, Some("live"), messages).await?;
        return db.close().await;
    }
    let file = {
        let store = store.to_owned();
        let task_id = task_id.to_owned();
        blocking(move || task_file_for(&store, &task_id)).await?
    };
    if file.is_none() && !path.exists() {
        return Ok(());
    }
    let mut db = open(&path).await?;
    let known: Option<String> =
        sqlx::query_scalar("SELECT stamp FROM tasks WHERE id = ?1").bind(task_id).fetch_optional(&mut db).await?;
    match file {
        Some(file) if known.as_deref() == Some(file.stamp.as_str()) => {}
        Some(file) => {
            let task = file.path.clone();
            let messages = blocking(move || {
                read_messages(&task).unwrap_or_else(|e| {
                    tracing::warn!("indexing agent task {}: {e}", task.display());
                    Vec::new()
                })
            })
            .await?;
            replace_task(&mut db, &file.id, Some(&file.stamp), messages).await?;
        }
        None if known.is_some() => {
            replace_task(&mut db, task_id, None, Vec::new()).await?;
        }
        None => {}
    }
    db.close().await
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> sqlx::Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| sqlx::Error::Io(std::io::Error::other(e)))
}

/// Makes `messages` the task's indexed ones, writing only those that changed. Without a stamp
/// the task is forgotten.
async fn replace_task(
    db: &mut SqliteConnection,
    task: &str,
    stamp: Option<&str>,
    messages: Vec<Message>,
) -> sqlx::Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let mut fresh: HashMap<(String, u32), (bool, String)> =
        messages.into_iter().map(|m| ((m.subagent, m.entry), (m.user, m.text))).collect();
    let old = sqlx::query("SELECT id, subagent, entry, kind, text FROM messages WHERE task = ?1")
        .bind(task)
        .fetch_all(&mut *tx)
        .await?;
    for row in old {
        let key = (row.try_get(1)?, row.try_get(2)?);
        let saved = (row.try_get(3)?, row.try_get(4)?);
        if fresh.get(&key) == Some(&saved) {
            fresh.remove(&key);
            continue;
        }
        let id: i64 = row.try_get(0)?;
        sqlx::query("DELETE FROM message_text WHERE rowid = ?1").bind(id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM messages WHERE id = ?1").bind(id).execute(&mut *tx).await?;
    }
    for ((subagent, entry), (user, text)) in fresh {
        let id = sqlx::query("INSERT INTO messages (task, subagent, entry, kind, text) VALUES (?1, ?2, ?3, ?4, ?5)")
            .bind(task)
            .bind(subagent)
            .bind(entry)
            .bind(user)
            .bind(&text)
            .execute(&mut *tx)
            .await?
            .last_insert_rowid();
        sqlx::query("INSERT INTO message_text (rowid, text) VALUES (?1, ?2)")
            .bind(id)
            .bind(index_text(&text))
            .execute(&mut *tx)
            .await?;
    }
    match stamp {
        Some(stamp) => sqlx::query("INSERT OR REPLACE INTO tasks (id, stamp) VALUES (?1, ?2)").bind(task).bind(stamp),
        None => sqlx::query("DELETE FROM tasks WHERE id = ?1").bind(task),
    }
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

struct TaskFile {
    id: String,
    path: PathBuf,
    stamp: String,
}

fn is_valid_task_id(task_id: &str) -> bool {
    !task_id.is_empty()
        && task_id != "."
        && task_id != ".."
        && !task_id.contains(['/', '\\', '\0'])
        && Path::new(task_id).file_name().and_then(|s| s.to_str()) == Some(task_id)
}

fn file_stamp(path: &Path) -> Option<(SystemTime, String)> {
    let meta = std::fs::metadata(path).ok()?;
    let changed = meta.modified().unwrap_or(UNIX_EPOCH);
    let ns = changed.duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    Some((changed, format!("{ns}:{}", meta.len())))
}

fn task_file_stamp(path: &Path) -> Option<(SystemTime, String)> {
    let (changed, task) = file_stamp(path)?;
    let subagents = file_stamp(&path.with_extension("subagents")).map(|(_, s)| s).unwrap_or_default();
    Some((changed, format!("{task}/{subagents}")))
}

fn task_file_for(store: &Path, task_id: &str) -> Option<TaskFile> {
    if !is_valid_task_id(task_id) {
        return None;
    }
    let path = store.join(format!("{task_id}.json"));
    if path.file_stem()?.to_str()? != task_id {
        return None;
    }
    let (_, stamp) = task_file_stamp(&path)?;
    Some(TaskFile { id: task_id.to_owned(), path, stamp })
}

/// The store's task files, the last changed first.
fn task_files(store: &Path) -> Vec<TaskFile> {
    let mut files: Vec<(SystemTime, TaskFile)> = std::fs::read_dir(store)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                return None;
            }
            let id = path.file_stem()?.to_str()?.to_owned();
            let (changed, stamp) = task_file_stamp(&path)?;
            Some((changed, TaskFile { id, path, stamp }))
        })
        .collect();
    files.sort_by_key(|(changed, _)| std::cmp::Reverse(*changed));
    files.into_iter().map(|(_, file)| file).collect()
}

pub(crate) struct Message {
    /// Empty for the task's own conversation.
    subagent: String,
    entry: u32,
    user: bool,
    text: String,
}

/// Extracts indexable user and agent messages from loaded in-memory timelines, matching [`read_messages`].
pub(crate) fn messages_from_entries<'a>(timelines: impl Iterator<Item = (&'a str, &'a [AgentEntry])>) -> Vec<Message> {
    let mut messages = Vec::new();
    for (subagent, entries) in timelines {
        for (entry, item) in entries.iter().enumerate() {
            let (user, raw) = match item {
                AgentEntry::User { text, .. } => (true, text.as_str()),
                AgentEntry::Agent { text, .. } => (false, text.as_str()),
                _ => continue,
            };
            if raw.trim().is_empty() {
                continue;
            }
            let end = raw.floor_char_boundary(MAX_TEXT_BYTES);
            messages.push(Message {
                subagent: subagent.to_owned(),
                entry: entry as u32,
                user,
                text: raw[..end].to_owned(),
            });
        }
    }
    messages
}

/// The parts of a task file that are searched; tool output, images and diffs are skipped unread.
#[derive(Deserialize)]
struct SavedTask {
    #[serde(default)]
    ephemeral: bool,
    entries: Vec<SavedEntry>,
    #[serde(default)]
    subagents: Vec<SavedSubagent>,
}

#[derive(Deserialize)]
struct SavedSubagent {
    id: String,
    entries: Vec<SavedEntry>,
}

/// Subagent progress saved beside the task file; it replaces the subagents in there.
#[derive(Deserialize)]
struct SavedSidecar {
    subagents: Vec<SavedSubagent>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum SavedEntry {
    User {
        text: String,
    },
    Agent {
        text: String,
    },
    #[serde(other)]
    Other,
}

fn read_messages(path: &Path) -> Result<Vec<Message>, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let task: SavedTask = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    drop(bytes);
    if task.ephemeral {
        return Ok(Vec::new());
    }
    let sidecar = std::fs::read(path.with_extension("subagents"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<SavedSidecar>(&bytes).ok());
    let subagents = sidecar.map_or(task.subagents, |sidecar| sidecar.subagents);
    let mut messages = Vec::new();
    let mut add = |subagent: &str, entries: Vec<SavedEntry>| {
        for (entry, saved) in entries.into_iter().enumerate() {
            let (user, mut text) = match saved {
                SavedEntry::User { text } => (true, text),
                SavedEntry::Agent { text } => (false, text),
                SavedEntry::Other => continue,
            };
            if text.trim().is_empty() {
                continue;
            }
            text.truncate(text.floor_char_boundary(MAX_TEXT_BYTES));
            messages.push(Message { subagent: subagent.to_owned(), entry: entry as u32, user, text });
        }
    };
    add("", task.entries);
    for subagent in subagents {
        add(&subagent.id, subagent.entries);
    }
    Ok(messages)
}

// ---------------------------------------------------------------------------------------------
// Words. FTS5 splits text at everything that isn't a letter or digit, so `retry_backoff` is two
// words already.

/// Written without spaces between words.
fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{3040}'..='\u{30ff}'
            | '\u{3400}'..='\u{4dbf}'
            | '\u{4e00}'..='\u{9fff}'
            | '\u{ac00}'..='\u{d7af}'
            | '\u{f900}'..='\u{faff}'
            | '\u{20000}'..='\u{323af}'
    )
}

/// Each CJK character becomes a word, so a phrase of them finds any part of a sentence.
fn separate_cjk(text: &str) -> Cow<'_, str> {
    if !text.contains(is_cjk) {
        return text.into();
    }
    let mut out = String::with_capacity(text.len() * 2);
    for c in text.chars() {
        if is_cjk(c) {
            out.extend([' ', c, ' ']);
        } else {
            out.push(c);
        }
    }
    out.into()
}

/// Whether a camelCase word goes on with a new part at `c`.
fn starts_part(before: char, c: char, after: Option<char>) -> bool {
    c.is_uppercase()
        && (before.is_lowercase()
            || before.is_numeric()
            || before.is_uppercase() && after.is_some_and(char::is_lowercase))
}

/// What is indexed for a message: its text, then the parts of its camelCase words.
fn index_text(text: &str) -> String {
    let mut out = separate_cjk(text).into_owned();
    for word in text.split(|c: char| !c.is_alphanumeric() || is_cjk(c)) {
        let chars: Vec<char> = word.chars().collect();
        let starts: Vec<usize> =
            (1..chars.len()).filter(|&i| starts_part(chars[i - 1], chars[i], chars.get(i + 1).copied())).collect();
        // The word itself is found by its first part already.
        for (n, &start) in starts.iter().enumerate() {
            out.push(' ');
            out.extend(&chars[start..starts.get(n + 1).copied().unwrap_or(chars.len())]);
        }
    }
    out
}

/// The FTS5 query for messages with every word of `query`, each also as the start of a longer one.
fn match_expression(query: &str) -> Option<String> {
    let words: Vec<String> = query
        .split_whitespace()
        .filter(|word| word.contains(char::is_alphanumeric))
        .map(|word| format!("\"{}\"*", separate_cjk(word).replace('"', " ")))
        .collect();
    (!words.is_empty()).then(|| words.join(" "))
}

// ---------------------------------------------------------------------------------------------
// Snippets

fn lower(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

fn highlight_words(query: &str) -> Vec<Vec<char>> {
    query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(|word| word.chars().map(lower).collect())
        .collect()
}

/// One line of `text` around its first match, and where the words of the query are in it.
fn snippet(text: String, words: &[Vec<char>]) -> (String, Vec<AgentSearchHighlight>) {
    let mut chars: Vec<char> = Vec::with_capacity(text.len());
    for c in text.trim().chars() {
        let c = if c.is_whitespace() { ' ' } else { c };
        if c != ' ' || chars.last() != Some(&' ') {
            chars.push(c);
        }
    }
    let starts_word = |i: usize| {
        i == 0
            || !chars[i - 1].is_alphanumeric()
            || is_cjk(chars[i])
            || is_cjk(chars[i - 1])
            || starts_part(chars[i - 1], chars[i], chars.get(i + 1).copied())
    };
    let matched = |i: usize| {
        words
            .iter()
            .filter(|word| {
                chars.get(i..i + word.len()).is_some_and(|part| part.iter().zip(*word).all(|(a, b)| lower(*a) == *b))
            })
            .map(Vec::len)
            .max()
            .filter(|_| starts_word(i))
    };
    let first = (0..chars.len()).find(|&i| matched(i).is_some()).unwrap_or(0);
    let mut start = first.saturating_sub(SNIPPET_LEAD);
    if start > 0 {
        // Not in the middle of a word, if one starts before the match.
        start = (start..first).find(|&i| chars[i - 1] == ' ').unwrap_or(start);
    }
    let end = chars.len().min(start + SNIPPET_CHARS);

    let mut out = String::new();
    let mut units = 0;
    if start > 0 {
        out.push('…');
        units += 1;
    }
    let mut highlights: Vec<AgentSearchHighlight> = Vec::new();
    let mut lit_until = 0;
    for (i, &c) in chars.iter().enumerate().take(end).skip(start) {
        if let Some(len) = matched(i) {
            lit_until = lit_until.max(i + len);
        }
        let width = c.len_utf16() as u32;
        if i < lit_until {
            match highlights.last_mut() {
                Some(last) if last.end == units => last.end += width,
                _ => highlights.push(AgentSearchHighlight { start: units, end: units + width }),
            }
        }
        out.push(c);
        units += width;
    }
    if end < chars.len() {
        out.push('…');
    }
    (out, highlights)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn user(text: &str) -> Value {
        json!({"type": "user", "text": text, "attachments": []})
    }

    fn agent(text: &str) -> Value {
        json!({"type": "agent", "text": text})
    }

    fn save(store: &Path, id: &str, entries: &[Value]) {
        let task = json!({"task": {"id": id}, "entries": entries, "subagents": []});
        std::fs::write(store.join(format!("{id}.json")), task.to_string()).unwrap();
    }

    fn index(store: &Path) -> HistoryIndex {
        HistoryIndex::new(store.to_owned())
    }

    /// Searches again until every conversation is indexed.
    async fn search(index: &HistoryIndex, query: &str) -> Vec<AgentSearchTaskResult> {
        loop {
            let found = index.search(query, 20).await.unwrap();
            if !found.indexing {
                return found.results;
            }
        }
    }

    async fn tasks(index: &HistoryIndex, query: &str) -> Vec<String> {
        let mut ids: Vec<String> = search(index, query).await.into_iter().map(|t| t.task_id).collect();
        ids.sort();
        ids
    }

    fn lit(hit: &AgentSearchHit) -> Vec<String> {
        let units: Vec<u16> = hit.snippet.encode_utf16().collect();
        hit.highlights.iter().map(|h| String::from_utf16(&units[h.start as usize..h.end as usize]).unwrap()).collect()
    }

    #[tokio::test]
    async fn finds_words_identifier_parts_and_any_part_of_a_chinese_sentence() {
        let dir = tempfile::tempdir().unwrap();
        save(
            dir.path(),
            "a",
            &[user("Raise retry_backoff_ms in parseHTTPResponse"), agent("Done: 登录页面超时已修复")],
        );
        save(dir.path(), "b", &[user("Unrelated work on the 登记 form")]);
        let index = index(dir.path());
        for query in [
            "backoff",
            "BACK",
            "retry_backoff_ms",
            "raise backoff",
            "parsehttp",
            "Response",
            "http",
            "超时",
            "页",
            "登录页面",
        ] {
            assert_eq!(tasks(&index, query).await, ["a"], "{query}");
        }
        assert_eq!(tasks(&index, "登").await, ["a", "b"]);
        // Every word has to be in the same message; syntax of FTS5 means nothing.
        for query in ["raise 登录", "ackoff", "录登", "", "\"", "* - (", "NEAR(raise)"] {
            assert_eq!(tasks(&index, query).await, [""; 0], "{query}");
        }
        assert_eq!(tasks(&index, "raise\" OR").await, [""; 0]);
    }

    #[tokio::test]
    async fn searches_only_what_the_user_and_the_agents_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let entries = [
            user("first"),
            json!({"type": "tool", "id": "t", "title": "secret", "output": "secret", "text": 5}),
            json!({"type": "thought", "text": "secret"}),
            agent("answer"),
        ];
        let task = json!({
            "task": {"id": "a"},
            "entries": entries,
            "subagents": [{"id": "old", "parent": null, "entries": [agent("stale")]}],
        });
        std::fs::write(dir.path().join("a.json"), task.to_string()).unwrap();
        // The sidecar is newer than the subagents in the task file.
        let sidecar = json!({"subagents": [{"id": "s1", "parent": null, "entries": [
            {"type": "message", "incoming": true, "text": "secret"}, agent("delegated answer")
        ]}], "cards": []});
        std::fs::write(dir.path().join("a.subagents"), sidecar.to_string()).unwrap();
        let private = json!({"task": {"id": "p"}, "ephemeral": true, "entries": [user("answer")]});
        std::fs::write(dir.path().join("p.json"), private.to_string()).unwrap();
        std::fs::write(dir.path().join("broken.json"), "{").unwrap();

        let index = index(dir.path());
        assert_eq!(tasks(&index, "secret").await, [""; 0]);
        assert_eq!(tasks(&index, "stale").await, [""; 0]);
        let found = search(&index, "answer").await;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].match_count, 2);
        let places: Vec<_> =
            found[0].top_hits.iter().map(|h| (h.subagent_id.as_deref(), h.entry_index, h.kind)).collect();
        assert!(places.contains(&(None, 3, AgentSearchHitKind::Agent)), "{places:?}");
        assert!(places.contains(&(Some("s1"), 1, AgentSearchHitKind::Agent)), "{places:?}");
    }

    #[tokio::test]
    async fn follows_changed_and_deleted_tasks_and_writes_only_changed_messages() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), "a", &[user("alpha"), agent("beta")]);
        save(dir.path(), "b", &[user("alpha")]);
        let index = index(dir.path());
        assert_eq!(tasks(&index, "alpha").await, ["a", "b"]);
        let ids = || async {
            let mut db = SqliteConnection::connect_with(&options(&dir.path().join(FILE))).await.unwrap();
            let rows: Vec<(String, i64)> =
                sqlx::query_as("SELECT text, id FROM messages WHERE task = 'a'").fetch_all(&mut db).await.unwrap();
            rows.into_iter().collect::<HashMap<_, _>>()
        };
        let before = ids().await;

        save(dir.path(), "a", &[user("alpha"), agent("gamma"), user("delta")]);
        assert_eq!(tasks(&index, "beta").await, [""; 0]);
        assert_eq!(tasks(&index, "gamma").await, ["a"]);
        assert_eq!(tasks(&index, "delta").await, ["a"]);
        assert_eq!(ids().await["alpha"], before["alpha"]);

        // Rolled back.
        save(dir.path(), "a", &[user("alpha")]);
        assert_eq!(tasks(&index, "delta").await, [""; 0]);

        std::fs::remove_file(dir.path().join("b.json")).unwrap();
        index.forget("b").await;
        assert_eq!(ids().await.len(), 1);
        std::fs::remove_file(dir.path().join("a.json")).unwrap();
        assert_eq!(tasks(&index, "alpha").await, [""; 0]);
    }

    #[tokio::test]
    async fn a_long_conversation_leaves_room_for_other_tasks() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), "long", &vec![user("needle"); 500]);
        save(dir.path(), "short", &[agent("a needle in a much longer message about something else entirely")]);
        let index = index(dir.path());
        assert_eq!(tasks(&index, "needle").await, ["long", "short"]);
        let found = index.search("needle", 1).await.unwrap().results;
        assert_eq!((found.len(), found[0].match_count, found[0].top_hits.len()), (1, 500, 3));
    }

    #[tokio::test]
    async fn builds_a_damaged_or_older_index_again_and_creates_none_for_an_empty_store() {
        let dir = tempfile::tempdir().unwrap();
        let index = index(dir.path());
        let path = dir.path().join(FILE);
        assert_eq!(tasks(&index, "alpha").await, [""; 0]);
        assert!(!path.exists());

        save(dir.path(), "a", &[user("alpha")]);
        std::fs::write(&path, "not a database, but long enough to be read as the header of one".repeat(20)).unwrap();
        assert_eq!(tasks(&index, "alpha").await, ["a"]);

        let mut db = SqliteConnection::connect_with(&options(&path)).await.unwrap();
        sqlx::query("DROP TABLE messages").execute(&mut db).await.unwrap();
        sqlx::query("PRAGMA user_version = 0").execute(&mut db).await.unwrap();
        db.close().await.unwrap();
        assert_eq!(tasks(&index, "alpha").await, ["a"]);
    }

    #[test]
    fn shows_one_line_around_the_first_match_in_utf16() {
        let words = highlight_words("Backoff 超时");
        let text =
            format!("{}\n\n  😀 set retryBackoff and backoffice, 登录超时 {}", "x ".repeat(100), "y ".repeat(200));
        let (snippet, highlights) = snippet(text, &words);
        assert!(snippet.starts_with('…') && snippet.ends_with('…') && !snippet.contains('\n'), "{snippet}");
        assert!(snippet.contains("😀 set retryBackoff"), "{snippet}");
        let hit =
            AgentSearchHit { subagent_id: None, entry_index: 0, kind: AgentSearchHitKind::User, snippet, highlights };
        assert_eq!(lit(&hit), ["Backoff", "backoff", "超时"]);
        assert_eq!(super::snippet("short".into(), &words), ("short".into(), Vec::new()));
        assert_eq!(super::snippet("The subagent verified the backoff".into(), &words).0, "…verified the backoff");
    }

    #[tokio::test]
    async fn search_task_scopes_to_one_task_and_its_subagents_without_indexing_others() {
        let dir = tempfile::tempdir().unwrap();
        let task_a = json!({
            "task": {"id": "a"},
            "entries": [
                user("cache utility per hour"),
                agent("cache utility sizing curve in cache.rs"),
                agent("unrelated note"),
                agent("cache utility regression tests"),
            ],
            "subagents": [],
        });
        std::fs::write(dir.path().join("a.json"), task_a.to_string()).unwrap();
        let sidecar_a = json!({
            "subagents": [{
                "id": "sub-explore",
                "parent": null,
                "entries": [agent("found cache utility helper in worker/evict.rs")]
            }],
            "cards": []
        });
        std::fs::write(dir.path().join("a.subagents"), sidecar_a.to_string()).unwrap();
        save(dir.path(), "b", &[agent("cache utility in another task")]);

        let index = index(dir.path());
        let found = loop {
            let res = index.search_task("a", None, "cache utility", 2).await.unwrap();
            if !res.indexing {
                break res;
            }
        };
        assert_eq!(found.match_count, 4);
        assert_eq!(found.hits.len(), 2);

        let all = index.search_task("a", None, "cache utility", 20).await.unwrap();
        assert_eq!(all.match_count, 4);
        assert_eq!(all.hits.len(), 4);
        let places: Vec<_> = all.hits.iter().map(|h| (h.subagent_id.as_deref(), h.entry_index, h.kind)).collect();
        assert!(places.contains(&(None, 0, AgentSearchHitKind::User)), "{places:?}");
        assert!(places.contains(&(None, 1, AgentSearchHitKind::Agent)), "{places:?}");
        assert!(places.contains(&(None, 3, AgentSearchHitKind::Agent)), "{places:?}");
        assert!(places.contains(&(Some("sub-explore"), 0, AgentSearchHitKind::Agent)), "{places:?}");

        // Only task `a` was indexed; task `b` was left unread.
        let mut db = SqliteConnection::connect_with(&options(&dir.path().join(FILE))).await.unwrap();
        let indexed_tasks: Vec<String> = sqlx::query_scalar("SELECT id FROM tasks").fetch_all(&mut db).await.unwrap();
        db.close().await.unwrap();
        assert_eq!(indexed_tasks, ["a"]);

        // Invalid or traversal task IDs safely return empty.
        assert_eq!(index.search_task("../a", None, "cache utility", 20).await.unwrap().match_count, 0);
        assert_eq!(index.search_task("", None, "cache utility", 20).await.unwrap().match_count, 0);

        // Updating task `a`'s subagent sidecar refreshes on the next single-task search.
        let sidecar_a2 = json!({
            "subagents": [{
                "id": "sub-explore",
                "parent": null,
                "entries": [agent("found cache utility helper and timeout backoff")]
            }],
            "cards": []
        });
        std::fs::write(dir.path().join("a.subagents"), sidecar_a2.to_string()).unwrap();
        let updated = loop {
            let res = index.search_task("a", None, "timeout backoff", 20).await.unwrap();
            if !res.indexing {
                break res;
            }
        };
        assert_eq!(updated.match_count, 1);
        assert_eq!(updated.hits[0].subagent_id.as_deref(), Some("sub-explore"));

        // Live in-memory messages while a turn is still streaming are searchable before disk save,
        // and the next disk search cleanly re-syncs once the turn is idle.
        let live_entries =
            [AgentEntry::Agent { text: "streaming live_token_xyz before persist".into(), sent_ms: None }];
        let live = messages_from_entries(std::iter::once(("", live_entries.as_slice())));
        let streamed = index.search_task("a", Some(live), "live_token_xyz", 20).await.unwrap();
        assert_eq!(streamed.match_count, 1);
        assert_eq!(streamed.hits[0].entry_index, 0);
        let synced = index.search_task("a", None, "live_token_xyz", 20).await.unwrap();
        assert_eq!(synced.match_count, 0);
    }

    /// `OPENIDEA_SEARCH_STORE=<store> cargo test -p ide-agent --lib search::tests::measure -- --ignored --nocapture`
    #[tokio::test]
    #[ignore = "measures a real task store"]
    async fn measure() {
        let source = PathBuf::from(std::env::var_os("OPENIDEA_SEARCH_STORE").unwrap());
        let dir = tempfile::tempdir().unwrap();
        for file in task_files(&source) {
            for ext in ["json", "subagents"] {
                let from = file.path.with_extension(ext);
                let _ = std::fs::copy(&from, dir.path().join(from.file_name().unwrap()));
            }
        }
        let index = index(dir.path());
        let started = std::time::Instant::now();
        search(&index, "error").await;
        println!("first search, index built: {:?}", started.elapsed());
        for query in ["error", "the", "a", "登录"] {
            let started = std::time::Instant::now();
            let found = search(&index, query).await;
            println!("{} letters: {} tasks in {:?}", query.len(), found.len(), started.elapsed());
        }
        println!("index: {} KB", std::fs::metadata(dir.path().join(FILE)).unwrap().len() / 1024);
    }
}
