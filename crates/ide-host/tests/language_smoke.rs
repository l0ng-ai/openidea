//! Language smoke tests: the everyday code intelligence of each language — completion, go to
//! definition, Find Usages, hover, diagnostics with a quick fix, an intention, rename,
//! formatting, parameter info, the Structure view, auto-import, Optimize Imports and moving a
//! file — on its `fixtures/` project, through the `ops` the app's commands call and the
//! language server installed by CI (jdtls for Java).
//!
//! `#[ignore]`d because they need the servers installed. CI's `Language smoke` job installs
//! pinned versions and runs one language per job:
//! `cargo test -p ide-host --test language_smoke -- --ignored --exact <language>`.

mod common;

use ide_core::{ChangeSet, DocId, IdeEvent, Pos, Range, RequestId, TextChange};
use ide_host::{Host, HostConfig, ops};
use ide_lsp::types::{FormatOptions, GotoKind, ReferenceAccess, References};
use std::collections::BTreeSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

/// `word` on the first line of `file` that contains `line`.
#[derive(Clone, Copy, Debug)]
struct At {
    file: &'static str,
    line: &'static str,
    word: &'static str,
}

const fn at(file: &'static str, line: &'static str, word: &'static str) -> At {
    At { file, line, word }
}

/// A line typed after the first line of `file` containing `after`.
#[derive(Clone, Copy, Debug)]
struct Typed {
    file: &'static str,
    after: &'static str,
    text: &'static str,
}

const fn typed(file: &'static str, after: &'static str, text: &'static str) -> Typed {
    Typed { file, after, text }
}

/// One language's checklist. Every check names what it looks for, so a failure says which
/// operation broke.
struct Checks {
    fixture: &'static str,
    /// Files written into the project copy before it opens.
    files: &'static [(&'static str, &'static str)],
    /// How long the first answer may take (project import and indexing).
    warm_up: Duration,
    /// Go to definition from the first spot lands on the second.
    definition: (At, At),
    /// Find Usages of the symbol lists usages in these files.
    references: (At, &'static [&'static str]),
    /// Hover shows this text.
    hover: (At, &'static str),
    /// Completion at the end of the typed line offers this item.
    completion: (Typed, &'static str),
    /// The typed line is reported with a diagnostic, and its quick fix applies.
    quick_fix: QuickFix,
    /// With the word selected, this intention is offered with an edit or command.
    intention: Option<(At, &'static str)>,
    /// Formatting turns the typed line into the expected one.
    format: (Typed, &'static str),
    indent: Indent,
    /// Renaming the symbol to the new name edits these files.
    rename: Option<(At, &'static str, &'static [&'static str])>,
    /// Parameter info in a call being typed: a signature naming this parameter.
    signature: (Typed, &'static str),
    /// The Structure view of a file: these symbols, at any depth.
    outline: (&'static str, &'static [&'static str]),
    /// Completing a name the file doesn't import yet also imports it.
    auto_import: AutoImport,
    /// Optimize Imports, with an import typed after a line.
    organize_imports: Option<(Typed, Imports)>,
    /// Moving a file updates its references: (file, new path, a file that then contains this).
    file_move: Option<(&'static str, &'static str, &'static str, &'static str)>,
}

#[derive(Clone, Copy, Debug)]
struct AutoImport {
    /// The line typed, ending in the start of the name.
    typed: Typed,
    /// The completion item.
    label: &'static str,
    /// What the item's import adds to the file.
    result: &'static str,
}

/// What Optimize Imports does with the typed import.
#[derive(Clone, Copy, Debug)]
enum Imports {
    /// Removes it (unused).
    Removed,
    /// Sorts it before this line.
    Before(&'static str),
}

#[derive(Clone, Copy, Debug)]
struct QuickFix {
    typed: Typed,
    diagnostic: &'static str,
    /// The quick fix with this title makes the file contain this text.
    fix: Option<(&'static str, &'static str)>,
}

/// The editor's indentation, sent with a format request.
#[derive(Clone, Copy, Debug)]
enum Indent {
    Spaces(u32),
    Tabs,
}

type Events = Arc<Mutex<Vec<IdeEvent>>>;

struct Smoke {
    language: &'static str,
    host: Arc<Host>,
    root: PathBuf,
    events: Events,
    warm_up: Duration,
    /// The test's name: its log file under `OPENIDEA_SMOKE_LOG_DIR`.
    test: String,
    _tmp: tempfile::TempDir,
}

fn fixture_dir(name: &str) -> PathBuf {
    let manifest_dir =
        std::env::var_os("CARGO_MANIFEST_DIR").map_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")), PathBuf::from);
    manifest_dir.join("../../fixtures").join(name)
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if matches!(name.to_str(), Some("node_modules" | "target" | "build" | ".gradle" | ".venv" | "vendor")) {
            continue;
        }
        let target = to.join(&name);
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

/// Copies the log files below `from` (up to 8 MiB each) into `to`, named by their path below `base`.
fn collect_logs(base: &Path, from: &Path, to: &Path, depth: usize) {
    let Ok(entries) = std::fs::read_dir(from) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            if depth < 12 {
                collect_logs(base, &path, to, depth + 1);
            }
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_log = name.ends_with(".log") || name.ends_with(".out");
        if !is_log || entry.metadata().is_ok_and(|m| m.len() > 8 << 20) {
            continue;
        }
        let flat = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace(['/', '\\'], "__");
        let _ = std::fs::create_dir_all(to);
        let _ = std::fs::copy(&path, to.join(flat));
    }
}

/// The 0-based line index and text of the first line containing `needle`.
fn find_line<'a>(text: &'a str, needle: &str, what: &str) -> (u32, &'a str) {
    text.lines()
        .enumerate()
        .find(|(_, l)| l.contains(needle))
        .map(|(i, l)| (i as u32, l))
        .unwrap_or_else(|| panic!("{what}: no line containing {needle:?}"))
}

/// The byte offset of `word` in `line`, not as part of a longer identifier (`parse` in `parser::parse`).
fn find_word(line: &str, word: &str) -> Option<usize> {
    let ident = |c: char| c.is_alphanumeric() || c == '_';
    line.match_indices(word).map(|(i, _)| i).find(|&i| {
        let before = line[..i].chars().next_back();
        let after = line[i + word.len()..].chars().next();
        !(word.starts_with(ident) && before.is_some_and(ident)) && !(word.ends_with(ident) && after.is_some_and(ident))
    })
}

impl Smoke {
    async fn start(language: &'static str, checks: &Checks) -> Self {
        Self::open(language, checks.fixture, checks.files, checks.warm_up).await
    }

    /// Names the test, for its log.
    fn named(mut self, test: &str) -> Self {
        self.test = test.to_owned();
        self
    }

    async fn open(
        language: &'static str,
        fixture: &'static str,
        files: &'static [(&'static str, &'static str)],
        warm_up: Duration,
    ) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join(fixture);
        copy_dir(&fixture_dir(fixture), &root);
        for (path, text) in files {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let events: Events = Arc::default();
        let app = tmp.path().join("app");
        let host = Arc::new(Host::new(HostConfig {
            sink_for: Box::new({
                let events = events.clone();
                move |_| {
                    let events = events.clone();
                    Arc::new(move |e: IdeEvent| events.lock().unwrap().push(e))
                }
            }),
            ..common::host_config(&app)
        }));
        if language == "web_ls" {
            // Select the second choice even on hosts that have every primary server.
            for name in [
                "vtsls",
                "vscode-html-language-server",
                "vscode-css-language-server",
                "vue-language-server",
                "svelte-language-server",
                "astro-ls",
                "angular-language-server",
            ] {
                host.global_settings
                    .set(
                        ide_workspace::settings::SettingsScope::Global,
                        &format!("languageServers.{name}.enabled"),
                        false.into(),
                    )
                    .unwrap();
            }
        }
        if language == "java" {
            // The Java checks assert jdtls diagnostics, actions and restart events.
            host.global_settings
                .set(
                    ide_workspace::settings::SettingsScope::Global,
                    "languageServers.java-analyzer.enabled",
                    false.into(),
                )
                .unwrap();
        }
        host.trust.decide(&root, true, false).unwrap();
        host.open_project(WINDOW, &root).unwrap();
        Smoke { language, host, root, events, warm_up, test: language.to_owned(), _tmp: tmp }
    }

    /// Writes what happened to `OPENIDEA_SMOKE_LOG_DIR/<test>.log` (CI uploads it when a leg fails).
    fn write_log(&self) {
        let Some(dir) = std::env::var_os("OPENIDEA_SMOKE_LOG_DIR") else { return };
        let dir = PathBuf::from(dir);
        let _ = std::fs::create_dir_all(&dir);
        let mut out = format!(
            "test: {}\nlanguage: {}\nproject: {}\npanicking: {}\n\nlanguage server events:\n",
            self.test,
            self.language,
            self.root.display(),
            std::thread::panicking()
        );
        // A panic in another task may have poisoned the lock: the events are still worth writing.
        // Keep the newest events and cap the artifact: a long import can produce very many.
        let events = self.events.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        for event in events.iter().rev().take(500).rev() {
            if let IdeEvent::LanguageServer { name, status, message, .. } = event {
                let detail = message.as_deref().map(|m| format!(" - {}", m.replace('\n', " | "))).unwrap_or_default();
                out.push_str(&format!("  {name}: {status:?}{detail}\n"));
            }
        }
        const MAX_LOG_BYTES: usize = 512 * 1024;
        if out.len() > MAX_LOG_BYTES {
            let mut start = out.len() - MAX_LOG_BYTES;
            while !out.is_char_boundary(start) {
                start += 1;
            }
            out =
                format!("test: {}\nlanguage: {}\n[older events omitted]\n{}", self.test, self.language, &out[start..]);
        }
        let _ = std::fs::write(dir.join(format!("{}.log", self.test)), out);
        if std::thread::panicking() {
            // What the servers wrote themselves (jdtls's `.metadata/.log`, logs of the IDE's own).
            let base = self._tmp.path().join("app");
            collect_logs(&base, &base, &dir.join(format!("{}-server-logs", self.test)), 0);
        }
    }

    fn fail(&self, check: &str, message: impl std::fmt::Display) -> ! {
        let servers = ops::lsp::lsp_servers(&self.host, WINDOW).unwrap_or_default();
        let servers: Vec<String> = servers.iter().map(|s| format!("{} ({:?})", s.name, s.status)).collect();
        panic!("{} — {check}: {message}\nservers: {servers:?}", self.language)
    }

    /// Retries `f` until it succeeds (servers answer emptily while importing and indexing); on
    /// timeout, fails with its last answer.
    async fn retry<T, D: std::fmt::Debug, F: Future<Output = Result<T, D>>>(
        &self,
        check: &str,
        timeout: Duration,
        mut f: impl FnMut() -> F,
    ) -> T {
        let deadline = Instant::now() + timeout;
        loop {
            let last = match f().await {
                Ok(v) => return v,
                Err(last) => last,
            };
            if Instant::now() > deadline {
                self.fail(check, format_args!("timed out after {timeout:?}; last answer: {last:?}"));
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    async fn doc(&self, file: &str) -> (DocId, String) {
        let info = ops::doc::doc_open(&self.host, WINDOW, self.root.join(file)).await.unwrap();
        let info = ops::doc::doc_snapshot(&self.host, WINDOW, info.id).await.unwrap();
        (info.id, info.text)
    }

    async fn locate(&self, at: At) -> (DocId, Pos) {
        let (doc, text) = self.doc(at.file).await;
        let (line, content) = find_line(&text, at.line, at.file);
        let col = find_word(content, at.word).unwrap_or_else(|| panic!("{at:?}: word not on the line"));
        (doc, Pos::new(line, utf16_len(&content[..col])))
    }

    async fn word_range(&self, at: At) -> (DocId, Range) {
        let (doc, start) = self.locate(at).await;
        (doc, Range::new(start, Pos::new(start.line, start.col + utf16_len(at.word))))
    }

    /// Types a new line; returns the position at its end and the text before it.
    async fn type_line(&self, t: Typed) -> (DocId, Pos, String) {
        let (doc, text) = self.doc(t.file).await;
        let (line, content) = find_line(&text, t.after, t.file);
        let line_start: usize = text.lines().take(line as usize).map(|l| l.len() + 1).sum();
        let end = utf16_len(&text[..line_start + content.len()]);
        self.replace(doc, end, end, &format!("\n{}", t.text)).await;
        let col = utf16_len(t.text);
        (doc, Pos::new(line + 1, col), text)
    }

    async fn replace(&self, doc: DocId, from: u32, to: u32, insert: &str) {
        let version = ops::doc::doc_snapshot(&self.host, WINDOW, doc).await.unwrap().version;
        let changes = ChangeSet { changes: vec![TextChange { from, to, insert: insert.into() }] };
        ops::doc::doc_edit(&self.host, WINDOW, doc, version, changes).await.unwrap();
    }

    async fn restore(&self, doc: DocId, text: &str) {
        let current = ops::doc::doc_snapshot(&self.host, WINDOW, doc).await.unwrap().text;
        self.replace(doc, 0, utf16_len(&current), text).await;
    }

    fn path(&self, file: &str) -> PathBuf {
        self.root.join(file)
    }

    fn files<P: AsRef<Path>>(&self, paths: impl IntoIterator<Item = P>) -> BTreeSet<String> {
        paths
            .into_iter()
            .filter_map(|p| {
                let p = p.as_ref().strip_prefix(&self.root).ok()?;
                Some(p.to_string_lossy().replace('\\', "/"))
            })
            .collect()
    }

    async fn definition(&self, from: At, to: At) {
        let (doc, pos) = self.locate(from).await;
        let (_, target) = self.locate(to).await;
        let want = self.path(to.file);
        self.retry("go to definition", self.warm_up, || async {
            let found = ops::lsp::lsp_goto(&self.host, WINDOW, doc, pos, GotoKind::Definition, Some(true)).await;
            match &found {
                Ok(locs) if locs.iter().any(|l| *l.path == *want && l.range.start.line == target.line) => Ok(()),
                _ => Err(found),
            }
        })
        .await;
    }

    async fn references(&self, of: At, files: &[&str]) {
        let (doc, pos) = self.locate(of).await;
        let want: BTreeSet<String> = files.iter().map(|f| f.to_string()).collect();
        self.retry("find usages", self.warm_up, || async {
            let found = ops::lsp::lsp_references(
                &self.host,
                WINDOW,
                RequestId(1),
                doc,
                pos,
                true,
                true,
                false,
                false,
                ops::Channel::new(|_| {}),
            )
            .await;
            match &found {
                Ok(r) if want.is_subset(&self.files(r.locations.iter().map(|l| l.path.clone()))) => Ok(()),
                _ => Err(found.map(|r| self.files(r.locations.into_iter().map(|l| l.path)))),
            }
        })
        .await;
    }

    async fn usage_access(&self, of: At, expected: &[(At, ReferenceAccess)]) {
        let (doc, pos) = self.locate(of).await;
        let mut want = Vec::new();
        for (usage, access) in expected {
            let (_, start) = self.locate(*usage).await;
            want.push((self.path(usage.file), start, access));
        }
        self.retry("usage access", self.warm_up, || async {
            let found = ops::lsp::lsp_references(
                &self.host,
                WINDOW,
                RequestId(1),
                doc,
                pos,
                true,
                true,
                false,
                false,
                ops::Channel::new(|_| {}),
            )
            .await;
            let matches = |refs: &References| {
                want.iter().all(|(path, start, access)| {
                    refs.classified.iter().any(|r| {
                        *r.location.path == **path
                            && r.location.range.start == *start
                            && r.access
                                .as_ref()
                                .is_some_and(|a| std::mem::discriminant(a) == std::mem::discriminant(access))
                    })
                })
            };
            match &found {
                Ok(refs) if matches(refs) => Ok(()),
                _ => Err(found),
            }
        })
        .await;
    }

    async fn hover(&self, over: At, shows: &str) {
        let (doc, pos) = self.locate(over).await;
        self.retry("hover", self.warm_up, || async {
            let found = ops::lsp::lsp_hover(&self.host, WINDOW, RequestId(2), doc, pos).await;
            match &found {
                Ok(Some(h)) if h.contents.value.contains(shows) => Ok(()),
                _ => Err(found.map(|h| h.map(|h| h.contents.value))),
            }
        })
        .await;
    }

    async fn completion(&self, line: Typed, offers: &str) {
        let (doc, pos, before) = self.type_line(line).await;
        let trigger = line.text.ends_with('.').then(|| ".".to_string());
        self.retry("completion", self.warm_up, || async {
            let found = ops::lsp::lsp_completion(
                &self.host,
                WINDOW,
                RequestId(3),
                doc,
                pos,
                trigger.clone(),
                ops::Channel::new(|_| {}),
            )
            .await;
            match &found {
                Ok(list)
                    if list.items.iter().any(|i| i.label == offers || i.filter_text.as_deref() == Some(offers)) =>
                {
                    Ok(())
                }
                _ => Err(found.map(|l| l.items.into_iter().take(30).map(|i| i.label).collect::<Vec<_>>())),
            }
        })
        .await;
        self.restore(doc, &before).await;
    }

    async fn diagnostic(&self, file: &str, message: &str) -> Range {
        self.diagnostic_since(file, message, 0).await
    }

    /// The range of the diagnostic `message` in `file`, from the events after the first `since`
    /// (a restart's new instance, not the one before it).
    async fn diagnostic_since(&self, file: &str, message: &str, since: usize) -> Range {
        let path = self.path(file);
        self.retry("diagnostics", self.warm_up, || async {
            let events = self.events.lock().unwrap();
            let latest = events[since.min(events.len())..].iter().rev().filter_map(|e| match e {
                IdeEvent::Diagnostics { path: p, items, source } if **p == *path => Some((source, items)),
                _ => None,
            });
            let mut seen = Vec::new();
            for (source, items) in latest {
                if let Some(d) = items.iter().find(|d| d.message.contains(message)) {
                    return Ok(d.range);
                }
                seen.push(format!("{source}: {:?}", items.iter().map(|d| &d.message).collect::<Vec<_>>()));
            }
            Err(seen.into_iter().take(4).collect::<Vec<_>>())
        })
        .await
    }

    /// Waits until no server reports `message` for `file` any more.
    async fn diagnostic_gone(&self, file: &str, message: &str) {
        let path = self.path(file);
        self.retry("diagnostics clear", self.warm_up, || async {
            let events = self.events.lock().unwrap();
            let mut sources = BTreeSet::new();
            for e in events.iter().rev() {
                // Each source's latest report is what the editor shows.
                if let IdeEvent::Diagnostics { path: p, items, source } = e
                    && **p == *path
                    && sources.insert(source.clone())
                    && items.iter().any(|d| d.message.contains(message))
                {
                    return Err(format!("{source} still reports {message:?}"));
                }
            }
            Ok(())
        })
        .await;
    }

    /// The code actions over `range` (all kinds, as the ⌥⏎ popup asks), the one titled `title`.
    async fn action(&self, check: &str, doc: DocId, range: Range, title: &str) -> ide_lsp::types::CodeAction {
        let action = self
            .retry(check, self.warm_up, || async {
                let found = ops::lsp::lsp_code_actions(&self.host, WINDOW, doc, range, vec![]).await;
                match found.as_ref().ok().and_then(|a| a.iter().find(|a| a.title.contains(title))) {
                    Some(action) => Ok(action.clone()),
                    None => Err(found.map(|a| a.into_iter().map(|a| a.title).collect::<Vec<_>>())),
                }
            })
            .await;
        if action.edit.is_some() || action.command.is_some() {
            return action;
        }
        ops::lsp::lsp_resolve_code_action(&self.host, WINDOW, doc, action)
            .await
            .unwrap_or_else(|e| self.fail(check, format_args!("resolving {title:?}: {e}")))
    }

    async fn quick_fix(&self, q: QuickFix) {
        let (doc, _, before) = self.type_line(q.typed).await;
        let range = self.diagnostic(q.typed.file, q.diagnostic).await;
        if let Some((title, result)) = q.fix {
            assert!(!before.contains(result), "{q:?}: the file already contains the result");
            let action = self.action("quick fix", doc, range, title).await;
            ops::lsp::lsp_execute_code_action(&self.host, WINDOW, RequestId(4), doc, action, vec![])
                .await
                .unwrap_or_else(|e| self.fail("quick fix", format_args!("applying {title:?}: {e}")));
            self.retry("quick fix", Duration::from_secs(10), || async {
                let text = self.doc(q.typed.file).await.1;
                if text.contains(result) { Ok(()) } else { Err(text) }
            })
            .await;
        }
        self.restore(doc, &before).await;
    }

    async fn intention(&self, on: At, title: &str) {
        let (doc, range) = self.word_range(on).await;
        let action = self.action("intention", doc, range, title).await;
        let edits = action.edit.as_ref().is_some_and(|e| !e.files.is_empty());
        if !edits && action.command.is_none() {
            self.fail("intention", format_args!("{title:?} has neither an edit nor a command: {action:?}"));
        }
    }

    async fn format(&self, line: Typed, indent: Indent, formatted: &str) {
        let (doc, _, before) = self.type_line(line).await;
        assert!(!before.lines().any(|l| l == formatted), "{line:?}: the file already has {formatted:?}");
        let (tab_size, insert_spaces) = match indent {
            Indent::Spaces(n) => (n, true),
            Indent::Tabs => (4, false),
        };
        let options = FormatOptions {
            tab_size,
            insert_spaces,
            on_save: false,
            tool: None,
            lsp_only: false,
            indent_chosen: false,
        };
        let text = self
            .retry("format", self.warm_up, || async {
                let edits = ops::lsp::lsp_format(&self.host, WINDOW, doc, None, options.clone()).await;
                let text = self.doc(line.file).await.1;
                let mut document = ide_text::Document::new(&text);
                match &edits {
                    Ok(edits) if !edits.is_empty() && document.apply_edits(edits).is_ok() => Ok(document.text()),
                    _ => Err(edits),
                }
            })
            .await;
        if !text.lines().any(|l| l == formatted) {
            self.fail("format", format_args!("no line {formatted:?} in:\n{text}"));
        }
        self.restore(doc, &before).await;
    }

    async fn rename(&self, symbol: At, to: &str, files: &[&str]) {
        let (doc, pos) = self.locate(symbol).await;
        let prepared = ops::lsp::lsp_prepare_rename(&self.host, WINDOW, doc, pos).await;
        if !matches!(prepared, Ok(Some(_))) {
            self.fail("rename", format_args!("prepare rename: {prepared:?}"));
        }
        let renamed = ops::lsp::lsp_rename(&self.host, WINDOW, RequestId(5), doc, pos, to.into())
            .await
            .unwrap_or_else(|e| self.fail("rename", e));
        let edited = self.files(renamed.edit.files.iter().filter_map(|f| match f {
            ide_core::FileEdit::Edit { path, .. } => Some(path.clone()),
            _ => None,
        }));
        let want: BTreeSet<String> = files.iter().map(|f| f.to_string()).collect();
        if !want.is_subset(&edited) {
            self.fail("rename", format_args!("edits {edited:?}, expected at least {want:?}: {:?}", renamed.edit));
        }
        let mut before = Vec::new();
        for file in files {
            before.push(self.doc(file).await.1.matches(to).count());
        }
        ops::lsp::apply_workspace_edit(&self.host, WINDOW, renamed.edit)
            .await
            .unwrap_or_else(|e| self.fail("rename", format_args!("applying the edit: {e}")));
        for (file, before) in files.iter().zip(before) {
            if self.doc(file).await.1.matches(to).count() <= before {
                self.fail("rename", format_args!("{file} has no new {to:?} after the rename"));
            }
        }
    }

    async fn signature(&self, call: Typed, parameter: &str) {
        let (doc, pos, before) = self.type_line(call).await;
        self.retry("parameter info", self.warm_up, || async {
            let found = ops::lsp::lsp_signature_help(&self.host, WINDOW, doc, pos).await;
            match &found {
                Ok(Some(h)) if h.signatures.iter().any(|s| s.label.contains(parameter)) => Ok(()),
                _ => Err(found.map(|h| h.map(|h| h.signatures.into_iter().map(|s| s.label).collect::<Vec<_>>()))),
            }
        })
        .await;
        self.restore(doc, &before).await;
    }

    async fn outline(&self, file: &str, symbols: &[&str]) {
        let (doc, _) = self.doc(file).await;
        fn names(items: &[ide_core::OutlineItem], out: &mut BTreeSet<String>) {
            for item in items {
                out.insert(item.name.clone());
                names(&item.children, out);
            }
        }
        self.retry("structure", self.warm_up, || async {
            let found = ops::doc::doc_outline(&self.host, WINDOW, doc).await;
            let mut shown = BTreeSet::new();
            if let Ok(items) = &found {
                names(items, &mut shown);
            }
            if symbols.iter().all(|s| shown.contains(*s)) { Ok(()) } else { Err(shown) }
        })
        .await;
    }

    async fn auto_import(&self, a: AutoImport) {
        let (doc, pos, before) = self.type_line(a.typed).await;
        assert!(!before.contains(a.result), "{a:?}: the file already contains the result");
        self.retry("auto-import completion", self.warm_up, || async {
            let list =
                ops::lsp::lsp_completion(&self.host, WINDOW, RequestId(6), doc, pos, None, ops::Channel::new(|_| {}))
                    .await;
            let items = match &list {
                Ok(l) => l.items.iter().filter(|i| i.label == a.label).cloned().collect::<Vec<_>>(),
                Err(e) => return Err(format!("{e}")),
            };
            let text = self.doc(a.typed.file).await.1;
            let mut imports = Vec::new();
            for item in items {
                // Servers compute the import when the item is resolved (on selection).
                let item = if item.additional_edits.is_empty() {
                    ops::lsp::lsp_resolve_completion(&self.host, WINDOW, doc, item.clone()).await.unwrap_or(item)
                } else {
                    item
                };
                let mut document = ide_text::Document::new(&text);
                if document.apply_edits(&item.additional_edits).is_ok() && document.text().contains(a.result) {
                    return Ok(());
                }
                // Or accepting it runs a server command that edits the file (kotlin-lsp).
                if let Some(command) = item.command.clone() {
                    let ran = ops::lsp::lsp_execute_command(&self.host, WINDOW, doc, command).await;
                    let text = self.doc(a.typed.file).await.1;
                    if ran.is_ok() && text.contains(a.result) {
                        return Ok(());
                    }
                }
                imports.push(format!("{:?} {:?}", item.additional_edits, item.command));
            }
            let labels: Vec<String> = list.map(|l| l.items.into_iter().take(20).map(|i| i.label).collect()).unwrap();
            Err(format!("{:?} items' imports: {imports:?}; items: {labels:?}", a.label))
        })
        .await;
        self.restore(doc, &before).await;
    }

    /// Completion at the end of the typed line, once it offers the auto-import `control`, has
    /// none labelled `label`.
    async fn not_offered(&self, typed: Typed, label: &str, control: &str) {
        let (doc, pos, before) = self.type_line(typed).await;
        self.retry("completion without the item", self.warm_up, || async {
            let list =
                ops::lsp::lsp_completion(&self.host, WINDOW, RequestId(7), doc, pos, None, ops::Channel::new(|_| {}))
                    .await;
            let labels: Vec<String> = match list {
                Ok(l) => l.items.into_iter().map(|i| i.label).collect(),
                Err(e) => vec![e.to_string()],
            };
            let has = |name: &str| labels.iter().any(|l| l == name);
            if has(control) && !has(label) { Ok(()) } else { Err(labels) }
        })
        .await;
        self.restore(doc, &before).await;
    }

    async fn organize_imports(&self, import: Typed, expect: Imports) {
        let (doc, _, before) = self.type_line(import).await;
        let typed = import.text.trim();
        let organized = |text: &str| match expect {
            Imports::Removed => !text.lines().any(|l| l.trim() == typed),
            Imports::Before(line) => {
                let at = |needle: &str| text.lines().position(|l| l.trim() == needle);
                matches!((at(typed), at(line)), (Some(a), Some(b)) if a < b)
            }
        };
        self.retry("optimize imports", self.warm_up, || async {
            let text = self.doc(import.file).await.1;
            // The whole file, as Optimize Imports asks (positions past the end fail on jdtls).
            let last = text.split('\n').count() as u32 - 1;
            let whole = Range::new(Pos::new(0, 0), Pos::new(last, utf16_len(text.rsplit('\n').next().unwrap_or(""))));
            let kind = "source.organizeImports".to_string();
            let found = ops::lsp::lsp_code_actions(&self.host, WINDOW, doc, whole, vec![kind.clone()]).await;
            let actions: Vec<_> = match &found {
                Ok(a) => a.iter().filter(|a| a.kind.as_ref().is_some_and(|k| k.starts_with(&kind))).cloned().collect(),
                Err(e) => return Err(format!("{e}")),
            };
            let Some(action) = actions.iter().find(|a| a.is_preferred).or(actions.first()).cloned() else {
                return Err(format!(
                    "no {kind} action: {:?}",
                    found.map(|a| a.into_iter().map(|a| a.title).collect::<Vec<_>>())
                ));
            };
            ops::lsp::lsp_apply_code_action(&self.host, WINDOW, doc, action).await.map_err(|e| e.to_string())?;
            let text = self.doc(import.file).await.1;
            if organized(&text) { Ok(()) } else { Err(text) }
        })
        .await;
        self.restore(doc, &before).await;
    }

    async fn file_move(&self, from: &str, to: &str, referencing: &str, result: &str) {
        // The servers know the referencing file (opened, as in an editor).
        let _ = self.doc(referencing).await;
        let moves = vec![ide_workspace::FileMove { from: self.path(from).into(), to: self.path(to).into() }];
        let edit = self
            .retry("move file", self.warm_up, || async {
                let found =
                    ops::refactor::refactor_file_move_edits(&self.host, WINDOW, RequestId(7), moves.clone()).await;
                let want = self.path(referencing);
                match &found {
                    Ok(e)
                        if e.edit
                            .files
                            .iter()
                            .any(|f| matches!(f, ide_core::FileEdit::Edit { path, .. } if **path == *want)) =>
                    {
                        Ok(e.edit.clone())
                    }
                    _ => Err(found),
                }
            })
            .await;
        ops::refactor::refactor_move_files(&self.host, WINDOW, moves, edit, "Move".into())
            .await
            .unwrap_or_else(|e| self.fail("move file", e));
        if !self.path(to).is_file() {
            self.fail("move file", format_args!("{to} doesn't exist after the move"));
        }
        let text = self.doc(referencing).await.1;
        if !text.contains(result) {
            self.fail("move file", format_args!("{referencing} has no {result:?} after the move:\n{text}"));
        }
    }

    async fn run(&self, c: &Checks) {
        self.definition(c.definition.0, c.definition.1).await;
        self.references(c.references.0, c.references.1).await;
        self.hover(c.hover.0, c.hover.1).await;
        self.completion(c.completion.0, c.completion.1).await;
        self.quick_fix(c.quick_fix).await;
        if let Some((on, title)) = c.intention {
            self.intention(on, title).await;
        }
        self.format(c.format.0, c.indent, c.format.1).await;
        self.signature(c.signature.0, c.signature.1).await;
        self.outline(c.outline.0, c.outline.1).await;
        self.auto_import(c.auto_import).await;
        if let Some((import, expect)) = c.organize_imports {
            self.organize_imports(import, expect).await;
        }
        if let Some((symbol, to, files)) = c.rename {
            self.rename(symbol, to, files).await;
        }
        // Last: it moves a file the other checks use.
        if let Some((from, to, referencing, result)) = c.file_move {
            self.file_move(from, to, referencing, result).await;
        }
        self.shutdown().await;
    }

    async fn shutdown(&self) {
        let shutdown = self.host.project(WINDOW).unwrap().lsp.clone();
        let _ = tokio::time::timeout(Duration::from_secs(20), shutdown.shutdown_all()).await;
    }

    /// Runs the project's build tool in the project folder; fails with the end of its output.
    async fn build(&self, build: (&'static str, &'static [&'static str]), when: &str) {
        let (program, args) = build;
        let program = if cfg!(windows) {
            match program {
                "mvn" => "mvn.cmd",
                "gradle" => "gradle.bat",
                other => other,
            }
        } else {
            program
        };
        let (root, args) = (self.root.clone(), args);
        let output = tokio::task::spawn_blocking(move || {
            std::process::Command::new(program).args(args).current_dir(root).output()
        })
        .await
        .unwrap_or_else(|e| self.fail("build", format_args!("the build task failed to finish: {e}")))
        .unwrap_or_else(|e| self.fail("build", format_args!("cannot run {program}: {e}")));
        if !output.status.success() {
            let text =
                format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            let tail: Vec<&str> = text.lines().rev().take(60).collect::<Vec<_>>().into_iter().rev().collect();
            self.fail("build", format_args!("{program} {args:?} failed {when}:\n{}", tail.join("\n")));
        }
    }

    /// Go to definition from `from` lands outside the project (a library's class).
    async fn library_definition(&self, from: At) {
        let (doc, pos) = self.locate(from).await;
        self.retry("go to a library's definition", self.warm_up, || async {
            let found = ops::lsp::lsp_goto(&self.host, WINDOW, doc, pos, GotoKind::Definition, Some(true)).await;
            match &found {
                Ok(locs) if !locs.is_empty() && locs.iter().all(|l| !l.path.starts_with(&self.root)) => Ok(()),
                _ => Err(found.map(|l| l.into_iter().map(|l| l.path).collect::<Vec<_>>())),
            }
        })
        .await;
    }
}

impl Drop for Smoke {
    fn drop(&mut self) {
        self.write_log();
    }
}

async fn smoke(language: &'static str, checks: Checks) {
    let smoke = Smoke::start(language, &checks).await;
    smoke.run(&checks).await;
}

/// Restarting a language server keeps the editor and the server in step: the text typed but not
/// saved reaches the new instance (it reports the same problem again), and navigation answers.
async fn restart_recovers(language: &'static str, checks: Checks, server: &'static str, test: &'static str) {
    let smoke = Smoke::start(language, &checks).await.named(test);
    smoke.definition(checks.definition.0, checks.definition.1).await;
    let q = checks.quick_fix;
    let (doc, _, before) = smoke.type_line(q.typed).await;
    smoke.diagnostic(q.typed.file, q.diagnostic).await;
    let since = smoke.events.lock().unwrap().len();
    let id = ops::lsp::lsp_servers(&smoke.host, WINDOW)
        .unwrap()
        .into_iter()
        .find(|s| s.name == server)
        .unwrap_or_else(|| smoke.fail("restart", format_args!("no {server} server is running")))
        .id;
    // A server that is still importing when the call gives up is not a failure: what counts is
    // that it recovers, below.
    let restarted = ops::lsp::lsp_restart(&smoke.host, WINDOW, id).await;
    eprintln!("{test}: restart returned {restarted:?}");
    smoke.diagnostic_since(q.typed.file, q.diagnostic, since).await;
    smoke.definition(checks.definition.0, checks.definition.1).await;
    let text = smoke.doc(q.typed.file).await.1;
    if !text.contains(q.typed.text) {
        smoke.fail("restart", format_args!("the unsaved line {:?} is gone from the buffer", q.typed.text));
    }
    smoke.restore(doc, &before).await;
    smoke.shutdown().await;
}

/// Another program edits a file that is open and unmodified: the buffer follows the disk, the
/// server learns of the new text (it reports a problem), and again when the file is restored.
async fn external_change(language: &'static str, checks: Checks, test: &'static str) {
    let smoke = Smoke::start(language, &checks).await.named(test);
    smoke.definition(checks.definition.0, checks.definition.1).await;
    let q = checks.quick_fix;
    let path = smoke.path(q.typed.file);
    // Open, and not modified.
    let opened = ops::doc::doc_open(&smoke.host, WINDOW, path.clone()).await.unwrap();
    if opened.dirty {
        smoke.fail("external change", format_args!("{} is already modified", q.typed.file));
    }
    let original = std::fs::read_to_string(&path).unwrap();
    let newline = if original.contains("\r\n") { "\r\n" } else { "\n" };
    let after = original.find(q.typed.after).unwrap_or_else(|| panic!("{test}: no {:?}", q.typed.after));
    let mut at = original[after..].find('\n').map_or(original.len(), |i| after + i);
    if original[..at].ends_with('\r') {
        at -= 1;
    }
    let edited = format!("{}{newline}{}{}", &original[..at], q.typed.text, &original[at..]);

    std::fs::write(&path, &edited).unwrap();
    smoke
        .retry("the buffer follows the file on disk", Duration::from_secs(60), || async {
            let text = smoke.doc(q.typed.file).await.1;
            if text.contains(q.typed.text) { Ok(()) } else { Err(text.len()) }
        })
        .await;
    smoke.diagnostic(q.typed.file, q.diagnostic).await;

    std::fs::write(&path, &original).unwrap();
    smoke
        .retry("the buffer follows the restored file", Duration::from_secs(60), || async {
            let text = smoke.doc(q.typed.file).await.1;
            if text.contains(q.typed.text) { Err(text.len()) } else { Ok(()) }
        })
        .await;
    smoke.diagnostic_gone(q.typed.file, q.diagnostic).await;
    smoke.shutdown().await;
}

/// A project of two modules, one depending on the other and on a library.
struct Modules {
    fixture: &'static str,
    warm_up: Duration,
    /// Go to definition from a use in one module lands in the other.
    across_modules: (At, At),
    /// Go to definition from a library's class lands outside the project.
    library: At,
    /// Renaming this declaration edits these files of both modules.
    rename: (At, &'static str, &'static [&'static str]),
    /// The project's build tool compiles the project (program, arguments).
    build: (&'static str, &'static [&'static str]),
}

/// Imports the project, resolves symbols across modules and in a library, renames across the
/// modules, and the build tool still compiles the result.
async fn multimodule(language: &'static str, m: Modules, test: &'static str) {
    let smoke = Smoke::open(language, m.fixture, &[], m.warm_up).await.named(test);
    // No server has a document yet: the baseline build does not compete with an import.
    smoke.build(m.build, "before the rename").await;
    smoke.definition(m.across_modules.0, m.across_modules.1).await;
    smoke.library_definition(m.library).await;
    let (symbol, to, files) = m.rename;
    smoke.rename(symbol, to, files).await;
    smoke
        .host
        .project(WINDOW)
        .and_then(|project| project.documents.save_all())
        .unwrap_or_else(|e| smoke.fail("rename", format_args!("saving: {e}")));
    for file in files {
        let on_disk = std::fs::read_to_string(smoke.path(file)).unwrap();
        if !on_disk.contains(to) {
            smoke.fail("rename", format_args!("{file} on disk has no {to:?} after saving"));
        }
    }
    smoke.build(m.build, "after the rename").await;
    smoke.shutdown().await;
}

const TYPESCRIPT: Checks = Checks {
    fixture: "ts-app",
    files: &[],
    warm_up: Duration::from_secs(120),
    definition: (
        at("src/index.ts", "Total: ${formatMoney(total)}", "formatMoney"),
        at("src/money.ts", "export function formatMoney", "formatMoney"),
    ),
    references: (at("src/money.ts", "export function formatMoney", "formatMoney"), &["src/index.ts", "src/money.ts"]),
    hover: (at("src/index.ts", "price: cents(8999)", "cents"), "cents(value: number): Cents"),
    completion: (typed("src/index.ts", "const total = cart.total();", "  cart."), "applyDiscount"),
    quick_fix: QuickFix {
        typed: typed("src/index.ts", "const total = cart.total();", "  console.log(addMoney(total, total));"),
        diagnostic: "Cannot find name 'addMoney'",
        fix: Some(("import from \"./money.ts\"", "import { addMoney, cents, formatMoney } from \"./money.ts\";")),
    },
    intention: Some((at("src/index.ts", "const total = cart.total();", "cart.total()"), "Extract to constant")),
    format: (
        typed("src/index.ts", "const total = cart.total();", "  const  shown={total,count:cart.count}"),
        "  const shown = { total, count: cart.count }",
    ),
    indent: Indent::Spaces(2),
    rename: Some((
        // From a usage in another file: the declaration is renamed too, not aliased in the import.
        at("src/index.ts", "Total: ${formatMoney(total)}", "formatMoney"),
        "formatPrice",
        &["src/index.ts", "src/money.ts"],
    )),
    signature: (typed("src/index.ts", "const total = cart.total();", "  cart.add("), "product"),
    outline: ("src/cart.ts", &["Cart", "add", "total"]),
    auto_import: AutoImport {
        typed: typed("src/index.ts", "const total = cart.total();", "  addMon"),
        label: "addMoney",
        result: "addMoney",
    },
    organize_imports: Some((
        typed(
            "src/index.ts",
            "import { cents, formatMoney } from \"./money.ts\";",
            "import { readFileSync } from \"node:fs\";",
        ),
        Imports::Removed,
    )),
    file_move: Some(("src/money.ts", "src/lib/money.ts", "src/index.ts", "\"./lib/money.ts\"")),
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs vtsls"]
async fn typescript() {
    smoke("typescript", TYPESCRIPT).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs web-ls on PATH"]
async fn web_ls() {
    let smoke = Smoke::open(
        "web_ls",
        "ts-app",
        &[
            ("index.html", "<div title=\"\u{1f30d}\" class=\"panel\"></div>\n"),
            ("style.css", ".panel { color: red; }\n"),
        ],
        Duration::from_secs(30),
    )
    .await;
    let usage = at("index.html", "class=", "panel");
    let rule = at("style.css", ".panel", "panel");
    smoke.definition(usage, rule).await;
    smoke.references(rule, &["index.html"]).await;
    smoke.rename(usage, "card", &["index.html", "style.css"]).await;
    smoke.doc("src/index.ts").await;
    let servers = ops::lsp::lsp_servers(&smoke.host, WINDOW).unwrap();
    assert_eq!(servers.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["web-ls"]);
    smoke.run(&TYPESCRIPT).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs web-ls on PATH"]
async fn web_ls_scripts_and_styles() {
    let smoke = Smoke::open(
        "web_ls",
        "ts-app",
        &[
            ("src/App.vue", "<template><span /></template>\n"),
            ("src/Counter.svelte", "<p>Hello</p>\n"),
            ("src/Page.astro", "<p>Hello</p>\n"),
            ("src/app.js", "const count = 42;\nconsole.log(count);\n"),
            ("src/index.html", "<main>\n</main>\n"),
            ("src/base.css", ".panel {\n  color: red;\n}\n"),
            ("src/_theme.scss", "$gap: 4px;\n"),
            ("src/app.scss", "@use './theme';\n.item { padding: theme.$gap; }\n"),
            ("src/site.less", ".item { color: red; }\n"),
            ("src/panel.tsx", "export const panelView = <p className=\"panel\" />;\n"),
            ("src/card.jsx", "export const card = <div className=\"panel\" />;\n"),
        ],
        Duration::from_secs(15),
    )
    .await
    .named("web_ls_scripts_and_styles");
    for file in ["src/index.ts", "src/App.vue", "src/Counter.svelte", "src/Page.astro"] {
        smoke.doc(file).await;
    }
    let count = at("src/app.js", "console.log", "count");
    smoke.definition(count, at("src/app.js", "const count", "count")).await;
    smoke.hover(count, "42").await;
    smoke.completion(typed("src/app.js", "const count", "count."), "toFixed").await;
    smoke.completion(typed("src/index.html", "<main>", "<di"), "div").await;
    smoke.completion(typed("src/base.css", ".panel", "  col"), "color").await;
    for file in ["src/base.css", "src/site.less"] {
        smoke.hover(at(file, "color: red", "color"), "color").await;
    }
    smoke.definition(at("src/app.scss", "padding", "gap"), at("src/_theme.scss", "$gap", "gap")).await;
    for file in ["src/panel.tsx", "src/card.jsx"] {
        smoke.definition(at(file, "className", "panel"), at("src/base.css", ".panel", "panel")).await;
    }
    let servers = ops::lsp::lsp_servers(&smoke.host, WINDOW).unwrap();
    assert_eq!(servers.len(), 1);
    assert_eq!(servers[0].name, "web-ls");
    assert_eq!(servers[0].languages.len(), 11);
    smoke.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs web-ls on PATH"]
async fn web_ls_css_modules() {
    let smoke = Smoke::open(
        "web_ls",
        "ts-app",
        &[
            ("src/a.module.css", ".title { color: red; }\n"),
            ("src/b.module.css", ".title { color: blue; }\n"),
            ("src/view.tsx", "import a from './a.module.css';\nimport b from './b.module.css';\nexport const names = [a.title, b.title];\n"),
        ],
        Duration::from_secs(15),
    )
    .await
    .named("web_ls_css_modules");
    let class = at("src/a.module.css", ".title", "title");
    smoke.definition(at("src/view.tsx", "const names", "title"), class).await;
    smoke.completion(typed("src/view.tsx", "import b", "const cls = a."), "title").await;
    smoke.rename(class, "heading", &["src/a.module.css", "src/view.tsx"]).await;
    assert!(smoke.doc("src/view.tsx").await.1.contains("[a.heading, b.title]"));
    assert!(smoke.doc("src/b.module.css").await.1.starts_with(".title "));
    smoke.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs web-ls on PATH"]
async fn web_ls_components() {
    let smoke = Smoke::open(
        "web_ls",
        "ts-app",
        &[
            ("src/App.vue", "<script setup lang=\"ts\">const count = 1;</script>\n<template>{{ count }}</template>\n"),
            ("src/Counter.svelte", "<script lang=\"ts\">let count = 1;</script>\n<p>{count}</p>\n"),
            ("src/Page.astro", "---\nconst count = 1;\n---\n<p>{count}</p>\n"),
        ],
        Duration::from_secs(15),
    )
    .await
    .named("web_ls_components");
    for (file, tag) in [("src/App.vue", "<template>"), ("src/Counter.svelte", "<p>"), ("src/Page.astro", "<p>")] {
        let usage = at(file, tag, "count");
        smoke.definition(usage, at(file, "count = 1", "count")).await;
        smoke.rename(usage, "total", &[file]).await;
        let text = smoke.doc(file).await.1;
        assert_eq!(text.matches("total").count(), 2, "{file}: {text}");
        assert!(!text.contains("count"), "{file}: {text}");
    }
    smoke.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs web-ls on PATH"]
async fn web_ls_angular() {
    let smoke = Smoke::open(
        "web_ls",
        "ts-app",
        &[
            ("package.json", r#"{"type":"module","dependencies":{"@angular/core":"^20.0.0"}}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"target":"ES2022","experimentalDecorators":true,
                    "module":"ESNext","moduleResolution":"Bundler","strict":true}}"#,
            ),
            ("node_modules/@angular/core/package.json", r#"{"name":"@angular/core","types":"index.d.ts"}"#),
            ("node_modules/@angular/core/index.d.ts", "export declare function Component(options: any): any;\n"),
            ("src/user.component.ts", "import { Component } from '@angular/core';\n@Component({ templateUrl: './user.component.html' })\nexport class UserComponent { username = 'Ada'; }\n"),
            ("src/user.component.html", "<p>{{ username }}</p>\n"),
            ("src/tag.ts", "import { Component } from '@angular/core';\n@Component({ template: '<p>{{ label }}</p>' })\nexport class TagComponent { label = 'Tag'; }\n"),
        ],
        Duration::from_secs(15),
    )
    .await
    .named("web_ls_angular");
    smoke
        .definition(
            at("src/user.component.html", "<p>", "username"),
            at("src/user.component.ts", "export class", "username"),
        )
        .await;
    smoke.definition(at("src/tag.ts", "template:", "label"), at("src/tag.ts", "export class", "label")).await;
    smoke.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs web-ls on PATH"]
async fn web_ls_restart() {
    restart_recovers("web_ls", TYPESCRIPT, "web-ls", "web_ls_restart").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs web-ls on PATH"]
async fn web_ls_external_change() {
    external_change("web_ls", TYPESCRIPT, "web_ls_external_change").await;
}

/// Code Style › TypeScript › Imports (#6072): each change reaches the running vtsls, and its
/// auto-imports follow it: relative or path alias, `/index` or not, and excluded files and
/// specifiers left out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs vtsls"]
async fn typescript_import_style() {
    check_typescript_import_style("typescript").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs web-ls on PATH"]
async fn web_ls_import_style() {
    check_typescript_import_style("web_ls").await;
}

async fn check_typescript_import_style(language: &'static str) {
    let checks = Checks {
        files: &[
            (
                "tsconfig.json",
                r#"{"compilerOptions": {"module": "ESNext", "moduleResolution": "Bundler", "strict": true,
                    "noEmit": true, "allowImportingTsExtensions": true, "paths": {"@/*": ["./src/*"]}},
                    "include": ["src"]}"#,
            ),
            ("src/lib/alpha.ts", "export function alphaHelper(): number {\n  return 1;\n}\n"),
            // Never excluded, and matching what is typed (tsserver offers only those): the
            // auto-import candidates are in the completion list.
            ("src/lib/betaWord.ts", "export function betaWord(): number {\n  return 3;\n}\n"),
            ("src/lib/hints.ts", "export function alphaHint(): number {\n  return 4;\n}\n"),
            ("src/app/components/index.ts", "export function betaWidget(): number {\n  return 2;\n}\n"),
            ("src/app/main.ts", "export const ready = true;\n"),
            ("src/app/other.ts", "export const other = true;\n"),
            ("src/app/third.ts", "export const third = true;\n"),
            ("src/app/fourth.ts", "export const fourth = true;\n"),
            ("src/app/fifth.ts", "export const fifth = true;\n"),
            ("src/app/sixth.ts", "export const sixth = true;\n"),
            ("src/app/seventh.ts", "export const seventh = true;\n"),
        ],
        ..TYPESCRIPT
    };
    let smoke = Smoke::start(language, &checks).await.named(&format!("{language}_import_style"));
    let lsp = smoke.host.project(WINDOW).unwrap().lsp.clone();
    // Returns once vtsls has the change. A completion that runs before it fills tsserver's
    // module specifier cache for that file under the old preferences, and that cache is keyed
    // without `autoImportSpecifierExcludeRegexes`, so the file keeps the old answer.
    let set = async |key: &str, value: &str| {
        let scope = ide_workspace::settings::SettingsScope::Project;
        let key = format!("editor.codeStyle.languages.typescript.{key}");
        ops::project::settings_set(&smoke.host, WINDOW, scope, key, value.into()).await.unwrap();
        lsp.reconfigure().await;
    };
    let alpha = typed("src/app/main.ts", "export const ready", "alphaH");
    let beta = typed("src/app/main.ts", "export const ready", "betaW");
    let import = |typed, label, result| AutoImport { typed, label, result };

    set("importModuleSpecifier", r#""relative""#).await;
    smoke.auto_import(import(alpha, "alphaHelper", r#"from "../lib/alpha""#)).await;
    set("importModuleSpecifier", r#""non-relative""#).await;
    smoke.auto_import(import(alpha, "alphaHelper", r#"from "@/lib/alpha""#)).await;

    set("importModuleSpecifier", r#""relative""#).await;
    set("importModuleSpecifierEnding", r#""index""#).await;
    smoke.auto_import(import(beta, "betaWidget", r#"from "./components/index""#)).await;
    set("importModuleSpecifierEnding", r#""minimal""#).await;
    smoke.auto_import(import(beta, "betaWidget", r#"from "./components""#)).await;

    // tsserver keeps the auto-import candidates of the file it last completed in until the
    // program changes; other files see an exclusion at once.
    set("autoImportFileExcludePatterns", r#"["**/index.ts"]"#).await;
    smoke.not_offered(typed("src/app/other.ts", "export const other", "betaW"), "betaWidget", "betaWord").await;
    set("autoImportSpecifierExcludeRegexes", r#"["lib/alpha$"]"#).await;
    smoke.not_offered(typed("src/app/third.ts", "export const third", "alphaH"), "alphaHelper", "alphaHint").await;

    // Emptied lists reach the server too: the symbols are offered again.
    set("autoImportFileExcludePatterns", "[]").await;
    let beta = typed("src/app/fourth.ts", "export const fourth", "betaW");
    smoke.auto_import(import(beta, "betaWidget", r#"from "./components""#)).await;
    set("autoImportSpecifierExcludeRegexes", "[]").await;
    let alpha = typed("src/app/fifth.ts", "export const fifth", "alphaH");
    smoke.auto_import(import(alpha, "alphaHelper", r#"from "../lib/alpha""#)).await;

    // A pattern without a leading wildcard matches at any depth, one with `./` from the project.
    for (pattern, file) in [("components/index.ts", "sixth"), ("./src/app/components/index.ts", "seventh")] {
        set("autoImportFileExcludePatterns", &format!("[{pattern:?}]")).await;
        let (file, line) = (format!("src/app/{file}.ts"), format!("export const {file}"));
        smoke.not_offered(typed(file.leak(), line.leak(), "betaW"), "betaWidget", "betaWord").await;
    }
}

/// Rename changes only the renamed side of an object shorthand (#14874), and still renames an
/// imported name where it is declared (#1301).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs vtsls"]
async fn typescript_shorthand_rename() {
    const PROPS: &str = "export interface Props { title: string }

export function show(props: Props) {
  const { title = '' } = props;
  return { title };
}

export function login(username: string) {
  return JSON.stringify({ username });
}
";
    const PAGE: &str = "import { login, type Props } from \"./props.ts\";

export const page = ({ title }: Props): Props => {
  console.log(title);
  return { title };
};
export const actions = { login };
";
    let checks = Checks { files: &[("src/props.ts", PROPS), ("src/page.ts", PAGE)], ..TYPESCRIPT };
    let smoke = Smoke::start("typescript", &checks).await.named("typescript_shorthand_rename");
    let title = PROPS.replace("Props { title", "Props { label").replace("{ title = ''", "{ label: title = ''");
    let page = PAGE.replace("({ title }", "({ label: title }").replace("return { title }", "return { label: title }");
    let login = PAGE.replace("import { login", "import { signIn").replace("{ login }", "{ login: signIn }");
    let cases = [
        (at("src/props.ts", "interface Props { title", "title"), "label", title, page),
        (
            at("src/props.ts", "login(username: string)", "username"),
            "userId",
            PROPS.replace("username:", "userId:").replace("{ username }", "{ username: userId }"),
            PAGE.to_owned(),
        ),
        // From the shorthand in another file.
        (at("src/page.ts", "actions = { login }", "login"), "signIn", PROPS.replace("login(", "signIn("), login),
    ];
    for (symbol, to, props, page) in cases {
        let (doc, pos) = smoke.locate(symbol).await;
        let (page_doc, _) = smoke.doc("src/page.ts").await;
        let (props_doc, _) = smoke.doc("src/props.ts").await;
        let renamed = ops::lsp::lsp_rename(&smoke.host, WINDOW, RequestId(5), doc, pos, to.into())
            .await
            .unwrap_or_else(|e| smoke.fail("rename", e));
        assert!(!renamed.preview, "{symbol:?}: {:?}", renamed.edit);
        ops::lsp::apply_workspace_edit(&smoke.host, WINDOW, renamed.edit).await.unwrap();
        assert_eq!(smoke.doc("src/props.ts").await.1, props, "{symbol:?}");
        assert_eq!(smoke.doc("src/page.ts").await.1, page, "{symbol:?}");
        smoke.restore(props_doc, PROPS).await;
        smoke.restore(page_doc, PAGE).await;
    }
    smoke.shutdown().await;
}

/// The latest `tsc` diagnostics of `path` (Problems › TypeScript Project Errors), `None` before any.
#[cfg(unix)]
fn tsc_errors(events: &Events, path: &Path) -> Option<Vec<String>> {
    events.lock().unwrap().iter().rev().find_map(|e| match e {
        IdeEvent::Diagnostics { path: p, source, items } if source == "tsc" && **p == *path => {
            Some(items.iter().map(|d| d.message.clone()).collect())
        }
        _ => None,
    })
}

/// Problems › TypeScript Project Errors (#6073): the project's own `tsc --watch` reports the error
/// an edit of one file causes in another that is not open, holds it back while that file is open,
/// clears it once fixed, checks a solution with project references as well, and writes nothing
/// into the project. TypeScript comes from `OPENIDEA_SMOKE_TYPESCRIPT` (a `typescript` package
/// folder), else the global npm install.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs typescript"]
async fn typescript_project_errors() {
    let typescript = std::env::var_os("OPENIDEA_SMOKE_TYPESCRIPT").map_or_else(
        || {
            let out = std::process::Command::new("npm").args(["root", "-g"]).output().expect("npm root -g");
            PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()).join("typescript")
        },
        PathBuf::from,
    );
    assert!(typescript.join("bin/tsc").is_file(), "no TypeScript in {}", typescript.display());
    let checks = Checks {
        files: &[
            // Fails from the start: its error marks the end of the first compilation.
            ("src/probe.ts", "export const probe: number = \"x\";\n"),
            ("packages/tsconfig.json", r#"{"files": [], "references": [{"path": "./core"}, {"path": "./app"}]}"#),
            (
                "packages/core/tsconfig.json",
                r#"{"compilerOptions": {"composite": true, "strict": true, "outDir": "out"}}"#,
            ),
            ("packages/core/index.ts", "export const version: number = 1;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions": {"composite": true, "strict": true, "outDir": "out"}, "references": [{"path": "../core"}]}"#,
            ),
            (
                "packages/app/index.ts",
                "import { version } from \"../core/index\";\nexport const label: string = version;\n",
            ),
        ],
        ..TYPESCRIPT
    };
    let smoke = Smoke::start("typescript", &checks).await;
    let root = smoke.root.clone();
    std::fs::create_dir_all(root.join("node_modules/.bin")).unwrap();
    std::os::unix::fs::symlink(&typescript, root.join("node_modules/typescript")).unwrap();
    std::os::unix::fs::symlink("../typescript/bin/tsc", root.join("node_modules/.bin/tsc")).unwrap();
    async fn wait(what: &str, ok: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(60);
        while !ok() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }
    let errors = |file: &str| tsc_errors(&smoke.events, &root.join(file));
    let has = |file: &'static str, text: &'static str| {
        move || errors(file).is_some_and(|e| e.iter().any(|m| m.contains(text)))
    };
    let clear = |file: &'static str| move || errors(file).is_some_and(|e| e.is_empty());
    let host = smoke.host.clone();
    let set = move |on: bool| {
        let host = host.clone();
        async move {
            let scope = ide_workspace::settings::SettingsScope::Project;
            ops::project::settings_set(
                &host,
                WINDOW,
                scope,
                "languages.typescript.watchProblems".into(),
                on.to_string(),
            )
            .await
            .unwrap();
        }
    };

    set(true).await;
    wait("the first compilation", has("src/probe.ts", "not assignable")).await;
    wait("the solution's error", has("packages/app/index.ts", "not assignable to type 'string'")).await;

    // Renaming an export in money.ts breaks index.ts, which is not open.
    let money = root.join("src/money.ts");
    let original = std::fs::read_to_string(&money).unwrap();
    std::fs::write(&money, original.replace("export function formatMoney", "export function formatPrice")).unwrap();
    wait("index.ts to break", has("src/index.ts", "formatMoney")).await;
    assert_eq!(errors("src/money.ts"), None, "the edited file itself is fine");

    // Open, it shows the language server's errors only; closed again, the watcher's.
    let doc = ops::doc::doc_open(&smoke.host, WINDOW, root.join("src/index.ts")).await.unwrap();
    wait("index.ts held back while open", clear("src/index.ts")).await;
    ops::doc::doc_close(&smoke.host, WINDOW, doc.id).await.unwrap();
    wait("index.ts back once closed", has("src/index.ts", "formatMoney")).await;

    std::fs::write(&money, &original).unwrap();
    // The fixture's own error (an unused function) stays.
    let fixed =
        move || errors("src/index.ts").is_some_and(|e| !e.is_empty() && !e.iter().any(|m| m.contains("formatMoney")));
    wait("index.ts fixed", fixed).await;

    set(false).await;
    wait("every error cleared", || {
        ["src/probe.ts", "src/index.ts", "packages/app/index.ts"].into_iter().all(|f| clear(f)())
    })
    .await;

    // A background check writes nothing into the project: no `.js`, `.d.ts` or `.tsbuildinfo`.
    fn outputs(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if entry.file_name() == "node_modules" {
                continue;
            }
            if path.is_dir() {
                outputs(&path, out);
            } else if [".js", ".d.ts", ".tsbuildinfo"].iter().any(|ext| path.to_string_lossy().ends_with(ext)) {
                out.push(path);
            }
        }
    }
    let mut written = Vec::new();
    outputs(&root, &mut written);
    assert_eq!(written, Vec::<PathBuf>::new());
}

const PYTHON: Checks = Checks {
    fixture: "python-app",
    // Ruff (lint, quick fixes, formatting) starts in projects configured for it.
    files: &[("ruff.toml", "")],
    warm_up: Duration::from_secs(120),
    definition: (
        at("src/tasks/cli.py", "tasks = TaskList()", "TaskList"),
        at("src/tasks/models.py", "class TaskList:", "TaskList"),
    ),
    references: (
        at("src/tasks/models.py", "class TaskList:", "TaskList"),
        &["src/tasks/cli.py", "src/tasks/models.py"],
    ),
    hover: (at("src/tasks/cli.py", "tasks.add(\"Write release notes\"", "add"), "def add("),
    completion: (typed("src/tasks/cli.py", "tasks = build_demo()", "    tasks."), "pending"),
    quick_fix: QuickFix {
        typed: typed("src/tasks/cli.py", "tasks = build_demo()", "    print(Task)"),
        diagnostic: "\"Task\" is not defined",
        fix: Some(("from .models import Task", "from .models import Priority, Task, TaskList")),
    },
    // basedpyright has no refactorings; Ruff's fixes are the Python intentions.
    intention: Some((at("src/tasks/models.py", "import os", "os"), "Remove unused import")),
    format: (
        typed("src/tasks/cli.py", "tasks = build_demo()", "    shown2 = {'a':1,'b':  2}"),
        "    shown2 = {\"a\": 1, \"b\": 2}",
    ),
    indent: Indent::Spaces(4),
    rename: Some((
        at("src/tasks/models.py", "class TaskList:", "TaskList"),
        "TaskBoard",
        &["src/tasks/cli.py", "src/tasks/models.py"],
    )),
    signature: (typed("src/tasks/cli.py", "tasks = build_demo()", "    tasks.add("), "title"),
    outline: ("src/tasks/models.py", &["Priority", "Task", "TaskList", "pending"]),
    auto_import: AutoImport {
        typed: typed("src/tasks/cli.py", "tasks = build_demo()", "    stamp = datetim"),
        label: "datetime",
        result: "import datetime",
    },
    organize_imports: Some((
        typed("src/tasks/models.py", "from enum import IntEnum", "import abc"),
        Imports::Before("import os"),
    )),
    // basedpyright has no `workspace/willRenameFiles`: the IDE rewrites the imports.
    file_move: Some(("src/tasks/models.py", "src/tasks/domain.py", "src/tasks/cli.py", "from .domain import")),
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs basedpyright and ruff"]
async fn python() {
    smoke("python", PYTHON).await;
}

const RUST: Checks = Checks {
    fixture: "rust-app",
    files: &[],
    warm_up: Duration::from_secs(180),
    definition: (
        at("src/main.rs", "match parser::parse(SAMPLE)", "parse"),
        at("src/parser.rs", "pub fn parse(text: &str)", "parse"),
    ),
    references: (at("src/parser.rs", "pub fn parse(text: &str)", "parse"), &["src/main.rs", "src/parser.rs"]),
    hover: (at("src/main.rs", "inventory.take(&Sku", "take"), "pub fn take("),
    completion: (typed("src/main.rs", "let mut inventory = Inventory::new();", "    inventory."), "low_stock"),
    quick_fix: QuickFix {
        // rust-analyzer's own analysis, pulled as the file changes (no save, no `cargo check`).
        typed: typed(
            "src/main.rs",
            "let mut inventory = Inventory::new();",
            "    let _blank = parser::ParseError { line: 1 };",
        ),
        diagnostic: "missing structure fields",
        fix: Some(("Fill struct fields", "ParseError { line: 1, message")),
    },
    intention: Some((
        at("src/main.rs", "match parser::parse(SAMPLE)", "parser::parse(SAMPLE)"),
        "Extract into variable",
    )),
    format: (
        typed("src/main.rs", "let mut inventory = Inventory::new();", "    let  _spaced=( 1,2 );"),
        "    let _spaced = (1, 2);",
    ),
    indent: Indent::Spaces(4),
    rename: Some((
        at("src/parser.rs", "pub fn parse(text: &str)", "parse"),
        "parse_all",
        &["src/main.rs", "src/parser.rs"],
    )),
    signature: (typed("src/main.rs", "let mut inventory = Inventory::new();", "    inventory.take("), "sku"),
    outline: ("src/lib.rs", &["Inventory", "Item", "take"]),
    auto_import: AutoImport {
        typed: typed("src/main.rs", "let mut inventory = Inventory::new();", "    let _seen = HashSe"),
        label: "HashSet",
        result: "use std::collections::HashSet;",
    },
    // rust-analyzer has no `source.organizeImports`.
    organize_imports: None,
    file_move: Some(("src/parser.rs", "src/csv.rs", "src/lib.rs", "pub mod csv;")),
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs rust-analyzer"]
async fn rust() {
    smoke("rust", RUST).await;
}

const GO: Checks = Checks {
    fixture: "go-app",
    files: &[],
    warm_up: Duration::from_secs(180),
    definition: (
        at("cmd/server/main.go", "s := store.New()", "New"),
        at("internal/store/store.go", "func New() *Store", "New"),
    ),
    references: (
        at("internal/store/store.go", "func New() *Store", "New"),
        &["cmd/server/main.go", "internal/store/store.go"],
    ),
    hover: (
        at("cmd/server/main.go", "writeJSON(w, s.Search(", "Search"),
        "func (s *store.Store) Search(q string) []store.Note",
    ),
    completion: (typed("cmd/server/main.go", "s := store.New()", "\ts."), "Create"),
    quick_fix: QuickFix {
        typed: typed("cmd/server/main.go", "s := store.New()", "\tfmt.Println(s)"),
        diagnostic: "undefined: fmt",
        fix: Some(("\"fmt\"", "\t\"fmt\"")),
    },
    intention: Some((at("cmd/server/main.go", "s := store.New()", "store.New()"), "Extract")),
    format: (typed("cmd/server/main.go", "s := store.New()", "\t_ =  []int{1,2}"), "\t_ = []int{1, 2}"),
    indent: Indent::Tabs,
    rename: Some((
        at("internal/store/store.go", "func New() *Store", "New"),
        "Open",
        &["cmd/server/main.go", "internal/store/store.go"],
    )),
    signature: (typed("cmd/server/main.go", "s := store.New()", "\ts.Create("), "title"),
    outline: ("internal/store/store.go", &["Store", "New", "(*Store).Create"]),
    auto_import: AutoImport {
        typed: typed("cmd/server/main.go", "s := store.New()", "\t_ = strings.ToUpp"),
        label: "ToUpper",
        result: "\t\"strings\"",
    },
    organize_imports: Some((typed("cmd/server/main.go", "\"strconv\"", "\t\"sort\""), Imports::Removed)),
    // gopls renames packages, not files: moving a Go file changes no references.
    file_move: None,
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs gopls"]
async fn go() {
    smoke("go", GO).await;
    // Find Usages tells the reads of a field from the writes.
    let smoke = Smoke::start("go", &GO).await.named("go_usage_access");
    let next_id = |line| at("internal/store/store.go", line, "nextID");
    smoke
        .usage_access(
            next_id("nextID int"),
            &[
                (next_id("return &Store{nextID: 1"), ReferenceAccess::Write),
                (next_id("n := &Note{ID: s.nextID"), ReferenceAccess::Read),
                (next_id("s.nextID++"), ReferenceAccess::Write),
            ],
        )
        .await;
}

const JAVA: Checks = Checks {
    fixture: "java-app",
    files: &[],
    warm_up: Duration::from_secs(300),
    definition: (
        at("src/main/java/com/example/orders/App.java", "book.place(\"alice\", \"Mechanical", "place"),
        at("src/main/java/com/example/orders/OrderBook.java", "public Order place(", "place"),
    ),
    references: (
        at("src/main/java/com/example/orders/OrderBook.java", "public Order place(", "place"),
        &["src/main/java/com/example/orders/App.java", "src/test/java/com/example/orders/OrderBookTest.java"],
    ),
    hover: (
        at("src/main/java/com/example/orders/App.java", "long revenue = book.revenueCents()", "revenueCents"),
        "long com.example.orders.OrderBook.revenueCents()",
    ),
    completion: (
        typed("src/main/java/com/example/orders/App.java", "long revenue = book.revenueCents();", "        book."),
        "largest",
    ),
    quick_fix: QuickFix {
        typed: typed(
            "src/main/java/com/example/orders/App.java",
            "long revenue = book.revenueCents();",
            "        List<Order> all = book.byCustomer(\"alice\");",
        ),
        diagnostic: "List cannot be resolved to a type",
        fix: Some(("Import 'List' (java.util)", "import java.util.List;")),
    },
    intention: Some((
        at("src/main/java/com/example/orders/App.java", "long revenue = book.revenueCents();", "book.revenueCents()"),
        "Extract to local variable",
    )),
    format: (
        typed(
            "src/main/java/com/example/orders/App.java",
            "long revenue = book.revenueCents();",
            "        long  doubled=revenue*2;",
        ),
        "        long doubled = revenue * 2;",
    ),
    indent: Indent::Spaces(4),
    rename: Some((
        at("src/main/java/com/example/orders/OrderBook.java", "public Order place(", "place"),
        "submit",
        &["src/main/java/com/example/orders/App.java", "src/main/java/com/example/orders/OrderBook.java"],
    )),
    signature: (
        typed(
            "src/main/java/com/example/orders/App.java",
            "long revenue = book.revenueCents();",
            "        book.place(",
        ),
        "customer",
    ),
    outline: (
        "src/main/java/com/example/orders/OrderBook.java",
        &["OrderBook", "place(String, String, int, long)", "revenueCents()"],
    ),
    auto_import: AutoImport {
        typed: typed(
            "src/main/java/com/example/orders/App.java",
            "long revenue = book.revenueCents();",
            "        ArrayLis",
        ),
        label: "ArrayList",
        result: "import java.util.ArrayList;",
    },
    organize_imports: Some((
        typed("src/main/java/com/example/orders/OrderBook.java", "import java.util.Optional;", "import java.util.Map;"),
        Imports::Removed,
    )),
    file_move: Some((
        "src/main/java/com/example/orders/OrderBook.java",
        "src/main/java/com/example/orders/Ledger.java",
        "src/main/java/com/example/orders/App.java",
        "Ledger book",
    )),
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs jdtls and JDK 21"]
async fn java() {
    smoke("java", JAVA).await;
}

const KOTLIN: Checks = Checks {
    fixture: "kotlin-gradle",
    files: &[],
    warm_up: Duration::from_secs(420),
    definition: (
        at("src/main/kotlin/com/example/library/App.kt", "val library = Library()", "Library"),
        at("src/main/kotlin/com/example/library/Library.kt", "class Library(", "Library"),
    ),
    references: (
        at("src/main/kotlin/com/example/library/Library.kt", "fun search(query: String)", "search"),
        &["src/main/kotlin/com/example/library/App.kt", "src/main/kotlin/com/example/library/Library.kt"],
    ),
    hover: (
        at("src/main/kotlin/com/example/library/App.kt", "library.search(\"java\")", "search"),
        "fun search(query: String): List<Book>",
    ),
    completion: (
        typed("src/main/kotlin/com/example/library/App.kt", "val library = Library()", "    library."),
        "lend",
    ),
    quick_fix: QuickFix {
        typed: typed(
            "src/main/kotlin/com/example/library/App.kt",
            "val library = Library()",
            "    val stamp = LocalDateTime.now()",
        ),
        diagnostic: "Unresolved reference",
        fix: Some(("Import", "import java.time.LocalDateTime")),
    },
    intention: Some((
        at("src/main/kotlin/com/example/library/Library.kt", "fun giveBack(isbn: String): Boolean", "giveBack"),
        "block body",
    )),
    format: (
        typed("src/main/kotlin/com/example/library/App.kt", "val library = Library()", "    val  pair=listOf(1,2)"),
        "    val pair = listOf(1, 2)",
    ),
    indent: Indent::Spaces(4),
    rename: Some((
        at("src/main/kotlin/com/example/library/Library.kt", "fun search(query: String)", "search"),
        "find",
        &["src/main/kotlin/com/example/library/App.kt", "src/main/kotlin/com/example/library/Library.kt"],
    )),
    signature: (
        typed("src/main/kotlin/com/example/library/App.kt", "val library = Library()", "    library.lend("),
        "isbn",
    ),
    outline: ("src/main/kotlin/com/example/library/Library.kt", &["Library", "lend", "search"]),
    auto_import: AutoImport {
        typed: typed(
            "src/main/kotlin/com/example/library/App.kt",
            "val library = Library()",
            "    val stamp = LocalDateTi",
        ),
        label: "LocalDateTime",
        result: "import java.time.LocalDateTime",
    },
    organize_imports: Some((
        typed("src/main/kotlin/com/example/library/App.kt", "import java.time.LocalDate", "import java.util.UUID"),
        Imports::Removed,
    )),
    // kotlin-lsp has no `workspace/willRenameFiles`.
    file_move: None,
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs kotlin-lsp, a JDK and Gradle"]
async fn kotlin() {
    smoke("kotlin", KOTLIN).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs fwcd kotlin-language-server, Android SDK 36, Gradle and JDKs 17 and 21"]
async fn kotlin_android_classpath() {
    const TEST: &str = "app/src/androidTest/kotlin/com/example/notes/MainActivityTest.kt";
    const MAIN: &str = "app/src/main/kotlin/com/example/notes/Probe.kt";
    let smoke = Smoke::open(
        "kotlin",
        "android-app",
        &[
            (".openidea/settings.toml", "[languageServers.kotlin-lsp]\nenabled = false\n"),
            (MAIN, "package com.example.notes\nimport org.junit.Test\n"),
        ],
        Duration::from_secs(120),
    )
    .await
    .named("kotlin_android_classpath");

    // Wait for a real error to prove the service is reporting diagnostics.
    let (doc, original) = smoke.doc(TEST).await;
    let at = utf16_len(&original[..original.find("assertTrue(").unwrap()]);
    smoke.replace(doc, at, at + utf16_len("assertTrue"), "assertTypo").await;
    smoke.diagnostic(TEST, "assertTypo").await;
    smoke.restore(doc, &original).await;
    smoke.diagnostic_gone(TEST, "").await;

    smoke.doc(MAIN).await;
    smoke.diagnostic(MAIN, "Unresolved reference: junit").await;
}

const SCALA: Checks = Checks {
    fixture: "scala",
    files: &[],
    warm_up: Duration::from_secs(420),
    definition: (
        at("src/main/scala/com/example/library/App.scala", "val library = new Library()", "Library"),
        at("src/main/scala/com/example/library/Library.scala", "class Library(", "Library"),
    ),
    references: (
        at("src/main/scala/com/example/library/Library.scala", "def search(query: String)", "search"),
        &["src/main/scala/com/example/library/App.scala", "src/test/scala/com/example/library/LibrarySuite.scala"],
    ),
    hover: (
        at("src/main/scala/com/example/library/App.scala", "library.search(\"java\")", "search"),
        "def search(query: String): List[Book]",
    ),
    completion: (
        typed("src/main/scala/com/example/library/App.scala", "val library = new Library()", "    library."),
        "lend",
    ),
    quick_fix: QuickFix {
        typed: typed(
            "src/main/scala/com/example/library/App.scala",
            "val library = new Library()",
            "    val stamp = = 2",
        ),
        // Metals reports the open buffer's syntax errors live; type errors would need a save
        // and a compile, so the check asserts what Metals answers without either.
        diagnostic: "illegal start of simple expression",
        fix: None,
    },
    intention: None,
    format: (
        typed("src/main/scala/com/example/library/App.scala", "val library = new Library()", "    val  pair=List(1,2)"),
        "    val pair = List(1, 2)",
    ),
    indent: Indent::Spaces(2),
    rename: Some((
        at("src/main/scala/com/example/library/Library.scala", "def search(query: String)", "search"),
        "find",
        &[
            "src/main/scala/com/example/library/App.scala",
            "src/main/scala/com/example/library/Library.scala",
            "src/test/scala/com/example/library/LibrarySuite.scala",
        ],
    )),
    signature: (
        typed("src/main/scala/com/example/library/App.scala", "val library = new Library()", "    library.lend("),
        "isbn",
    ),
    outline: ("src/main/scala/com/example/library/Library.scala", &["Library", "lend", "search"]),
    auto_import: AutoImport {
        typed: typed(
            "src/main/scala/com/example/library/App.scala",
            "val library = new Library()",
            "    val stamp = LocalDateTi",
        ),
        // Metals labels a completion from outside the scope "Name - package".
        label: "LocalDateTime - java.time",
        result: "import java.time.LocalDateTime",
    },
    organize_imports: None,
    file_move: None,
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs metals, a JDK and sbt"]
async fn scala() {
    let smoke = Smoke::start("scala", &SCALA).await;
    // Metals asks before importing a new sbt build and the headless smoke has no one to
    // click: answer the question the way the UI would, while the checks run.
    let answering = tokio::spawn(answer_import_build_questions(smoke.events.clone()));
    smoke.run(&SCALA).await;
    answering.abort();
}

/// Answers a server's question that offers the `Import build` action (Metals' "New sbt
/// workspace detected, would you like to import the build?") as it arrives. The handler
/// waits 20 s for an answer and then dismisses, so poll the collected events closely.
async fn answer_import_build_questions(events: Events) {
    let deadline = Instant::now() + Duration::from_secs(600);
    let mut answered = BTreeSet::new();
    while Instant::now() < deadline {
        let pending: Vec<(u32, String)> = {
            let events = events.lock().unwrap();
            events
                .iter()
                .filter_map(|e| match e {
                    IdeEvent::LspMessageRequest { id, message, actions, .. }
                        if !answered.contains(id) && actions.iter().any(|a| a == "Import build") =>
                    {
                        Some((*id, message.clone()))
                    }
                    _ => None,
                })
                .collect()
        };
        for (id, message) in pending {
            eprintln!("scala: answering {message:?} with \"Import build\"");
            ops::lsp::lsp_message_request_answer(id, Some("Import build".into()))
                .unwrap_or_else(|e| panic!("answering the message request: {e}"));
            answered.insert(id);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

const PHP: Checks = Checks {
    fixture: "php-app",
    files: &[],
    warm_up: Duration::from_secs(60),
    definition: (
        at("bin/quote.php", "$customs = new ThresholdCustoms", "ThresholdCustoms"),
        at("src/Shipping/ThresholdCustoms.php", "final class ThresholdCustoms", "ThresholdCustoms"),
    ),
    references: (
        at("src/Shipping/Parcel.php", "public function billableGrams", "billableGrams"),
        &["bin/quote.php", "src/Shipping/Parcel.php", "src/Shipping/Shipment.php", "src/Shipping/Tariff.php"],
    ),
    hover: (
        at("bin/quote.php", "$parcel->billableGrams($shipment->route)", "billableGrams"),
        "public function billableGrams(Route $route): int",
    ),
    completion: (typed("bin/quote.php", "$freightCents += $cents;", "        $parcel->"), "billableGrams"),
    // Intelephense declares no code actions and no rename without a licence key.
    quick_fix: QuickFix {
        typed: typed("bin/quote.php", "$freightCents += $cents;", "        $tariff->weigh($parcel);"),
        diagnostic: "Undefined method 'weigh'",
        fix: None,
    },
    intention: None,
    format: (
        typed("bin/quote.php", "$freightCents += $cents;", "        $pair=[1,2 ,3];"),
        "        $pair = [1, 2, 3];",
    ),
    indent: Indent::Spaces(4),
    rename: None,
    signature: (typed("bin/quote.php", "$freightCents += $cents;", "        $tariff->freightCents("), "parcel"),
    outline: ("src/Shipping/Shipment.php", &["Shipment", "add", "heaviest", "byStore"]),
    auto_import: AutoImport {
        typed: typed("bin/quote.php", "$freightCents += $cents;", "        $status = ParcelSta"),
        label: "ParcelStatus",
        result: "use App\\Shipping\\ParcelStatus;",
    },
    organize_imports: None,
    // Intelephense has no `workspace/willRenameFiles`.
    file_move: None,
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs intelephense"]
async fn php() {
    smoke("php", PHP).await;
}

/// fish has no imports to complete, so this runs the checks that apply instead of a `Checks` list.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs fish and fish-lsp"]
async fn fish() {
    const NOTE: &str = "functions/note.fish";
    const NOTES_PATH: &str = "functions/notes_path.fish";
    const CALL: &str = "set -l file (notes_path";
    let call = at(NOTE, CALL, "notes_path");
    let declaration = at(NOTES_PATH, "function notes_path", "notes_path");
    let number = at(NOTE, "set -l number 1", "number");
    let smoke = Smoke::open("fish", "fish-app", &[], Duration::from_secs(60)).await;
    smoke.definition(call, declaration).await;
    // fish-lsp 1.1.5 finds the usages of a function only in its own file.
    smoke.references(number, &[NOTE]).await;
    smoke.hover(call, "Print the file of a notebook").await;
    smoke.completion(typed(NOTE, CALL, "    cont"), "contains").await;
    smoke
        .quick_fix(QuickFix { typed: typed(NOTE, CALL, "    if true"), diagnostic: "missing closing token", fix: None })
        .await;
    smoke.format(typed(NOTE, CALL, "    set   -l  pair a   b"), Indent::Spaces(4), "    set -l pair a b").await;
    smoke.outline(NOTE, &["note"]).await;
    smoke.rename(number, "index", &[NOTE]).await;
    smoke.shutdown().await;
}

// ---- Restart, external changes and multi-module projects (the required `Real servers` legs) ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs vtsls"]
async fn typescript_restart() {
    restart_recovers("typescript", TYPESCRIPT, "vtsls", "typescript_restart").await;
}

/// A symbol search starts the server the idle timer stopped, with a project loaded.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs vtsls"]
async fn typescript_idle_stop() {
    let smoke = Smoke::open("typescript", "ts-app", &[], Duration::from_secs(120)).await.named("typescript_idle_stop");
    let (doc, _) = smoke.doc("src/index.ts").await;
    let lsp = smoke.host.project(WINDOW).unwrap().lsp.clone();
    let found = async || {
        let symbols = lsp.workspace_symbols("formatMoney", Default::default()).await.map_err(|e| e.to_string())?;
        let names: Vec<_> = symbols.iter().map(|s| s.name.as_str()).collect();
        names.iter().any(|name| name.starts_with("formatMoney")).then_some(()).ok_or(format!("only {names:?}"))
    };
    smoke.retry("symbols", smoke.warm_up, &found).await;
    lsp.did_close(doc);
    lsp.stop_idle_servers(Duration::ZERO).await;
    let running =
        || lsp.servers().iter().any(|s| s.name == "vtsls" && s.status == ide_core::event::ServerStatus::Ready);
    assert!(!running());
    let started = Instant::now();
    found().await.unwrap_or_else(|e| smoke.fail("symbols after the stop", e));
    eprintln!("symbols again in {:?}", started.elapsed());
    assert!(running());
    smoke.shutdown().await;
}

/// Renaming a property breaks an assignment from a type that keeps the old name; the error that was
/// there before is not reported.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs vtsls"]
async fn typescript_rename_check() {
    const FILES: &[(&str, &str)] = &[
        ("src/owner.ts", "export interface Owner {\n  telephone: string;\n}\n"),
        (
            "src/owners.ts",
            "import type { Owner } from \"./owner.ts\";\n\nconst stored: Record<\"telephone\", string> = JSON.parse(\"{}\");\n\
             export const owner: Owner = stored;\nexport const typo = owner.telephon;\nexport const number = owner.telephone;\n",
        ),
    ];
    let smoke = Smoke::open("typescript", "ts-app", FILES, Duration::from_secs(120)).await;
    let smoke = smoke.named("typescript_rename_check");
    let rename = async |symbol: At, to: &str| {
        let (doc, pos) = smoke.locate(symbol).await;
        let renamed = smoke
            .retry("rename", smoke.warm_up, || async {
                let renamed = ops::lsp::lsp_rename(&smoke.host, WINDOW, RequestId(5), doc, pos, to.into()).await;
                renamed
                    .map_err(|e| e.to_string())
                    .and_then(|r| (r.edit.files.len() == 2).then_some(r).ok_or("one file".into()))
            })
            .await;
        let baseline = ops::lsp::lsp_rename_baseline(&smoke.host, WINDOW, doc, renamed.edit.clone()).await.unwrap();
        ops::lsp::apply_workspace_edit(&smoke.host, WINDOW, renamed.edit).await.unwrap();
        let started = Instant::now();
        let check = ops::lsp::lsp_rename_check(&smoke.host, WINDOW, doc, baseline.token).await;
        eprintln!("checked in {:?}: {check:?}", started.elapsed());
        check.unwrap_or_else(|e| smoke.fail("rename check", e)).errors
    };
    let errors = rename(at("src/owner.ts", "telephone: string", "telephone"), "phone").await;
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(errors[0].path.ends_with("src/owners.ts") && errors[0].line == 3, "{errors:?}");
    // The server holds the renamed text again: the way back starts from it.
    let errors = rename(at("src/owner.ts", "phone: string", "phone"), "telephone").await;
    assert!(errors.is_empty(), "{errors:?}");
    smoke.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs vtsls"]
async fn typescript_external_change() {
    external_change("typescript", TYPESCRIPT, "typescript_external_change").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs jdtls and JDK 21"]
async fn java_restart() {
    restart_recovers("java", JAVA, "jdtls", "java_restart").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs jdtls and JDK 21"]
async fn java_external_change() {
    external_change("java", JAVA, "java_external_change").await;
}

const JAVA_MODULES: Modules = Modules {
    fixture: "java-multimodule",
    warm_up: Duration::from_secs(300),
    across_modules: (
        at("app/src/main/java/com/example/app/Main.java", "Greeter greeter = new Greeter();", "Greeter"),
        at("core/src/main/java/com/example/core/Greeter.java", "public class Greeter", "Greeter"),
    ),
    library: at("app/src/main/java/com/example/app/Main.java", "StringUtils.capitalize(\"world\")", "capitalize"),
    rename: (
        at("core/src/main/java/com/example/core/Greeter.java", "public String greet(String name)", "greet"),
        "welcome",
        &["core/src/main/java/com/example/core/Greeter.java", "app/src/main/java/com/example/app/Main.java"],
    ),
    build: ("mvn", &["-q", "-B", "compile"]),
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs jdtls, JDK 21 and Maven"]
async fn java_multimodule() {
    multimodule("java", JAVA_MODULES, "java_multimodule").await;
}

/// Two Maven builds without a common parent; the library is in no repository.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs jdtls, JDK 21 and Maven"]
async fn java_linked_builds() {
    let smoke = Smoke::open("java", "java-linked-builds", &[], Duration::from_secs(300)).await;
    let smoke = smoke.named("java_linked_builds");
    let app = "app-group/app-server/src/main/java/com/example/app/App.java";
    let library = "biz-project/module-biz/src/main/java/com/example/biz/BomMaterials.java";
    smoke
        .definition(
            at(app, "new BomMaterials().describe", "describe"),
            at(library, "public String describe", "describe"),
        )
        .await;
    smoke.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs jdtls, JDK 21 and Maven"]
async fn java_overlapping_windows() {
    const CHILD: &str = "child";
    let smoke =
        Smoke::open("java", "java-multimodule", &[], Duration::from_secs(300)).await.named("java_overlapping_windows");
    let core = smoke.root.join("core");
    let file = core.join("src/main/java/com/example/core/Greeter.java");
    let class = core.join("target/classes/com/example/core/Greeter.class");
    let cancel = ide_core::CancellationToken::new();
    ops::doc::doc_open(&smoke.host, WINDOW, file.clone()).await.unwrap();
    let parent = smoke.host.project(WINDOW).unwrap();
    parent.lsp.wait_jdtls_imported(&file, tokio::time::Instant::now() + smoke.warm_up, &cancel).await.unwrap();
    assert_eq!(
        ops::java::java_build_workspace(&smoke.host, WINDOW, core.clone(), None).await.unwrap(),
        ide_lsp::jdtls::JavaBuildStatus::Succeeded
    );
    let written = std::fs::metadata(&class).unwrap().modified().unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;

    smoke.host.trust.decide(&core, true, false).unwrap();
    smoke.host.open_project(CHILD, &core).unwrap();
    ops::doc::doc_open(&smoke.host, CHILD, file.clone()).await.unwrap();
    let child = smoke.host.project(CHILD).unwrap();
    child.lsp.wait_jdtls_imported(&file, tokio::time::Instant::now() + smoke.warm_up, &cancel).await.unwrap();
    child.lsp.java_classpath(&core, false, &cancel).await.unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        std::fs::metadata(&class).unwrap().modified().unwrap(),
        written,
        "the child window rebuilt the same output"
    );
    eprintln!("Maven parent and child windows imported; no second automatic write to Greeter.class");

    let (a, b) = tokio::join!(
        ops::java::java_build_workspace(&smoke.host, WINDOW, core.clone(), None),
        ops::java::java_build_workspace(&smoke.host, CHILD, core.clone(), None),
    );
    assert_eq!(a.unwrap(), ide_lsp::jdtls::JavaBuildStatus::Succeeded);
    assert_eq!(b.unwrap(), ide_lsp::jdtls::JavaBuildStatus::Succeeded);
    eprintln!("both explicit builds succeeded without competing automatic writers");
    smoke.host.close_project(CHILD);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs kotlin-lsp, a JDK and Gradle"]
async fn kotlin_restart() {
    restart_recovers("kotlin", KOTLIN, "kotlin-lsp", "kotlin_restart").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs kotlin-lsp, a JDK and Gradle"]
async fn kotlin_external_change() {
    external_change("kotlin", KOTLIN, "kotlin_external_change").await;
}

const KOTLIN_MODULES: Modules = Modules {
    fixture: "kotlin-gradle-multi",
    warm_up: Duration::from_secs(480),
    across_modules: (
        at("app/src/main/kotlin/com/example/app/Main.kt", "val greeter = Greeter()", "Greeter"),
        at("lib/src/main/kotlin/com/example/lib/Greeter.kt", "class Greeter {", "Greeter"),
    ),
    library: at("app/src/main/kotlin/com/example/app/Main.kt", "StringUtils.capitalize(\"world\")", "capitalize"),
    rename: (
        at("lib/src/main/kotlin/com/example/lib/Greeter.kt", "fun greet(name: String)", "greet"),
        "welcome",
        &["lib/src/main/kotlin/com/example/lib/Greeter.kt", "app/src/main/kotlin/com/example/app/Main.kt"],
    ),
    build: ("gradle", &["--no-daemon", "-q", "compileKotlin"]),
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "language smoke: needs kotlin-lsp, a JDK and Gradle"]
async fn kotlin_multimodule() {
    multimodule("kotlin", KOTLIN_MODULES, "kotlin_multimodule").await;
}
