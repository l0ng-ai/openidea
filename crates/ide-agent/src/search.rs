//! Typo-tolerant local full-text search over agent conversation history (Layer 2).
//!
//! Uses an embedded [`tantivy`] index stored as a rebuildable derived cache under
//! `<store_dir>/search-index/`. Canonical task data continues to live in `<task_id>.json`
//! and `<task_id>.subagents`; schema bumps or index corruption trigger an automatic
//! background rebuild.
//!
//! Concurrency & memory hygiene:
//! - [`IndexReader`] stays resident (memory-mapped, lock-free across processes).
//! - [`IndexWriter`] is short-lived: opened with a single thread and minimal 15 MiB arena
//!   only while flushing debounced updates, then dropped after an idle period to return
//!   memory to the OS and release Tantivy's `META_LOCK`.
//! - Headless `--scheduler` workers mark their index non-writable so they never contend
//!   on `META_LOCK`; interactive hosts reconcile task files by mtime/size on startup and
//!   via live task mutations.

use crate::model::{AgentEntry, AgentStatus, AgentTask};
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tantivy::collector::TopDocs;
use tantivy::error::TantivyError;
use tantivy::query::{
    AllQuery, BooleanQuery, BoostQuery, DisjunctionMaxQuery, FuzzyTermQuery, Occur, PhraseQuery, Query, TermQuery,
};
use tantivy::schema::{
    FAST, Field, INDEXED, IndexRecordOption, NumericOptions, STORED, STRING, Schema, TextFieldIndexing, TextOptions,
    Value,
};
use tantivy::tokenizer::{
    AsciiFoldingFilter, LowerCaser, RemoveLongFilter, TextAnalyzer, Token, TokenStream, Tokenizer,
};
use tantivy::{Index, IndexReader, IndexWriter, ReloadPolicy, TantivyDocument, Term};

const INDEX_DIR_NAME: &str = "search-index";
const SCHEMA_VERSION_FILE: &str = "schema.version";
const MANIFEST_FILE: &str = "manifest.json";
const SCHEMA_VERSION: &str = "v1";

const CODE_TOKENIZER: &str = "openidea_code";
const CJK_TOKENIZER: &str = "openidea_cjk";

/// Tantivy enforces a 15 MiB minimum heap per writer thread; keeping 1 thread bounds RSS.
const WRITER_ARENA_BYTES: usize = 15_000_000;
const FLUSH_DEBOUNCE: Duration = Duration::from_millis(350);
const WRITER_IDLE_DROP: Duration = Duration::from_secs(15);
const EXTERNAL_STAT_INTERVAL: Duration = Duration::from_secs(5);
/// Commit reconciled tasks in small incremental chunks so searches see progressive results immediately.
const RECONCILE_BATCH_SIZE: usize = 25;

/// Maximum UTF-8 bytes stored/indexed per entry for primary conversation text.
const MAX_PRIMARY_BYTES: usize = 16 * 1024;
/// Maximum UTF-8 bytes stored/indexed per entry for opt-in tool output and thoughts.
const MAX_NOISE_BYTES: usize = 4 * 1024;
const MAX_SNIPPET_CHARS: usize = 150;
const MAX_HITS_PER_TASK: usize = 3;

/// Kind of conversation entry that matched a history search query.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentSearchHitKind {
    User,
    Agent,
    Subagent,
    Tool,
    Thought,
    Plan,
    Question,
}

impl AgentSearchHitKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Agent => "agent",
            Self::Subagent => "subagent",
            Self::Tool => "tool",
            Self::Thought => "thought",
            Self::Plan => "plan",
            Self::Question => "question",
        }
    }

    fn from_str(s: &str) -> Self {
        match s {
            "user" => Self::User,
            "agent" => Self::Agent,
            "subagent" => Self::Subagent,
            "tool" => Self::Tool,
            "thought" => Self::Thought,
            "plan" => Self::Plan,
            "question" => Self::Question,
            _ => Self::Agent,
        }
    }
}

/// Highlight range in UTF-16 code units within [`AgentSearchHit::snippet`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchHighlight {
    pub start: u32,
    pub end: u32,
}

/// One matching entry inside a task's conversation (or one of its subagents).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchHit {
    pub subagent_id: Option<String>,
    pub entry_index: u32,
    pub kind: AgentSearchHitKind,
    pub snippet: String,
    pub highlights: Vec<AgentSearchHighlight>,
    pub timestamp_ms: Option<f64>,
}

/// Ranked task group returned by conversation-history search.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchTaskResult {
    pub task_id: String,
    pub archived: bool,
    pub match_count: u32,
    pub top_hits: Vec<AgentSearchHit>,
}

/// Result of searching across a project's agent conversation history.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentHistorySearchResult {
    pub results: Vec<AgentSearchTaskResult>,
    /// True while background startup reconciliation is still indexing saved task files.
    pub indexing: bool,
    /// Query text with structured operators stripped (useful for seeding Find in Conversation).
    pub plain_query: String,
}

/// Canonical task payload fed into [`AgentSearchIndex`] for indexing.
#[derive(Clone, Debug)]
pub struct TaskSearchInput {
    pub task_id: String,
    pub title: String,
    pub project_name: String,
    pub branch: Option<String>,
    pub archived: bool,
    pub updated_ms: Option<f64>,
    pub entries: Vec<AgentEntry>,
    pub subagents: Vec<(String, Vec<AgentEntry>)>,
    /// On-disk stamp of `<task_id>.json` and `<task_id>.subagents` when known.
    pub stamp: Option<TaskFileStamp>,
}

impl TaskSearchInput {
    pub(crate) fn from_task(
        task: &AgentTask,
        entries: Vec<AgentEntry>,
        subagents: Vec<(String, Vec<AgentEntry>)>,
        stamp: Option<TaskFileStamp>,
    ) -> Self {
        let project_name = task
            .project_root
            .as_ref()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        Self {
            task_id: task.id.clone(),
            title: task.title.clone(),
            project_name,
            branch: task.branch.clone(),
            archived: task.status == AgentStatus::Archived,
            updated_ms: (task.updated_ms > 0.0)
                .then_some(task.updated_ms)
                .or_else(|| (task.created_ms > 0.0).then_some(task.created_ms)),
            entries,
            subagents,
            stamp,
        }
    }
}

/// File modification stamp used to avoid re-indexing unchanged `<task_id>.json` files on startup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskFileStamp {
    pub json_mtime_ms: u64,
    pub json_len: u64,
    pub subagents_mtime_ms: Option<u64>,
    pub subagents_len: Option<u64>,
}

pub(crate) fn stamp_for_task_file(task_json: &Path) -> Option<TaskFileStamp> {
    let meta = std::fs::metadata(task_json).ok()?;
    let json_mtime_ms =
        meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
    let sub_path = task_json.with_extension("subagents");
    let (subagents_mtime_ms, subagents_len) = match std::fs::metadata(&sub_path) {
        Ok(sub_meta) => (
            Some(
                sub_meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            ),
            Some(sub_meta.len()),
        ),
        Err(_) => (None, None),
    };
    Some(TaskFileStamp { json_mtime_ms, json_len: meta.len(), subagents_mtime_ms, subagents_len })
}

/// Abstraction over the conversation-history search backend so Layer 3 (hybrid semantic RRF)
/// can compose with Layer 2 without changing callers.
pub trait AgentSearchIndex: Send + Sync {
    fn upsert_task(&self, input: TaskSearchInput);
    fn remove_task(&self, task_id: &str);
    fn search(&self, query: &str, include_tools: bool, limit: usize) -> IdeResult<AgentHistorySearchResult>;
}

// ---------------------------------------------------------------------------
// Custom Tokenizers: Code-aware (camelCase / snake_case / paths) + CJK bigram
// ---------------------------------------------------------------------------

fn is_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3040..=0x30FF // Hiragana & Katakana
            | 0x3400..=0x4DBF // CJK Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
            | 0x20000..=0x2A6DF // CJK Extension B
    )
}

#[derive(Clone)]
struct CodeTokenizer;

struct VecTokenStream {
    tokens: Vec<Token>,
    index: usize,
}

impl TokenStream for VecTokenStream {
    fn advance(&mut self) -> bool {
        if self.index < self.tokens.len() {
            self.index += 1;
            true
        } else {
            false
        }
    }

    fn token(&self) -> &Token {
        &self.tokens[self.index - 1]
    }

    fn token_mut(&mut self) -> &mut Token {
        &mut self.tokens[self.index - 1]
    }
}

/// Splits an identifier/word span (alphanumeric + `_`) into sub-token byte ranges relative to `run`.
fn split_code_subparts(run: &str) -> Vec<(usize, usize)> {
    let chars: Vec<(usize, char)> = run.char_indices().collect();
    let mut parts = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].1 == '_' {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let start_byte = chars[i].0;
        let mut j = i + 1;
        while j < chars.len() {
            let prev = chars[j - 1].1;
            let curr = chars[j].1;
            if curr == '_' {
                break;
            }
            // camelCase: lower/digit -> Upper
            if (prev.is_lowercase() || prev.is_ascii_digit()) && curr.is_uppercase() {
                break;
            }
            // ACRONYMWord: Upper -> Upper followed by lower (split before the second Upper)
            if prev.is_uppercase() && curr.is_uppercase() && j + 1 < chars.len() && chars[j + 1].1.is_lowercase() {
                break;
            }
            // letter <-> digit boundary
            if prev.is_alphabetic() && curr.is_ascii_digit() || prev.is_ascii_digit() && curr.is_alphabetic() {
                break;
            }
            j += 1;
        }
        let end_byte = if j < chars.len() { chars[j].0 } else { run.len() };
        if end_byte > start_byte {
            parts.push((start_byte, end_byte));
        }
        i = j;
    }
    parts
}

fn tokenize_code_spans(text: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut pos = 0usize;
    let bytes = text.as_bytes();
    let mut iter = text.char_indices().peekable();

    while let Some(&(start, ch)) = iter.peek() {
        if !(ch.is_alphanumeric() || ch == '_') || is_cjk_char(ch) {
            iter.next();
            continue;
        }
        let mut end = start + ch.len_utf8();
        iter.next();
        while let Some(&(idx, c)) = iter.peek() {
            if (c.is_alphanumeric() || c == '_') && !is_cjk_char(c) {
                end = idx + c.len_utf8();
                iter.next();
            } else {
                break;
            }
        }
        let run = &text[start..end];
        if run.bytes().all(|b| b == b'_') {
            continue;
        }
        let subparts = split_code_subparts(run);
        if subparts.is_empty() {
            continue;
        }
        let first_pos = pos;
        if subparts.len() > 1 && run.len() <= 64 {
            // Emit the full compound identifier at the start position so exact/fuzzy matches
            // on joined names (e.g. `blobstore`, `retry_backoff_ms`) succeed alongside sub-parts.
            tokens.push(Token {
                offset_from: start,
                offset_to: end,
                position: first_pos,
                text: run.to_owned(),
                position_length: subparts.len(),
            });
            if run.contains('_') {
                let joined: String = run.chars().filter(|&c| c != '_').collect();
                if !joined.is_empty() && joined.len() <= 64 {
                    tokens.push(Token {
                        offset_from: start,
                        offset_to: end,
                        position: first_pos,
                        text: joined,
                        position_length: subparts.len(),
                    });
                }
            }
        }
        for (rel_s, rel_e) in subparts {
            let abs_s = start + rel_s;
            let abs_e = start + rel_e;
            debug_assert!(abs_e <= bytes.len());
            tokens.push(Token {
                offset_from: abs_s,
                offset_to: abs_e,
                position: pos,
                text: text[abs_s..abs_e].to_owned(),
                position_length: 1,
            });
            pos += 1;
        }
    }
    tokens
}

impl Tokenizer for CodeTokenizer {
    type TokenStream<'a> = VecTokenStream;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> Self::TokenStream<'a> {
        VecTokenStream { tokens: tokenize_code_spans(text), index: 0 }
    }
}

#[derive(Clone)]
struct CjkBigramTokenizer;

fn tokenize_cjk_spans(text: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut pos = 0usize;
    let mut iter = text.char_indices().peekable();
    let mut run: Vec<(usize, usize, char)> = Vec::new();

    while let Some(&(_idx, ch)) = iter.peek() {
        if !is_cjk_char(ch) {
            iter.next();
            continue;
        }
        run.clear();
        while let Some(&(i, c)) = iter.peek() {
            if is_cjk_char(c) {
                run.push((i, i + c.len_utf8(), c));
                iter.next();
            } else {
                break;
            }
        }
        if run.len() == 1 {
            let (s, e, c) = run[0];
            tokens.push(Token { offset_from: s, offset_to: e, position: pos, text: c.to_string(), position_length: 1 });
            pos += 1;
        } else {
            for win in run.windows(2) {
                let s = win[0].0;
                let e = win[1].1;
                tokens.push(Token {
                    offset_from: s,
                    offset_to: e,
                    position: pos,
                    text: text[s..e].to_owned(),
                    position_length: 1,
                });
                pos += 1;
            }
        }
    }
    tokens
}

impl Tokenizer for CjkBigramTokenizer {
    type TokenStream<'a> = VecTokenStream;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> Self::TokenStream<'a> {
        VecTokenStream { tokens: tokenize_cjk_spans(text), index: 0 }
    }
}

fn code_analyzer() -> TextAnalyzer {
    TextAnalyzer::builder(CodeTokenizer)
        .filter(RemoveLongFilter::limit(64))
        .filter(LowerCaser)
        .filter(AsciiFoldingFilter)
        .build()
}

fn cjk_analyzer() -> TextAnalyzer {
    TextAnalyzer::builder(CjkBigramTokenizer).build()
}

fn register_tokenizers(index: &Index) {
    index.tokenizers().register(CODE_TOKENIZER, code_analyzer());
    index.tokenizers().register(CJK_TOKENIZER, cjk_analyzer());
}

fn analyze_cjk_terms(text: &str) -> Vec<String> {
    let mut analyzer = cjk_analyzer();
    let mut stream = analyzer.token_stream(text);
    let mut out = Vec::new();
    while stream.advance() {
        out.push(stream.token().text.clone());
    }
    out
}

/// Extracts query tokens for code/Latin search: keeps single unsplit words whole for typo
/// tolerance (e.g. `blbstore`), while splitting camelCase/snake_case/path tokens into parts
/// (e.g. `ClientConfig` -> `client`, `config`).
fn normalize_query_token(raw: &str) -> Vec<String> {
    let mut analyzer = code_analyzer();
    let mut stream = analyzer.token_stream(raw);
    let mut by_pos: Vec<(usize, String)> = Vec::new();
    while stream.advance() {
        let tok = stream.token();
        by_pos.push((tok.position, tok.text.clone()));
    }
    if by_pos.is_empty() {
        return Vec::new();
    }
    if !raw.contains(['_', '/', '\\', '.', ':', '-'])
        && raw.chars().all(|c| c.is_alphanumeric())
        && split_code_subparts(raw).len() == 1
    {
        let folded = fold_single_word(raw);
        if !folded.is_empty() {
            return vec![folded];
        }
    }
    let mut out = Vec::new();
    let mut last_pos = usize::MAX;
    for (pos, text) in by_pos {
        if pos == last_pos {
            if let Some(slot) = out.last_mut() {
                *slot = text;
            }
        } else {
            out.push(text);
            last_pos = pos;
        }
    }
    out
}

fn fold_single_word(raw: &str) -> String {
    let mut analyzer = TextAnalyzer::builder(tantivy::tokenizer::RawTokenizer::default())
        .filter(LowerCaser)
        .filter(AsciiFoldingFilter)
        .build();
    let mut stream = analyzer.token_stream(raw);
    if stream.advance() { stream.token().text.clone() } else { String::new() }
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct SearchFields {
    task_id: Field,
    subagent_id: Field,
    entry_index: Field,
    kind: Field,
    archived: Field,
    timestamp_ms: Field,
    branch: Field,
    project_name: Field,
    file_paths: Field,
    body_text: Field,
    noise_text: Field,
    cjk_primary: Field,
    cjk_noise: Field,
    snippet_source: Field,
    noise_snippet_source: Field,
}

fn build_schema() -> (Schema, SearchFields) {
    let mut builder = Schema::builder();

    let code_indexed = TextOptions::default().set_indexing_options(
        TextFieldIndexing::default()
            .set_tokenizer(CODE_TOKENIZER)
            .set_index_option(IndexRecordOption::WithFreqsAndPositions),
    );
    let cjk_indexed = TextOptions::default().set_indexing_options(
        TextFieldIndexing::default()
            .set_tokenizer(CJK_TOKENIZER)
            .set_index_option(IndexRecordOption::WithFreqsAndPositions),
    );
    let u64_indexed_stored = NumericOptions::default().set_indexed().set_stored();
    let u64_fast_stored = NumericOptions::default().set_fast().set_stored();

    let task_id = builder.add_text_field("task_id", STRING | STORED);
    let subagent_id = builder.add_text_field("subagent_id", STORED);
    let entry_index = builder.add_u64_field("entry_index", STORED);
    let kind = builder.add_text_field("kind", STRING | STORED);
    let archived = builder.add_u64_field("archived", u64_indexed_stored);
    let timestamp_ms = builder.add_u64_field("timestamp_ms", u64_fast_stored);
    let branch = builder.add_text_field("branch", code_indexed.clone());
    let project_name = builder.add_text_field("project_name", code_indexed.clone());
    let file_paths = builder.add_text_field("file_paths", code_indexed.clone());
    // Single shared body field prevents BM25 sparse-field avgdl distortion across entry kinds;
    // kind priority (`User > Agent > Tool > Thought`) is applied deterministically at scoring time.
    let body_text = builder.add_text_field("body_text", code_indexed.clone());
    let noise_text = builder.add_text_field("noise_text", code_indexed);
    let cjk_primary = builder.add_text_field("cjk_primary", cjk_indexed.clone());
    let cjk_noise = builder.add_text_field("cjk_noise", cjk_indexed);
    let snippet_source = builder.add_text_field("snippet_source", STORED);
    let noise_snippet_source = builder.add_text_field("noise_snippet_source", STORED);

    let _ = (FAST, INDEXED);
    let fields = SearchFields {
        task_id,
        subagent_id,
        entry_index,
        kind,
        archived,
        timestamp_ms,
        branch,
        project_name,
        file_paths,
        body_text,
        noise_text,
        cjk_primary,
        cjk_noise,
        snippet_source,
        noise_snippet_source,
    };
    (builder.build(), fields)
}

// ---------------------------------------------------------------------------
// Document extraction from AgentEntry
// ---------------------------------------------------------------------------

fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Filters out obvious base64 / data-URI blobs from raw text before indexing.
fn sanitize_text(s: &str, max_bytes: usize) -> String {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let bounded = truncate_utf8(trimmed, max_bytes);
    if !bounded.contains("data:image/") && !bounded.contains(";base64,") {
        return bounded.to_owned();
    }
    let mut out = String::with_capacity(bounded.len().min(1024));
    for word in bounded.split_whitespace() {
        if word.len() > 128 && (word.contains(";base64,") || is_base64_blob(word)) {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

fn is_base64_blob(s: &str) -> bool {
    s.len() > 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

fn join_non_empty<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
    let mut out = String::new();
    for part in parts {
        let t = part.trim();
        if t.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(t);
    }
    out
}

struct ExtractedEntry {
    kind: AgentSearchHitKind,
    user_text: String,
    agent_text: String,
    meta_text: String,
    file_paths: String,
    noise_text: String,
    snippet_source: String,
    noise_snippet_source: String,
    timestamp_ms: Option<f64>,
}

fn extract_entry(entry: &AgentEntry, fallback_ts: Option<f64>) -> Option<ExtractedEntry> {
    match entry {
        AgentEntry::User { text, attachments, sent_ms, turn_diffs, .. } => {
            let clean = sanitize_text(text, MAX_PRIMARY_BYTES);
            let mut paths: Vec<String> = Vec::new();
            for a in attachments {
                if !a.trim().is_empty() {
                    paths.push(a.clone());
                }
            }
            for d in turn_diffs {
                paths.push(d.path.to_string_lossy().into_owned());
            }
            let file_paths = join_non_empty(paths.iter().map(String::as_str));
            if clean.is_empty() && file_paths.is_empty() {
                return None;
            }
            let snippet_source = if !clean.is_empty() { clean.clone() } else { file_paths.clone() };
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::User,
                user_text: clean,
                agent_text: String::new(),
                meta_text: String::new(),
                file_paths,
                noise_text: String::new(),
                snippet_source,
                noise_snippet_source: String::new(),
                timestamp_ms: sent_ms.or(fallback_ts),
            })
        }
        AgentEntry::Agent { text, sent_ms } => {
            let clean = sanitize_text(text, MAX_PRIMARY_BYTES);
            if clean.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Agent,
                user_text: String::new(),
                agent_text: clean.clone(),
                meta_text: String::new(),
                file_paths: String::new(),
                noise_text: String::new(),
                snippet_source: clean,
                noise_snippet_source: String::new(),
                timestamp_ms: sent_ms.or(fallback_ts),
            })
        }
        AgentEntry::Question { title, questions, chosen, .. } => {
            let mut parts: Vec<&str> = Vec::new();
            parts.push(title.as_str());
            for q in questions {
                parts.push(q.header.as_str());
                parts.push(q.question.as_str());
                for opt in &q.options {
                    parts.push(opt.label.as_str());
                }
            }
            if let Some(c) = chosen.as_deref() {
                parts.push(c);
            }
            let clean = sanitize_text(&join_non_empty(parts), MAX_PRIMARY_BYTES);
            if clean.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Question,
                user_text: clean.clone(),
                agent_text: String::new(),
                meta_text: String::new(),
                file_paths: String::new(),
                noise_text: String::new(),
                snippet_source: clean,
                noise_snippet_source: String::new(),
                timestamp_ms: fallback_ts,
            })
        }
        AgentEntry::Plan { items, explanation } => {
            let mut parts: Vec<&str> = Vec::new();
            if let Some(e) = explanation.as_deref() {
                parts.push(e);
            }
            for item in items {
                parts.push(item.content.as_str());
            }
            let clean = sanitize_text(&join_non_empty(parts), MAX_PRIMARY_BYTES);
            if clean.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Plan,
                user_text: String::new(),
                agent_text: clean.clone(),
                meta_text: String::new(),
                file_paths: String::new(),
                noise_text: String::new(),
                snippet_source: clean,
                noise_snippet_source: String::new(),
                timestamp_ms: fallback_ts,
            })
        }
        AgentEntry::Subagent { title, description, prompt, reply, error, started_ms, .. } => {
            let clean = sanitize_text(
                &join_non_empty([
                    title.as_deref().unwrap_or(""),
                    description.as_deref().unwrap_or(""),
                    prompt.as_deref().unwrap_or(""),
                    reply.as_deref().unwrap_or(""),
                    error.as_deref().unwrap_or(""),
                ]),
                MAX_PRIMARY_BYTES,
            );
            if clean.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Subagent,
                user_text: String::new(),
                agent_text: clean.clone(),
                meta_text: String::new(),
                file_paths: String::new(),
                noise_text: String::new(),
                snippet_source: clean,
                noise_snippet_source: String::new(),
                timestamp_ms: Some(*started_ms),
            })
        }
        AgentEntry::Message { text, .. } => {
            let clean = sanitize_text(text, MAX_PRIMARY_BYTES);
            if clean.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Subagent,
                user_text: String::new(),
                agent_text: clean.clone(),
                meta_text: String::new(),
                file_paths: String::new(),
                noise_text: String::new(),
                snippet_source: clean,
                noise_snippet_source: String::new(),
                timestamp_ms: fallback_ts,
            })
        }
        AgentEntry::Tool { title, command, description, locations, diffs, output, started_ms, .. } => {
            let meta_text = sanitize_text(
                &join_non_empty([
                    title.as_str(),
                    command.as_deref().unwrap_or(""),
                    description.as_deref().unwrap_or(""),
                ]),
                MAX_PRIMARY_BYTES,
            );
            let mut paths: Vec<String> = Vec::new();
            for loc in locations {
                paths.push(loc.to_string_lossy().into_owned());
            }
            for diff in diffs {
                paths.push(diff.path.to_string_lossy().into_owned());
            }
            let file_paths = join_non_empty(paths.iter().map(String::as_str));
            let noise_text = output.as_deref().map(|o| sanitize_text(o, MAX_NOISE_BYTES)).unwrap_or_default();
            if meta_text.is_empty() && file_paths.is_empty() && noise_text.is_empty() {
                return None;
            }
            let snippet_source = if !meta_text.is_empty() { meta_text.clone() } else { file_paths.clone() };
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Tool,
                user_text: String::new(),
                agent_text: String::new(),
                meta_text,
                file_paths,
                noise_text: noise_text.clone(),
                snippet_source,
                noise_snippet_source: noise_text,
                timestamp_ms: started_ms.or(fallback_ts),
            })
        }
        AgentEntry::Thought { text, started_ms } => {
            let noise_text = sanitize_text(text, MAX_NOISE_BYTES);
            if noise_text.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Thought,
                user_text: String::new(),
                agent_text: String::new(),
                meta_text: String::new(),
                file_paths: String::new(),
                noise_text: noise_text.clone(),
                snippet_source: String::new(),
                noise_snippet_source: noise_text,
                timestamp_ms: started_ms.or(fallback_ts),
            })
        }
        AgentEntry::Permission { title, command, reason, questions, chosen, .. } => {
            let mut parts: Vec<&str> = vec![title.as_str()];
            if let Some(c) = command.as_deref() {
                parts.push(c);
            }
            if let Some(r) = reason.as_deref() {
                parts.push(r);
            }
            for q in questions {
                parts.push(q.question.as_str());
            }
            if let Some(c) = chosen.as_deref() {
                parts.push(c);
            }
            let meta_text = sanitize_text(&join_non_empty(parts), MAX_PRIMARY_BYTES);
            if meta_text.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Tool,
                user_text: String::new(),
                agent_text: String::new(),
                meta_text: meta_text.clone(),
                file_paths: String::new(),
                noise_text: String::new(),
                snippet_source: meta_text,
                noise_snippet_source: String::new(),
                timestamp_ms: fallback_ts,
            })
        }
        AgentEntry::Notice { title, description, .. } => {
            let meta_text = sanitize_text(&join_non_empty([title.as_str(), description.as_str()]), MAX_PRIMARY_BYTES);
            if meta_text.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Agent,
                user_text: String::new(),
                agent_text: String::new(),
                meta_text: meta_text.clone(),
                file_paths: String::new(),
                noise_text: String::new(),
                snippet_source: meta_text,
                noise_snippet_source: String::new(),
                timestamp_ms: fallback_ts,
            })
        }
        AgentEntry::Error { message, .. } => {
            let meta_text = sanitize_text(message, MAX_PRIMARY_BYTES);
            if meta_text.is_empty() {
                return None;
            }
            Some(ExtractedEntry {
                kind: AgentSearchHitKind::Agent,
                user_text: String::new(),
                agent_text: String::new(),
                meta_text: meta_text.clone(),
                file_paths: String::new(),
                noise_text: String::new(),
                snippet_source: meta_text,
                noise_snippet_source: String::new(),
                timestamp_ms: fallback_ts,
            })
        }
    }
}

fn build_documents(input: &TaskSearchInput, fields: SearchFields) -> Vec<TantivyDocument> {
    let mut docs = Vec::new();
    let archived_u64 = u64::from(input.archived);
    let branch = input.branch.as_deref().unwrap_or("");
    let project_name = input.project_name.as_str();

    let mut push_timeline = |subagent_id: Option<&str>, entries: &[AgentEntry]| {
        let mut last_ts = input.updated_ms;
        for (idx, entry) in entries.iter().enumerate() {
            let Some(ext) = extract_entry(entry, last_ts) else { continue };
            if ext.timestamp_ms.is_some() {
                last_ts = ext.timestamp_ms;
            }
            let ts_u64 = ext.timestamp_ms.filter(|t| t.is_finite() && *t >= 0.0).map(|t| t as u64).unwrap_or(0);

            let kind = if subagent_id.is_some() && ext.kind == AgentSearchHitKind::Agent {
                AgentSearchHitKind::Subagent
            } else {
                ext.kind
            };
            let mut doc = TantivyDocument::new();
            doc.add_text(fields.task_id, &input.task_id);
            doc.add_text(fields.subagent_id, subagent_id.unwrap_or(""));
            doc.add_u64(fields.entry_index, idx as u64);
            doc.add_text(fields.kind, kind.as_str());
            doc.add_u64(fields.archived, archived_u64);
            doc.add_u64(fields.timestamp_ms, ts_u64);
            if !branch.is_empty() {
                doc.add_text(fields.branch, branch);
            }
            if !project_name.is_empty() {
                doc.add_text(fields.project_name, project_name);
            }
            if !ext.file_paths.is_empty() {
                doc.add_text(fields.file_paths, &ext.file_paths);
            }
            if !ext.user_text.is_empty() {
                doc.add_text(fields.body_text, &ext.user_text);
                doc.add_text(fields.cjk_primary, &ext.user_text);
            }
            if !ext.agent_text.is_empty() {
                doc.add_text(fields.body_text, &ext.agent_text);
                doc.add_text(fields.cjk_primary, &ext.agent_text);
            }
            if !ext.meta_text.is_empty() {
                doc.add_text(fields.body_text, &ext.meta_text);
                doc.add_text(fields.cjk_primary, &ext.meta_text);
            }
            if !ext.noise_text.is_empty() {
                doc.add_text(fields.noise_text, &ext.noise_text);
                doc.add_text(fields.cjk_noise, &ext.noise_text);
            }
            if !ext.snippet_source.is_empty() {
                doc.add_text(fields.snippet_source, &ext.snippet_source);
            }
            if !ext.noise_snippet_source.is_empty() {
                doc.add_text(fields.noise_snippet_source, &ext.noise_snippet_source);
            }
            docs.push(doc);
        }
    };

    push_timeline(None, &input.entries);
    for (sub_id, sub_entries) in &input.subagents {
        push_timeline(Some(sub_id.as_str()), sub_entries);
    }
    docs
}

// ---------------------------------------------------------------------------
// Query parsing & adaptive fuzzy BM25 query construction
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct ParsedQuery {
    phrases: Vec<String>,
    code_terms: Vec<String>,
    cjk_terms: Vec<String>,
    from_kinds: Vec<AgentSearchHitKind>,
    file_filters: Vec<String>,
    branch_filters: Vec<String>,
    archived_filter: Option<bool>,
    include_tools: bool,
    plain_query: String,
    trailing_incomplete: bool,
}

impl ParsedQuery {
    fn is_empty(&self) -> bool {
        self.phrases.is_empty()
            && self.code_terms.is_empty()
            && self.cjk_terms.is_empty()
            && self.from_kinds.is_empty()
            && self.file_filters.is_empty()
            && self.branch_filters.is_empty()
            && self.archived_filter.is_none()
    }
}

fn parse_query(raw: &str, include_tools_toggle: bool) -> ParsedQuery {
    let mut parsed = ParsedQuery {
        include_tools: include_tools_toggle,
        trailing_incomplete: !raw.ends_with(char::is_whitespace) && !raw.ends_with('"'),
        ..Default::default()
    };

    let mut plain_parts: Vec<String> = Vec::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        if chars[i] == '"' {
            i += 1;
            let start = i;
            while i < chars.len() && chars[i] != '"' {
                i += 1;
            }
            let phrase: String = chars[start..i].iter().collect();
            if i < chars.len() && chars[i] == '"' {
                i += 1;
            }
            let trimmed = phrase.trim();
            if !trimmed.is_empty() {
                parsed.phrases.push(trimmed.to_owned());
                plain_parts.push(trimmed.to_owned());
            }
            continue;
        }
        let start = i;
        while i < chars.len() && !chars[i].is_whitespace() {
            i += 1;
        }
        let tok: String = chars[start..i].iter().collect();

        // Structured operators (`from:`, `file:`, `branch:`, `is:`, `in:`).
        if let Some((prefix, value)) = tok.split_once(':') {
            let value = value.trim_matches('"');
            let lower_prefix = prefix.to_ascii_lowercase();
            let lower_val = value.to_ascii_lowercase();
            match lower_prefix.as_str() {
                "from" if !lower_val.is_empty() => {
                    match lower_val.as_str() {
                        "me" | "user" => parsed.from_kinds.push(AgentSearchHitKind::User),
                        "agent" | "assistant" => parsed.from_kinds.push(AgentSearchHitKind::Agent),
                        "subagent" => parsed.from_kinds.push(AgentSearchHitKind::Subagent),
                        "tool" | "tools" => {
                            parsed.from_kinds.push(AgentSearchHitKind::Tool);
                            parsed.include_tools = true;
                        }
                        "thought" | "thinking" => {
                            parsed.from_kinds.push(AgentSearchHitKind::Thought);
                            parsed.include_tools = true;
                        }
                        "plan" => parsed.from_kinds.push(AgentSearchHitKind::Plan),
                        "question" => parsed.from_kinds.push(AgentSearchHitKind::Question),
                        _ => {}
                    }
                    continue;
                }
                "file" | "path" if !value.is_empty() => {
                    parsed.file_filters.push(value.to_owned());
                    continue;
                }
                "branch" if !value.is_empty() => {
                    parsed.branch_filters.push(value.to_owned());
                    continue;
                }
                "is" if !lower_val.is_empty() => {
                    match lower_val.as_str() {
                        "archived" => parsed.archived_filter = Some(true),
                        "active" => parsed.archived_filter = Some(false),
                        _ => {}
                    }
                    continue;
                }
                "-is" if lower_val == "archived" => {
                    parsed.archived_filter = Some(false);
                    continue;
                }
                "in" if matches!(lower_val.as_str(), "tools" | "tool" | "thoughts" | "thinking") => {
                    parsed.include_tools = true;
                    continue;
                }
                _ => {}
            }
        }

        plain_parts.push(tok.clone());
        let cjk = analyze_cjk_terms(&tok);
        parsed.cjk_terms.extend(cjk);
        let code = normalize_query_token(&tok);
        parsed.code_terms.extend(code);
    }

    parsed.plain_query = plain_parts.join(" ");
    parsed
}

fn fuzzy_distance_for(term: &str) -> u8 {
    let len = term.chars().count();
    if len <= 3 {
        0
    } else if len <= 6 {
        1
    } else {
        2
    }
}

fn build_code_term_query(term_text: &str, is_trailing: bool, fields: &[(Field, f32)]) -> Box<dyn Query> {
    let mut alternatives: Vec<Box<dyn Query>> = Vec::new();
    let dist = fuzzy_distance_for(term_text);
    let char_len = term_text.chars().count();

    for &(field, weight) in fields {
        let term = Term::from_field_text(field, term_text);
        // Exact match (4.0x).
        let exact = TermQuery::new(term.clone(), IndexRecordOption::WithFreqs);
        alternatives.push(Box::new(BoostQuery::new(Box::new(exact), weight * 4.0)));

        // Prefix match on the trailing live-typed token (2.0x).
        if is_trailing && char_len >= 2 {
            let prefix = FuzzyTermQuery::new_prefix(term.clone(), 0, true);
            alternatives.push(Box::new(BoostQuery::new(Box::new(prefix), weight * 2.0)));
        }

        // Typo-tolerant Levenshtein automaton (transposition cost 1) (1.0x).
        if dist > 0 {
            let fuzzy = if is_trailing {
                FuzzyTermQuery::new_prefix(term, dist, true)
            } else {
                FuzzyTermQuery::new(term, dist, true)
            };
            alternatives.push(Box::new(BoostQuery::new(Box::new(fuzzy), weight)));
        }
    }

    Box::new(DisjunctionMaxQuery::with_tie_breaker(alternatives, 0.1))
}

fn build_phrase_query(
    phrase: &str,
    code_fields: &[(Field, f32)],
    cjk_fields: &[(Field, f32)],
) -> Option<Box<dyn Query>> {
    let mut alternatives: Vec<Box<dyn Query>> = Vec::new();

    // Phrase over code sub-tokens.
    let raw_code = tokenize_code_spans(phrase);
    // Keep one atomic sub-token per position for PhraseQuery.
    let mut seq: Vec<String> = Vec::new();
    let mut last_pos = usize::MAX;
    for tok in raw_code {
        let norm = fold_single_word(&tok.text);
        if norm.is_empty() {
            continue;
        }
        if tok.position == last_pos {
            if let Some(slot) = seq.last_mut() {
                *slot = norm;
            }
        } else {
            seq.push(norm);
            last_pos = tok.position;
        }
    }
    if seq.len() >= 2 {
        for &(field, weight) in code_fields {
            let terms: Vec<Term> = seq.iter().map(|t| Term::from_field_text(field, t)).collect();
            let mut pq = PhraseQuery::new(terms);
            pq.set_slop(1);
            alternatives.push(Box::new(BoostQuery::new(Box::new(pq), weight * 5.0)));
        }
    } else if let Some(single) = seq.first() {
        for &(field, weight) in code_fields {
            let tq = TermQuery::new(Term::from_field_text(field, single), IndexRecordOption::WithFreqs);
            alternatives.push(Box::new(BoostQuery::new(Box::new(tq), weight * 5.0)));
        }
    }

    // Phrase over CJK bigrams.
    let cjk = analyze_cjk_terms(phrase);
    if cjk.len() >= 2 {
        for &(field, weight) in cjk_fields {
            let terms: Vec<Term> = cjk.iter().map(|t| Term::from_field_text(field, t)).collect();
            let pq = PhraseQuery::new(terms);
            alternatives.push(Box::new(BoostQuery::new(Box::new(pq), weight * 5.0)));
        }
    } else if let Some(single) = cjk.first() {
        for &(field, weight) in cjk_fields {
            let tq = TermQuery::new(Term::from_field_text(field, single), IndexRecordOption::WithFreqs);
            alternatives.push(Box::new(BoostQuery::new(Box::new(tq), weight * 5.0)));
        }
    }

    if alternatives.is_empty() {
        None
    } else {
        Some(Box::new(DisjunctionMaxQuery::with_tie_breaker(alternatives, 0.1)))
    }
}

fn build_tantivy_query(parsed: &ParsedQuery, fields: SearchFields) -> Box<dyn Query> {
    let mut code_fields: Vec<(Field, f32)> = vec![(fields.body_text, 2.0), (fields.file_paths, 1.2)];
    let mut cjk_fields: Vec<(Field, f32)> = vec![(fields.cjk_primary, 2.0)];
    if parsed.include_tools {
        code_fields.push((fields.noise_text, 0.4));
        cjk_fields.push((fields.cjk_noise, 0.4));
    }

    let mut must: Vec<(Occur, Box<dyn Query>)> = Vec::new();

    for phrase in &parsed.phrases {
        if let Some(pq) = build_phrase_query(phrase, &code_fields, &cjk_fields) {
            must.push((Occur::Must, pq));
        }
    }

    let last_code_idx = parsed.code_terms.len().saturating_sub(1);
    for (idx, term) in parsed.code_terms.iter().enumerate() {
        let trailing = parsed.trailing_incomplete && idx == last_code_idx && parsed.cjk_terms.is_empty();
        must.push((Occur::Must, build_code_term_query(term, trailing, &code_fields)));
    }

    for cjk in &parsed.cjk_terms {
        let alts: Vec<Box<dyn Query>> = cjk_fields
            .iter()
            .map(|&(field, weight)| {
                let tq = TermQuery::new(Term::from_field_text(field, cjk), IndexRecordOption::WithFreqs);
                Box::new(BoostQuery::new(Box::new(tq), weight * 3.0)) as Box<dyn Query>
            })
            .collect();
        must.push((Occur::Must, Box::new(DisjunctionMaxQuery::with_tie_breaker(alts, 0.1))));
    }

    if !parsed.from_kinds.is_empty() {
        let kind_clauses: Vec<(Occur, Box<dyn Query>)> = parsed
            .from_kinds
            .iter()
            .map(|k| {
                let q = TermQuery::new(Term::from_field_text(fields.kind, k.as_str()), IndexRecordOption::Basic);
                (Occur::Should, Box::new(q) as Box<dyn Query>)
            })
            .collect();
        must.push((Occur::Must, Box::new(BooleanQuery::new(kind_clauses))));
    }

    for file_frag in &parsed.file_filters {
        let toks = normalize_query_token(file_frag);
        for tok in toks {
            let term = Term::from_field_text(fields.file_paths, &tok);
            let q = FuzzyTermQuery::new_prefix(term, 0, true);
            must.push((Occur::Must, Box::new(q)));
        }
    }

    for branch_frag in &parsed.branch_filters {
        let toks = normalize_query_token(branch_frag);
        for tok in toks {
            let term = Term::from_field_text(fields.branch, &tok);
            let q = FuzzyTermQuery::new_prefix(term, 0, true);
            must.push((Occur::Must, Box::new(q)));
        }
    }

    if let Some(archived) = parsed.archived_filter {
        let term = Term::from_field_u64(fields.archived, u64::from(archived));
        must.push((Occur::Must, Box::new(TermQuery::new(term, IndexRecordOption::Basic))));
    }

    // Without tool-output enabled, exclude pure thought entries even for filter-only queries like `is:archived`.
    if !parsed.include_tools && parsed.from_kinds.is_empty() {
        let thought_term = Term::from_field_text(fields.kind, AgentSearchHitKind::Thought.as_str());
        must.push((Occur::MustNot, Box::new(TermQuery::new(thought_term, IndexRecordOption::Basic))));
    }

    if must.is_empty() {
        return Box::new(AllQuery);
    }
    if must.iter().all(|(o, _)| *o == Occur::MustNot) {
        must.push((Occur::Must, Box::new(AllQuery)));
    }
    Box::new(BooleanQuery::new(must))
}

// ---------------------------------------------------------------------------
// Snippet extraction + UTF-16 highlights (handles exact, prefix, fuzzy & CJK)
// ---------------------------------------------------------------------------

/// Optimal String Alignment (restricted Damerau-Levenshtein) distance with early exit at `max_dist`.
fn damerau_levenshtein_within(a: &str, b: &str, max_dist: usize) -> bool {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let m = a.len();
    let n = b.len();
    if m.abs_diff(n) > max_dist {
        return false;
    }
    if m == 0 || n == 0 {
        return m.max(n) <= max_dist;
    }
    let mut prev2 = vec![0usize; n + 1];
    let mut prev1: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0usize; n + 1];

    for i in 1..=m {
        curr[0] = i;
        let mut row_min = curr[0];
        for j in 1..=n {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut val = (prev1[j] + 1).min(curr[j - 1] + 1).min(prev1[j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                val = val.min(prev2[j - 2] + 1);
            }
            curr[j] = val;
            if val < row_min {
                row_min = val;
            }
        }
        if row_min > max_dist {
            return false;
        }
        std::mem::swap(&mut prev2, &mut prev1);
        std::mem::swap(&mut prev1, &mut curr);
    }
    prev1[n] <= max_dist
}

fn token_matches_query(doc_tok: &str, query_tok: &str, is_trailing: bool) -> bool {
    if doc_tok == query_tok {
        return true;
    }
    let q_len = query_tok.chars().count();
    if is_trailing && q_len >= 2 && doc_tok.starts_with(query_tok) {
        return true;
    }
    let dist = fuzzy_distance_for(query_tok) as usize;
    if dist == 0 {
        return false;
    }
    if damerau_levenshtein_within(query_tok, doc_tok, dist) {
        return true;
    }
    if is_trailing && doc_tok.chars().count() > q_len {
        let prefix: String = doc_tok.chars().take(q_len).collect();
        return damerau_levenshtein_within(query_tok, &prefix, dist);
    }
    false
}

/// Collapses runs of whitespace/newlines into single ASCII spaces for clean single-line excerpts.
fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(512));
    let mut prev_ws = true;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn find_match_byte_ranges(text: &str, parsed: &ParsedQuery) -> Vec<(usize, usize)> {
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let lower_text = text.to_lowercase();

    // Phrase matches (case-insensitive substring).
    for phrase in &parsed.phrases {
        let needle = phrase.to_lowercase();
        if needle.is_empty() {
            continue;
        }
        let mut search_from = 0;
        while let Some(rel) = lower_text[search_from..].find(&needle) {
            let s = search_from + rel;
            let e = s + needle.len();
            if text.is_char_boundary(s) && text.is_char_boundary(e) {
                spans.push((s, e));
            }
            search_from = e;
            if spans.len() >= 32 {
                break;
            }
        }
    }

    // Code/Latin tokens (exact, prefix, fuzzy).
    if !parsed.code_terms.is_empty() {
        let mut analyzer = code_analyzer();
        let mut stream = analyzer.token_stream(text);
        let last_idx = parsed.code_terms.len().saturating_sub(1);
        while stream.advance() {
            let tok = stream.token();
            for (idx, q) in parsed.code_terms.iter().enumerate() {
                let trailing = parsed.trailing_incomplete && idx == last_idx && parsed.cjk_terms.is_empty();
                if token_matches_query(&tok.text, q, trailing) {
                    spans.push((tok.offset_from, tok.offset_to));
                    break;
                }
            }
        }
    }

    // CJK bigrams.
    if !parsed.cjk_terms.is_empty() {
        let cjk_set: HashSet<&str> = parsed.cjk_terms.iter().map(String::as_str).collect();
        for tok in tokenize_cjk_spans(text) {
            if cjk_set.contains(tok.text.as_str()) {
                spans.push((tok.offset_from, tok.offset_to));
            }
        }
    }

    // Merge overlapping/adjacent ranges (including underscore-joined identifier sub-parts).
    spans.sort_by_key(|&(s, e)| (s, e));
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (s, e) in spans {
        if let Some(last) = merged.last_mut()
            && (s <= last.1 || (s == last.1 + 1 && text.as_bytes().get(last.1) == Some(&b'_')))
        {
            last.1 = last.1.max(e);
            continue;
        }
        merged.push((s, e));
    }
    merged
}

fn byte_to_utf16_offset(s: &str, byte_idx: usize) -> u32 {
    s[..byte_idx.min(s.len())].encode_utf16().count() as u32
}

/// Builds a concise single-line snippet centered around the best match with UTF-16 highlight spans.
fn build_snippet(raw_text: &str, parsed: &ParsedQuery) -> (String, Vec<AgentSearchHighlight>, bool) {
    let collapsed = collapse_whitespace(raw_text);
    if collapsed.is_empty() {
        return (String::new(), Vec::new(), false);
    }
    let ranges = find_match_byte_ranges(&collapsed, parsed);
    let has_match = !ranges.is_empty();
    let chars: Vec<(usize, char)> = collapsed.char_indices().collect();

    if chars.len() <= MAX_SNIPPET_CHARS {
        let highlights = ranges
            .into_iter()
            .map(|(s, e)| AgentSearchHighlight {
                start: byte_to_utf16_offset(&collapsed, s),
                end: byte_to_utf16_offset(&collapsed, e),
            })
            .collect();
        return (collapsed, highlights, has_match);
    }

    // Center window around the first match (with ~35 chars of leading context).
    let anchor_byte = ranges.first().map(|&(s, _)| s).unwrap_or(0);
    let anchor_char = chars.partition_point(|&(b, _)| b < anchor_byte);
    let mut start_char = anchor_char.saturating_sub(35);
    let end_char = (start_char + MAX_SNIPPET_CHARS).min(chars.len());
    if end_char == chars.len() {
        start_char = end_char.saturating_sub(MAX_SNIPPET_CHARS);
    }

    // Snap start_char forward to a word boundary when trimming the prefix.
    if start_char > 0 {
        let limit = (start_char + 12).min(anchor_char);
        if let Some(rel) = chars[start_char..limit].iter().position(|&(_, c)| c == ' ') {
            start_char += rel + 1;
        }
    }

    let start_byte = chars[start_char].0;
    let end_byte = if end_char < chars.len() { chars[end_char].0 } else { collapsed.len() };
    let slice = &collapsed[start_byte..end_byte];

    let prefix = if start_char > 0 { "…" } else { "" };
    let suffix = if end_char < chars.len() { "…" } else { "" };
    let snippet = format!("{prefix}{slice}{suffix}");
    let prefix_utf16 = prefix.encode_utf16().count() as u32;

    let highlights = ranges
        .into_iter()
        .filter_map(|(s, e)| {
            if e <= start_byte || s >= end_byte {
                return None;
            }
            let cs = s.max(start_byte) - start_byte;
            let ce = e.min(end_byte) - start_byte;
            if cs >= ce {
                return None;
            }
            Some(AgentSearchHighlight {
                start: prefix_utf16 + byte_to_utf16_offset(slice, cs),
                end: prefix_utf16 + byte_to_utf16_offset(slice, ce),
            })
        })
        .collect();

    (snippet, highlights, has_match)
}

// ---------------------------------------------------------------------------
// TantivySearchIndex: lifecycle, debounced short-lived writer, reconciliation
// ---------------------------------------------------------------------------

struct ActiveWriter {
    writer: IndexWriter,
    last_used: Instant,
}

#[derive(Default)]
struct PendingBatch {
    upserts: HashMap<String, TaskSearchInput>,
    deletes: HashSet<String>,
}

struct IndexState {
    index: Index,
    reader: IndexReader,
}

pub struct TantivySearchIndex {
    index_dir: PathBuf,
    schema: Schema,
    fields: SearchFields,
    runtime: tokio::runtime::Handle,
    writable: AtomicBool,
    indexing: AtomicBool,
    flush_scheduled: AtomicBool,
    idle_drop_scheduled: AtomicBool,
    state: Mutex<Option<IndexState>>,
    writer: Mutex<Option<ActiveWriter>>,
    pending: Mutex<PendingBatch>,
    manifest: Mutex<HashMap<String, TaskFileStamp>>,
    last_external_check: Mutex<Option<Instant>>,
}

impl TantivySearchIndex {
    pub fn new(store_dir: &Path, runtime: tokio::runtime::Handle, writable: bool) -> Arc<Self> {
        let (schema, fields) = build_schema();
        let index_dir = store_dir.join(INDEX_DIR_NAME);
        let manifest = load_manifest(&index_dir);
        Arc::new(Self {
            index_dir,
            schema,
            fields,
            runtime,
            writable: AtomicBool::new(writable),
            indexing: AtomicBool::new(false),
            flush_scheduled: AtomicBool::new(false),
            idle_drop_scheduled: AtomicBool::new(false),
            state: Mutex::new(None),
            writer: Mutex::new(None),
            pending: Mutex::new(PendingBatch::default()),
            manifest: Mutex::new(manifest),
            last_external_check: Mutex::new(None),
        })
    }

    pub fn set_writable(&self, writable: bool) {
        self.writable.store(writable, Ordering::Release);
        if !writable {
            *self.writer.lock() = None;
        }
    }

    pub fn is_writable(&self) -> bool {
        self.writable.load(Ordering::Acquire)
    }

    pub fn is_indexing(&self) -> bool {
        self.indexing.load(Ordering::Acquire)
    }

    /// Ensures the on-disk Tantivy index is open. Only creates or rebuilds the directory when
    /// `create_if_missing` is true and this instance is writable; read calls pass `false` so
    /// searching an empty/unindexed store never mutates disk or acquires locks.
    fn ensure_open(&self, create_if_missing: bool) -> Option<(Index, IndexReader)> {
        let mut guard = self.state.lock();
        if let Some(st) = guard.as_ref() {
            return Some((st.index.clone(), st.reader.clone()));
        }

        let version_ok = std::fs::read_to_string(self.index_dir.join(SCHEMA_VERSION_FILE))
            .map(|v| v.trim() == SCHEMA_VERSION)
            .unwrap_or(false);

        if version_ok && let Ok(index) = Index::open_in_dir(&self.index_dir) {
            register_tokenizers(&index);
            if let Ok(reader) = index.reader_builder().reload_policy(ReloadPolicy::Manual).try_into() {
                *guard = Some(IndexState { index: index.clone(), reader: reader.clone() });
                return Some((index, reader));
            }
        }

        if !create_if_missing || !self.is_writable() {
            return None;
        }

        // Rebuild cleanly on missing dir, schema mismatch, or corruption.
        let _ = std::fs::remove_dir_all(&self.index_dir);
        if let Err(e) = std::fs::create_dir_all(&self.index_dir) {
            tracing::warn!("creating agent search index dir: {e}");
            return None;
        }
        let index = match Index::create_in_dir(&self.index_dir, self.schema.clone()) {
            Ok(i) => i,
            Err(e) => {
                tracing::warn!("creating agent search index: {e}");
                return None;
            }
        };
        register_tokenizers(&index);
        let _ = std::fs::write(self.index_dir.join(SCHEMA_VERSION_FILE), SCHEMA_VERSION);
        self.manifest.lock().clear();
        let reader = match index.reader_builder().reload_policy(ReloadPolicy::Manual).try_into() {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("opening agent search reader: {e}");
                return None;
            }
        };
        *guard = Some(IndexState { index: index.clone(), reader: reader.clone() });
        Some((index, reader))
    }

    fn acquire_writer<'a>(
        &self,
        index: &Index,
        guard: &'a mut Option<ActiveWriter>,
    ) -> Result<&'a mut IndexWriter, TantivyError> {
        if guard.is_none() {
            let mut last_err = None;
            for backoff_ms in [0u64, 50, 150, 300] {
                if backoff_ms > 0 {
                    std::thread::sleep(Duration::from_millis(backoff_ms));
                }
                match index.writer_with_num_threads(1, WRITER_ARENA_BYTES) {
                    Ok(w) => {
                        *guard = Some(ActiveWriter { writer: w, last_used: Instant::now() });
                        last_err = None;
                        break;
                    }
                    Err(e @ TantivyError::LockFailure(..)) => {
                        last_err = Some(e);
                    }
                    Err(e) => return Err(e),
                }
            }
            if let Some(err) = last_err {
                return Err(err);
            }
        }
        let active = guard.as_mut().expect("writer initialized above");
        active.last_used = Instant::now();
        Ok(&mut active.writer)
    }

    fn schedule_flush(self: &Arc<Self>) {
        if !self.is_writable() || self.flush_scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        let this = Arc::clone(self);
        self.runtime.spawn(async move {
            tokio::time::sleep(FLUSH_DEBOUNCE).await;
            this.flush_scheduled.store(false, Ordering::Release);
            let flush_ref = Arc::clone(&this);
            let _ = tokio::task::spawn_blocking(move || flush_ref.flush_now()).await;
            // Re-schedule if new items arrived while flushing.
            let has_more = {
                let p = this.pending.lock();
                !p.upserts.is_empty() || !p.deletes.is_empty()
            };
            if has_more {
                this.schedule_flush();
            }
        });
    }

    fn schedule_idle_writer_drop(self: &Arc<Self>) {
        if self.idle_drop_scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        let this = Arc::clone(self);
        self.runtime.spawn(async move {
            loop {
                tokio::time::sleep(WRITER_IDLE_DROP).await;
                let mut guard = this.writer.lock();
                let should_drop = guard.as_ref().is_some_and(|w| w.last_used.elapsed() >= WRITER_IDLE_DROP);
                if should_drop {
                    *guard = None;
                    this.idle_drop_scheduled.store(false, Ordering::Release);
                    break;
                }
                if guard.is_none() {
                    this.idle_drop_scheduled.store(false, Ordering::Release);
                    break;
                }
            }
        });
    }

    /// Synchronously flushes all queued upserts/deletes to Tantivy and reloads the reader.
    pub fn flush_now(self: &Arc<Self>) {
        if !self.is_writable() {
            return;
        }
        let batch = {
            let mut pending = self.pending.lock();
            if pending.upserts.is_empty() && pending.deletes.is_empty() {
                return;
            }
            std::mem::take(&mut *pending)
        };
        let Some((index, reader)) = self.ensure_open(true) else { return };

        let mut writer_guard = self.writer.lock();
        let writer = match self.acquire_writer(&index, &mut writer_guard) {
            Ok(w) => w,
            Err(TantivyError::LockFailure(..)) => {
                // Another process temporarily holds META_LOCK; keep updates pending for a later cycle.
                tracing::debug!("agent search writer lock busy; deferring batch");
                let mut pending = self.pending.lock();
                for id in batch.deletes {
                    if !pending.upserts.contains_key(&id) {
                        pending.deletes.insert(id);
                    }
                }
                for (id, doc) in batch.upserts {
                    pending.upserts.entry(id).or_insert(doc);
                }
                return;
            }
            Err(e) => {
                tracing::warn!("opening agent search writer: {e}");
                return;
            }
        };

        let mut manifest_updates: Vec<(String, Option<TaskFileStamp>)> = Vec::new();
        for id in &batch.deletes {
            writer.delete_term(Term::from_field_text(self.fields.task_id, id));
            manifest_updates.push((id.clone(), None));
        }
        for (id, input) in &batch.upserts {
            writer.delete_term(Term::from_field_text(self.fields.task_id, id));
            for doc in build_documents(input, self.fields) {
                let _ = writer.add_document(doc);
            }
            if let Some(stamp) = &input.stamp {
                manifest_updates.push((id.clone(), Some(stamp.clone())));
            }
        }

        if let Err(e) = writer.commit() {
            tracing::warn!("committing agent search index: {e}");
            return;
        }
        drop(writer_guard);

        let _ = reader.reload();

        if !manifest_updates.is_empty() {
            let mut manifest = self.manifest.lock();
            for (id, stamp) in manifest_updates {
                match stamp {
                    Some(s) => {
                        manifest.insert(id, s);
                    }
                    None => {
                        manifest.remove(&id);
                    }
                }
            }
            save_manifest(&self.index_dir, &manifest);
        }

        self.schedule_idle_writer_drop();
    }

    /// Releases the writer immediately (used during shutdown).
    pub fn shutdown(&self) {
        *self.writer.lock() = None;
    }

    /// Background startup reconciliation: compares `<task_id>.json` files against `manifest.json`,
    /// removes deleted tasks, and indexes only new or modified tasks via `loader`.
    pub fn reconcile_in_background<F>(self: &Arc<Self>, store_dir: PathBuf, loader: F)
    where
        F: Fn(&Path) -> Option<TaskSearchInput> + Send + Sync + 'static,
    {
        if !self.is_writable() {
            return;
        }
        if self.indexing.swap(true, Ordering::AcqRel) {
            return;
        }
        let this = Arc::clone(self);
        self.runtime.spawn(async move {
            let res = tokio::task::spawn_blocking(move || {
                struct IndexingGuard<'a>(&'a AtomicBool);
                impl Drop for IndexingGuard<'_> {
                    fn drop(&mut self) {
                        self.0.store(false, Ordering::Release);
                    }
                }
                let _guard = IndexingGuard(&this.indexing);
                this.reconcile_blocking(&store_dir, &loader);
            })
            .await;
            if let Err(e) = res {
                tracing::warn!("agent search reconciliation panicked: {e}");
            }
        });
    }

    /// Synchronously reconciles `store_dir` (also useful in tests).
    pub fn reconcile_blocking<F>(&self, store_dir: &Path, loader: &F)
    where
        F: Fn(&Path) -> Option<TaskSearchInput>,
    {
        if !self.is_writable() {
            return;
        }
        let mut on_disk: HashMap<String, (PathBuf, TaskFileStamp)> = HashMap::new();
        for entry in std::fs::read_dir(store_dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { continue };
            if let Some(stamp) = stamp_for_task_file(&path) {
                on_disk.insert(stem.to_owned(), (path, stamp));
            }
        }
        // Avoid creating an empty `search-index/` directory for projects with no agent tasks yet.
        if on_disk.is_empty() && !self.index_dir.exists() {
            *self.last_external_check.lock() = Some(Instant::now());
            return;
        }
        let Some((index, reader)) = self.ensure_open(true) else { return };

        let current_manifest = self.manifest.lock().clone();
        let removed: Vec<String> = current_manifest.keys().filter(|id| !on_disk.contains_key(*id)).cloned().collect();
        let changed: Vec<(String, PathBuf, TaskFileStamp)> = on_disk
            .into_iter()
            .filter(|(id, (_, stamp))| current_manifest.get(id) != Some(stamp))
            .map(|(id, (path, stamp))| (id, path, stamp))
            .collect();

        if removed.is_empty() && changed.is_empty() {
            return;
        }

        let mut writer_guard = self.writer.lock();
        let writer = match self.acquire_writer(&index, &mut writer_guard) {
            Ok(w) => w,
            Err(TantivyError::LockFailure(..)) => {
                tracing::debug!("agent search writer lock busy during reconciliation; skipping");
                return;
            }
            Err(e) => {
                tracing::warn!("agent search writer error during reconciliation: {e}");
                return;
            }
        };

        let mut next_manifest = current_manifest;
        for id in removed {
            writer.delete_term(Term::from_field_text(self.fields.task_id, &id));
            next_manifest.remove(&id);
        }

        // Commit in small incremental chunks so concurrent lock-free readers see partial results
        // progressively while large workspaces finish background indexing.
        let mut pending_in_chunk = 0usize;
        for (id, path, stamp) in changed {
            writer.delete_term(Term::from_field_text(self.fields.task_id, &id));
            if let Some(mut input) = loader(&path) {
                input.stamp = Some(stamp.clone());
                for doc in build_documents(&input, self.fields) {
                    let _ = writer.add_document(doc);
                }
                next_manifest.insert(id, stamp);
            } else {
                // Ephemeral or unreadable/non-task json: do not index, remove from manifest.
                next_manifest.remove(&id);
            }
            pending_in_chunk += 1;
            if pending_in_chunk >= RECONCILE_BATCH_SIZE {
                if let Err(e) = writer.commit() {
                    tracing::warn!("committing reconciled agent search chunk: {e}");
                    return;
                }
                let _ = reader.reload();
                *self.manifest.lock() = next_manifest.clone();
                save_manifest(&self.index_dir, &next_manifest);
                pending_in_chunk = 0;
            }
        }

        if let Err(e) = writer.commit() {
            tracing::warn!("committing reconciled agent search index: {e}");
            return;
        }
        // Drop the writer right after startup reconciliation so we don't hold 15 MiB idle RAM.
        *writer_guard = None;
        drop(writer_guard);

        let _ = reader.reload();
        *self.manifest.lock() = next_manifest.clone();
        *self.last_external_check.lock() = Some(Instant::now());
        save_manifest(&self.index_dir, &next_manifest);
    }

    /// Non-blocking throttled trigger so files written externally (e.g. by a headless
    /// `--scheduler` process) are picked up asynchronously without ever blocking a search read.
    pub fn trigger_reconcile_if_stale<F>(self: &Arc<Self>, store_dir: PathBuf, loader: F)
    where
        F: Fn(&Path) -> Option<TaskSearchInput> + Send + Sync + 'static,
    {
        if !self.is_writable() || self.is_indexing() {
            return;
        }
        {
            let mut last = self.last_external_check.lock();
            if last.is_some_and(|t| t.elapsed() < EXTERNAL_STAT_INTERVAL) {
                return;
            }
            *last = Some(Instant::now());
        }
        self.reconcile_in_background(store_dir, loader);
    }

    pub fn enqueue_upsert(self: &Arc<Self>, input: TaskSearchInput) {
        if !self.is_writable() {
            return;
        }
        {
            let mut pending = self.pending.lock();
            pending.deletes.remove(&input.task_id);
            pending.upserts.insert(input.task_id.clone(), input);
        }
        self.schedule_flush();
    }

    pub fn enqueue_remove(self: &Arc<Self>, task_id: &str) {
        if !self.is_writable() {
            return;
        }
        {
            let mut pending = self.pending.lock();
            pending.upserts.remove(task_id);
            pending.deletes.insert(task_id.to_owned());
        }
        self.schedule_flush();
    }

    /// Searches conversation history. Safe to call concurrently from blocking worker threads.
    pub fn search_history(
        &self,
        query_str: &str,
        include_tools: bool,
        limit: usize,
    ) -> IdeResult<AgentHistorySearchResult> {
        let parsed = parse_query(query_str, include_tools);
        let indexing = self.is_indexing();
        if parsed.is_empty() || limit == 0 {
            return Ok(AgentHistorySearchResult { results: Vec::new(), indexing, plain_query: parsed.plain_query });
        }

        let Some((_index, reader)) = self.ensure_open(false) else {
            return Ok(AgentHistorySearchResult { results: Vec::new(), indexing, plain_query: parsed.plain_query });
        };

        // Pick up commits written by another process if our reader is behind.
        let _ = reader.reload();
        let searcher = reader.searcher();
        let query = build_tantivy_query(&parsed, self.fields);
        let doc_limit = (limit.saturating_mul(12)).clamp(80, 1200);
        let top_docs = searcher
            .search(&query, &TopDocs::with_limit(doc_limit).order_by_score())
            .map_err(|e| IdeError::internal(format!("searching agent history: {e}")))?;

        let now_ms =
            std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);

        struct TaskAcc {
            best_score: f32,
            archived: bool,
            match_count: u32,
            seen_entries: HashSet<(Option<String>, u32)>,
            hits: Vec<(f32, AgentSearchHit)>,
        }

        let mut grouped: HashMap<String, TaskAcc> = HashMap::new();

        for (score, addr) in top_docs {
            let Ok(doc) = searcher.doc::<TantivyDocument>(addr) else { continue };
            let Some(task_id) = doc.get_first(self.fields.task_id).and_then(|v| v.as_str()) else { continue };
            let subagent_id = doc
                .get_first(self.fields.subagent_id)
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let entry_index = doc.get_first(self.fields.entry_index).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            let kind = doc
                .get_first(self.fields.kind)
                .and_then(|v| v.as_str())
                .map(AgentSearchHitKind::from_str)
                .unwrap_or(AgentSearchHitKind::Agent);
            let archived = doc.get_first(self.fields.archived).and_then(|v| v.as_u64()).unwrap_or(0) != 0;
            let ts_u64 = doc.get_first(self.fields.timestamp_ms).and_then(|v| v.as_u64()).unwrap_or(0);
            let timestamp_ms = (ts_u64 > 0).then_some(ts_u64 as f64);

            // Entry-kind priority (`User > Agent > Tool > Thought`) + mild recency & active bias.
            let kind_weight = match kind {
                AgentSearchHitKind::User => 1.6,
                AgentSearchHitKind::Question => 1.4,
                AgentSearchHitKind::Agent | AgentSearchHitKind::Plan => 1.0,
                AgentSearchHitKind::Subagent => 0.95,
                AgentSearchHitKind::Tool => 0.85,
                AgentSearchHitKind::Thought => 0.45,
            };
            let recency_bonus = if let Some(ts) = timestamp_ms {
                let age_days = ((now_ms - ts).max(0.0)) / 86_400_000.0;
                0.05 / (1.0 + (age_days as f32) / 30.0)
            } else {
                0.0
            };
            let adjusted = score * kind_weight * (if archived { 0.90 } else { 1.0 }) * (1.0 + recency_bonus);

            let primary_src = doc.get_first(self.fields.snippet_source).and_then(|v| v.as_str()).unwrap_or("");
            let noise_src = doc.get_first(self.fields.noise_snippet_source).and_then(|v| v.as_str()).unwrap_or("");

            let (snippet, highlights) = {
                let (p_snip, p_hi, p_matched) = build_snippet(primary_src, &parsed);
                if p_matched || (!parsed.include_tools && !p_snip.is_empty()) || noise_src.is_empty() {
                    (p_snip, p_hi)
                } else {
                    let (n_snip, n_hi, n_matched) = build_snippet(noise_src, &parsed);
                    if n_matched || p_snip.is_empty() { (n_snip, n_hi) } else { (p_snip, p_hi) }
                }
            };

            let acc = grouped.entry(task_id.to_owned()).or_insert_with(|| TaskAcc {
                best_score: adjusted,
                archived,
                match_count: 0,
                seen_entries: HashSet::new(),
                hits: Vec::new(),
            });
            if adjusted > acc.best_score {
                acc.best_score = adjusted;
            }
            let key = (subagent_id.clone(), entry_index);
            if acc.seen_entries.insert(key) {
                acc.match_count = acc.match_count.saturating_add(1);
                if acc.hits.len() < MAX_HITS_PER_TASK {
                    acc.hits.push((
                        adjusted,
                        AgentSearchHit { subagent_id, entry_index, kind, snippet, highlights, timestamp_ms },
                    ));
                }
            }
        }

        let mut ranked: Vec<(f32, AgentSearchTaskResult)> = grouped
            .into_iter()
            .map(|(task_id, mut acc)| {
                acc.hits.sort_by(|a, b| b.0.total_cmp(&a.0));
                (
                    acc.best_score,
                    AgentSearchTaskResult {
                        task_id,
                        archived: acc.archived,
                        match_count: acc.match_count,
                        top_hits: acc.hits.into_iter().map(|(_, h)| h).collect(),
                    },
                )
            })
            .collect();

        ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.task_id.cmp(&b.1.task_id)));
        ranked.truncate(limit);

        Ok(AgentHistorySearchResult {
            results: ranked.into_iter().map(|(_, r)| r).collect(),
            indexing,
            plain_query: parsed.plain_query,
        })
    }
}

impl AgentSearchIndex for Arc<TantivySearchIndex> {
    fn upsert_task(&self, input: TaskSearchInput) {
        self.enqueue_upsert(input);
    }

    fn remove_task(&self, task_id: &str) {
        self.enqueue_remove(task_id);
    }

    fn search(&self, query: &str, include_tools: bool, limit: usize) -> IdeResult<AgentHistorySearchResult> {
        self.search_history(query, include_tools, limit)
    }
}

fn load_manifest(index_dir: &Path) -> HashMap<String, TaskFileStamp> {
    let Ok(bytes) = std::fs::read(index_dir.join(MANIFEST_FILE)) else {
        return HashMap::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_manifest(index_dir: &Path, manifest: &HashMap<String, TaskFileStamp>) {
    let Ok(bytes) = serde_json::to_vec(manifest) else { return };
    let tmp = index_dir.join("manifest.json.tmp");
    let dest = index_dir.join(MANIFEST_FILE);
    if std::fs::write(&tmp, bytes).is_ok() {
        let _ = std::fs::rename(tmp, dest);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AgentToolDiff, AgentToolStatus};
    use ide_core::IpcPath;

    fn user_entry(text: &str, ts: f64) -> AgentEntry {
        AgentEntry::User {
            text: text.to_owned(),
            attachments: Vec::new(),
            images: Vec::new(),
            sent_ms: Some(ts),
            done_ms: None,
            steered: false,
            recovery: None,
            retry_attempt: None,
            turn_tokens: None,
            turn_diffs: Vec::new(),
            turn_summary: None,
        }
    }

    fn agent_entry(text: &str, ts: f64) -> AgentEntry {
        AgentEntry::Agent { text: text.to_owned(), sent_ms: Some(ts) }
    }

    fn tool_entry(title: &str, command: Option<&str>, path: Option<&str>, output: Option<&str>, ts: f64) -> AgentEntry {
        AgentEntry::Tool {
            id: "tool-1".into(),
            title: title.into(),
            kind: "execute".into(),
            status: AgentToolStatus::Completed,
            locations: path.map(|p| vec![IpcPath::from(p)]).unwrap_or_default(),
            images: Vec::new(),
            output: output.map(str::to_owned),
            diffs: path
                .map(|p| {
                    vec![AgentToolDiff {
                        path: IpcPath::from(p),
                        added: 1,
                        removed: 0,
                        preview: None,
                        after_tool_id: None,
                    }]
                })
                .unwrap_or_default(),
            started_ms: Some(ts),
            ended_ms: Some(ts + 10.0),
            command: command.map(str::to_owned),
            raw_command: None,
            description: None,
            attribution: None,
            compaction: None,
        }
    }

    fn thought_entry(text: &str, ts: f64) -> AgentEntry {
        AgentEntry::Thought { text: text.to_owned(), started_ms: Some(ts) }
    }

    fn make_task(
        id: &str,
        branch: Option<&str>,
        archived: bool,
        entries: Vec<AgentEntry>,
        subagents: Vec<(String, Vec<AgentEntry>)>,
    ) -> TaskSearchInput {
        TaskSearchInput {
            task_id: id.into(),
            title: format!("Task {id}"),
            project_name: "checkout-api".into(),
            branch: branch.map(str::to_owned),
            archived,
            updated_ms: Some(1_700_000_000_000.0),
            entries,
            subagents,
            stamp: None,
        }
    }

    #[tokio::test]
    async fn exact_prefix_and_typo_fuzzy_search_with_utf16_highlights() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), true);

        idx.enqueue_upsert(make_task(
            "t1",
            Some("feat/auth"),
            false,
            vec![
                user_entry("Investigate Kubernetes deployment retry_backoff_ms issue", 1_700_000_001_000.0),
                agent_entry(
                    "We updated HttpClientConfig and retry_backoff_ms to handle transient errors.",
                    1_700_000_002_000.0,
                ),
            ],
            Vec::new(),
        ));
        idx.enqueue_upsert(make_task(
            "t2",
            Some("main"),
            false,
            vec![user_entry("Hello world unrelated note", 1_700_000_003_000.0)],
            Vec::new(),
        ));
        idx.flush_now();

        // Typo match (transposition: deployemnt -> deployment, deletion: kubernets -> Kubernetes).
        let res = idx.search_history("kubernets deployemnt", false, 10).unwrap();
        assert_eq!(res.results.len(), 1);
        assert_eq!(res.results[0].task_id, "t1");
        assert_eq!(res.results[0].top_hits[0].entry_index, 0);
        assert_eq!(res.results[0].top_hits[0].kind, AgentSearchHitKind::User);
        assert!(!res.results[0].top_hits[0].highlights.is_empty());

        // Code-aware camelCase and snake_case splitting + fuzzy.
        let camel = idx.search_history("ClientConfig", false, 10).unwrap();
        assert_eq!(camel.results.len(), 1);
        assert_eq!(camel.results[0].top_hits[0].entry_index, 1);

        let snake = idx.search_history("backof", false, 10).unwrap();
        assert_eq!(snake.results.len(), 1);
        assert_eq!(snake.results[0].task_id, "t1");

        // Live prefix search on trailing word.
        let prefix = idx.search_history("transien", false, 10).unwrap();
        assert_eq!(prefix.results.len(), 1);
        assert_eq!(prefix.results[0].top_hits[0].entry_index, 1);
    }

    #[tokio::test]
    async fn tool_output_and_thoughts_are_opt_in_while_tool_metadata_is_always_searchable() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), true);

        idx.enqueue_upsert(make_task(
            "t1",
            Some("fix/oauth"),
            false,
            vec![
                thought_entry("internal scratchpad unicorn_thought_marker", 1_700_000_001_000.0),
                tool_entry(
                    "Edit file",
                    Some("cargo test oauth"),
                    Some("src/auth/token_refresh.rs"),
                    Some("verbose stdout stderr log zebra_output_marker"),
                    1_700_000_002_000.0,
                ),
            ],
            Vec::new(),
        ));
        idx.flush_now();

        // Tool metadata & file paths ARE searchable by default.
        let by_file = idx.search_history("token_refresh", false, 10).unwrap();
        assert_eq!(by_file.results.len(), 1);
        assert_eq!(by_file.results[0].top_hits[0].kind, AgentSearchHitKind::Tool);

        let by_file_op = idx.search_history("file:auth", false, 10).unwrap();
        assert_eq!(by_file_op.results.len(), 1);

        // Thought & verbose tool output are excluded by default.
        assert!(idx.search_history("unicorn_thought_marker", false, 10).unwrap().results.is_empty());
        assert!(idx.search_history("zebra_output_marker", false, 10).unwrap().results.is_empty());

        // Opting in via toggle OR `in:tools` operator finds both.
        assert_eq!(idx.search_history("unicorn_thought_marker", true, 10).unwrap().results.len(), 1);
        assert_eq!(idx.search_history("zebra_output_marker", true, 10).unwrap().results.len(), 1);
        assert_eq!(idx.search_history("in:tools zebra_output_marker", false, 10).unwrap().results.len(), 1);
    }

    #[tokio::test]
    async fn supports_operators_subagents_cjk_and_utf16_emoji_offsets() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), true);

        idx.enqueue_upsert(make_task(
            "t-active",
            Some("feat/search"),
            false,
            vec![
                user_entry("🚀 搜索聊天记录中的错误码 ECONNRESET", 1_700_000_001_000.0),
                agent_entry("Found the root cause in pool reset.", 1_700_000_002_000.0),
            ],
            vec![("sub-1".into(), vec![agent_entry("Subagent checked timeout settings", 1_700_000_003_000.0)])],
        ));
        idx.enqueue_upsert(make_task(
            "t-archived",
            Some("old/branch"),
            true,
            vec![user_entry("Old archived pool reset note", 1_700_000_000_000.0)],
            Vec::new(),
        ));
        idx.flush_now();

        // CJK bigram query + emoji UTF-16 offset verification.
        let cjk = idx.search_history("聊天记录", false, 10).unwrap();
        assert_eq!(cjk.results.len(), 1);
        let hit = &cjk.results[0].top_hits[0];
        let utf16: Vec<u16> = hit.snippet.encode_utf16().collect();
        assert!(!hit.highlights.is_empty());
        let hi = hit.highlights[0];
        let highlighted = String::from_utf16(&utf16[hi.start as usize..hi.end as usize]).unwrap();
        assert_eq!(highlighted, "聊天记录");

        // Subagent hit carries subagent_id.
        let sub = idx.search_history("from:subagent timeout", false, 10).unwrap();
        assert_eq!(sub.results.len(), 1);
        assert_eq!(sub.results[0].top_hits[0].subagent_id.as_deref(), Some("sub-1"));

        // `is:archived` and `branch:` filters.
        let archived = idx.search_history("is:archived pool", false, 10).unwrap();
        assert_eq!(archived.results.len(), 1);
        assert_eq!(archived.results[0].task_id, "t-archived");
        assert!(archived.results[0].archived);

        let branch = idx.search_history("branch:search pool", false, 10).unwrap();
        assert_eq!(branch.results.len(), 1);
        assert_eq!(branch.results[0].task_id, "t-active");

        // Quoted exact phrase + plain_query stripping operators.
        let phrase = idx.search_history("from:agent \"root cause\"", false, 10).unwrap();
        assert_eq!(phrase.results.len(), 1);
        assert_eq!(phrase.plain_query, "root cause");

        // Incremental removal.
        idx.enqueue_remove("t-archived");
        idx.flush_now();
        assert!(idx.search_history("is:archived pool", false, 10).unwrap().results.is_empty());
    }

    #[tokio::test]
    async fn non_writable_index_never_creates_or_locks_index_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), false);
        idx.enqueue_upsert(make_task("t1", None, false, vec![user_entry("hello", 1.0)], Vec::new()));
        idx.flush_now();
        assert!(!tmp.path().join(INDEX_DIR_NAME).exists());
        assert!(idx.search_history("hello", false, 10).unwrap().results.is_empty());
    }

    #[tokio::test]
    async fn reads_never_block_while_writer_is_active_or_indexing() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), true);
        idx.enqueue_upsert(make_task("t1", None, false, vec![user_entry("committed alpha entry", 1.0)], Vec::new()));
        idx.flush_now();

        // Hold the writer mutex and mark indexing active to simulate a long background reindex.
        let _writer_guard = idx.writer.lock();
        idx.indexing.store(true, Ordering::Release);

        let started = Instant::now();
        let res = idx.search_history("alpha", false, 10).unwrap();
        assert!(started.elapsed() < Duration::from_millis(500), "search read must not block on writer lock");
        assert!(res.indexing);
        assert_eq!(res.results.len(), 1);
        assert_eq!(res.results[0].task_id, "t1");
    }

    #[tokio::test]
    async fn reconciles_disk_files_skips_ephemeral_and_rebuilds_on_schema_mismatch() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path();

        // Persist one normal task file and one ephemeral/ignored file on disk.
        let p1 = store.join("t1.json");
        let p2 = store.join("t2.json");
        std::fs::write(&p1, b"task1-v1").unwrap();
        std::fs::write(&p2, b"ephemeral").unwrap();

        let loader = |path: &Path| -> Option<TaskSearchInput> {
            let content = std::fs::read_to_string(path).ok()?;
            if content == "ephemeral" {
                return None;
            }
            let stem = path.file_stem()?.to_str()?;
            Some(make_task(stem, Some("main"), false, vec![user_entry(&content, 1_700_000_000_000.0)], Vec::new()))
        };

        let idx = TantivySearchIndex::new(store, tokio::runtime::Handle::current(), true);
        idx.reconcile_blocking(store, &loader);

        assert_eq!(idx.search_history("task1", false, 10).unwrap().results.len(), 1);
        assert!(idx.search_history("ephemeral", false, 10).unwrap().results.is_empty());

        // Delete t1.json on disk and reconcile: removed from index.
        std::fs::remove_file(&p1).unwrap();
        idx.reconcile_blocking(store, &loader);
        assert!(idx.search_history("task1", false, 10).unwrap().results.is_empty());

        // Simulate schema version mismatch / corruption -> clean automatic rebuild on next open.
        std::fs::write(&p1, b"rebuilt_after_upgrade").unwrap();
        std::fs::write(store.join(INDEX_DIR_NAME).join(SCHEMA_VERSION_FILE), "v0-old").unwrap();
        let idx2 = TantivySearchIndex::new(store, tokio::runtime::Handle::current(), true);
        idx2.reconcile_blocking(store, &loader);
        assert_eq!(idx2.search_history("rebuilt_after_upgrade", false, 10).unwrap().results.len(), 1);
    }

    #[tokio::test]
    async fn empty_store_never_creates_index_dir_on_reconcile_or_search() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), true);
        idx.reconcile_blocking(tmp.path(), &|_| None);
        assert!(!tmp.path().join(INDEX_DIR_NAME).exists());
        assert!(idx.search_history("anything", false, 10).unwrap().results.is_empty());
        assert!(!tmp.path().join(INDEX_DIR_NAME).exists());
    }

    #[tokio::test]
    async fn centers_long_snippets_with_utf16_highlights_and_strips_base64_blobs() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), true);

        let prefix = "alpha ".repeat(40); // > 200 chars before the match
        let suffix = " omega".repeat(40);
        let blob = format!("data:image/png;base64,{}", "A".repeat(300));
        let multibyte_tail = "🚀".repeat(5000); // forces UTF-8 boundary truncation cleanly
        let long_msg = format!("{prefix}🚀 target_token_xyz {blob} {suffix} {multibyte_tail}");

        idx.enqueue_upsert(make_task(
            "t-long",
            None,
            false,
            vec![user_entry(&long_msg, 1_700_000_000_000.0)],
            Vec::new(),
        ));
        idx.flush_now();

        // Base64 payload must not be indexed.
        assert!(idx.search_history(&"A".repeat(40), false, 10).unwrap().results.is_empty());

        // Centered snippet carries leading and trailing ellipses with exact UTF-16 highlight span.
        let res = idx.search_history("target_token_xyz", false, 10).unwrap();
        assert_eq!(res.results.len(), 1);
        let hit = &res.results[0].top_hits[0];
        assert!(hit.snippet.starts_with('…'), "expected leading ellipsis: {}", hit.snippet);
        assert!(hit.snippet.ends_with('…'), "expected trailing ellipsis: {}", hit.snippet);
        let utf16: Vec<u16> = hit.snippet.encode_utf16().collect();
        assert!(!hit.highlights.is_empty());
        let hi = hit.highlights[0];
        let highlighted = String::from_utf16(&utf16[hi.start as usize..hi.end as usize]).unwrap();
        assert_eq!(highlighted, "target_token_xyz");
    }

    #[tokio::test]
    async fn ranks_exact_above_typo_and_user_above_agent_and_caps_top_hits_per_task() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), true);

        let ts = 1_700_000_000_000.0;
        idx.enqueue_upsert(make_task(
            "t-typo",
            None,
            false,
            vec![user_entry("check deployemnt status", ts)],
            Vec::new(),
        ));
        idx.enqueue_upsert(make_task(
            "t-agent",
            None,
            false,
            vec![agent_entry("check deployment status", ts)],
            Vec::new(),
        ));
        idx.enqueue_upsert(make_task(
            "t-user",
            None,
            false,
            vec![user_entry("check deployment status", ts)],
            Vec::new(),
        ));
        idx.enqueue_upsert(make_task(
            "t-many",
            None,
            false,
            (0..5).map(|i| agent_entry(&format!("batch_marker_item entry {i}"), ts + i as f64)).collect(),
            Vec::new(),
        ));
        idx.flush_now();

        let ranked = idx.search_history("deployment", false, 10).unwrap();
        let ids: Vec<&str> = ranked.results.iter().map(|r| r.task_id.as_str()).collect();
        assert_eq!(ids, vec!["t-user", "t-agent", "t-typo"]);

        let many = idx.search_history("batch_marker_item", false, 10).unwrap();
        assert_eq!(many.results.len(), 1);
        assert_eq!(many.results[0].match_count, 5);
        assert_eq!(many.results[0].top_hits.len(), MAX_HITS_PER_TASK);
    }

    #[tokio::test]
    async fn defers_pending_updates_when_writer_lock_is_busy_and_flushes_after_release() {
        let tmp = tempfile::tempdir().unwrap();
        let idx = TantivySearchIndex::new(tmp.path(), tokio::runtime::Handle::current(), true);

        // Seed the index on disk, then drop its internal writer so META_LOCK is free.
        idx.enqueue_upsert(make_task("t-init", None, false, vec![user_entry("initial seed", 1.0)], Vec::new()));
        idx.flush_now();
        idx.shutdown();

        // Simulate a separate process holding Tantivy's META_LOCK.
        let external_index = Index::open_in_dir(tmp.path().join(INDEX_DIR_NAME)).unwrap();
        let external_writer = external_index.writer_with_num_threads::<TantivyDocument>(1, WRITER_ARENA_BYTES).unwrap();

        idx.enqueue_upsert(make_task(
            "t-deferred",
            None,
            false,
            vec![user_entry("deferred_lock_test", 2.0)],
            Vec::new(),
        ));
        idx.flush_now();
        // Deferred rather than dropped or panicking; not yet committed while lock is held.
        assert!(idx.search_history("deferred_lock_test", false, 10).unwrap().results.is_empty());

        drop(external_writer);
        idx.flush_now();
        let res = idx.search_history("deferred_lock_test", false, 10).unwrap();
        assert_eq!(res.results.len(), 1);
        assert_eq!(res.results[0].task_id, "t-deferred");
    }

    #[tokio::test]
    async fn reconciles_multi_chunk_batches_and_extracts_plan_question_permission_notice_and_error() {
        use crate::model::{AgentPlanItem, AgentQuestion, AgentQuestionOption};

        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path();

        // 30 files (> RECONCILE_BATCH_SIZE = 25) to exercise multi-chunk incremental commits.
        for i in 0..30 {
            std::fs::write(store.join(format!("chunk-{i:02}.json")), format!("chunk_payload_{i:02}")).unwrap();
        }
        let loader = |path: &Path| -> Option<TaskSearchInput> {
            let content = std::fs::read_to_string(path).ok()?;
            let stem = path.file_stem()?.to_str()?.to_owned();
            Some(make_task(&stem, Some("main"), false, vec![user_entry(&content, 1_700_000_000_000.0)], Vec::new()))
        };

        let idx = TantivySearchIndex::new(store, tokio::runtime::Handle::current(), true);
        idx.reconcile_blocking(store, &loader);
        assert_eq!(idx.search_history("chunk_payload_00", false, 10).unwrap().results.len(), 1);
        assert_eq!(idx.search_history("chunk_payload_29", false, 10).unwrap().results.len(), 1);

        // Verify extraction of Plan, Question, Permission, Notice, and Error entries.
        idx.enqueue_upsert(make_task(
            "t-kinds",
            None,
            false,
            vec![
                AgentEntry::Plan {
                    explanation: Some("Migration roadmap".into()),
                    items: vec![AgentPlanItem { content: "plan_unique_step".into(), status: "pending".into() }],
                },
                AgentEntry::Question {
                    id: "q1".into(),
                    title: "Pick storage".into(),
                    questions: vec![AgentQuestion {
                        answer_key: None,
                        header: "Backend".into(),
                        question: "question_unique_prompt".into(),
                        multi_select: false,
                        options: vec![AgentQuestionOption {
                            label: "SQLite".into(),
                            description: String::new(),
                            preview: None,
                        }],
                    }],
                    chosen: Some("SQLite".into()),
                },
                AgentEntry::Permission {
                    id: 1,
                    title: "Approve command".into(),
                    command: Some("perm_unique_cmd".into()),
                    reason: None,
                    options: Vec::new(),
                    questions: Vec::new(),
                    form: None,
                    url_elicitation: None,
                    chosen: Some("Allow".into()),
                },
                AgentEntry::Notice {
                    title: "Cache notice".into(),
                    description: "notice_unique_body".into(),
                    severity: "info".into(),
                    meta: None,
                },
                AgentEntry::Error { message: "error_unique_code".into(), warning: false },
            ],
            Vec::new(),
        ));
        idx.flush_now();

        let plan = idx.search_history("from:plan plan_unique_step", false, 10).unwrap();
        assert_eq!(plan.results[0].top_hits[0].kind, AgentSearchHitKind::Plan);
        let q = idx.search_history("from:question question_unique_prompt", false, 10).unwrap();
        assert_eq!(q.results[0].top_hits[0].kind, AgentSearchHitKind::Question);
        assert_eq!(idx.search_history("perm_unique_cmd", false, 10).unwrap().results.len(), 1);
        assert_eq!(idx.search_history("notice_unique_body", false, 10).unwrap().results.len(), 1);
        assert_eq!(idx.search_history("error_unique_code", false, 10).unwrap().results.len(), 1);
    }
}
