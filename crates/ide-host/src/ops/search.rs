use super::Channel;
use crate::Host;
use ide_command::command;
use ide_core::{IdeResult, LanguageId, RequestId};
use ide_index::FilesMatch;
use ide_search::{FileMask, FileMatches, ProjectFileSet, SearchPriority, SearchQuery, SearchSummary, SearchedDoc};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock};

pub(crate) mod library_search;

/// Built-in language IDs for data, serialized assets, documentation, config, and logs.
/// Files of these languages remain fully searchable after source-code files stream.
const NON_CODE_LANGUAGES: &[&str] = &[
    "asciidoc",
    "diff",
    "dotenv",
    "gitattributes",
    "godot-resource",
    "ignore",
    "ini",
    "json",
    "jsonc",
    "latex",
    "log",
    "markdown",
    "mdx",
    "plaintext",
    "properties",
    "restructuredtext",
    "strings",
    "textproto",
    "toml",
    "typst",
    "unity-yaml",
    "xml",
    "xcconfig",
    "yaml",
];

/// Classifies source-code filenames using [`ide_language::NameClassifier`] (respecting user
/// File Types and plugin languages without cloning definitions).
struct CodeFileClassifier(ide_language::NameClassifier);

impl CodeFileClassifier {
    fn new(registry: &ide_language::LanguageRegistry) -> Self {
        Self(registry.name_classifier())
    }

    fn matches_name(&self, name: &str) -> bool {
        self.0.detect_name(name).is_some_and(|id| !NON_CODE_LANGUAGES.contains(&id.as_str()))
    }

    fn matches_path(&self, path: &Path) -> bool {
        path.file_name().and_then(|n| n.to_str()).is_some_and(|n| self.matches_name(n))
    }
}

/// Prefix check that matches filesystem case-insensitivity on Windows and macOS.
fn path_starts_with(path: &Path, base: &Path) -> bool {
    if path.starts_with(base) {
        return true;
    }
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let mut p = path.components();
        for bc in base.components() {
            let Some(pc) = p.next() else { return false };
            if pc == bc {
                continue;
            }
            let same_kind = matches!(
                (pc, bc),
                (Component::Normal(_), Component::Normal(_)) | (Component::Prefix(_), Component::Prefix(_))
            );
            if !same_kind {
                return false;
            }
            let (Some(a), Some(b)) = (pc.as_os_str().to_str(), bc.as_os_str().to_str()) else {
                return false;
            };
            if !a.eq_ignore_ascii_case(b) && a.to_lowercase() != b.to_lowercase() {
                return false;
            }
        }
        true
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = Component::CurDir;
        false
    }
}

#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SearchEvent {
    File { file: FileMatches },
    Done { summary: SearchSummary },
}

pub fn literal_range(l: ide_language::Literal) -> ide_search::LiteralRange {
    let kind = match l.kind {
        ide_language::LiteralKind::Comment => ide_search::LiteralKind::Comment,
        ide_language::LiteralKind::String => ide_search::LiteralKind::String,
    };
    ide_search::LiteralRange { start: l.start, end: l.end, kind }
}

/// What an entry of [`LITERALS`] is keyed by: language, content hash and length.
type LiteralsKey = (LanguageId, blake3::Hash, usize);

/// Entries [`LITERALS`] keeps before it is cleared.
const LITERALS_CAPACITY: usize = 64;

/// Literals of files already parsed, keyed by language and content, so repeated searches of an
/// unchanged file (search context changes, Replace preview) skip the tree-sitter parse.
static LITERALS: LazyLock<Mutex<HashMap<LiteralsKey, Arc<Vec<ide_search::LiteralRange>>>>> =
    LazyLock::new(Default::default);

/// Comments and string literals of `text`, for the search context of Find and Replace in Files.
pub(crate) fn literals_of(
    project: &crate::project::Project,
    syntax: &ide_language::Syntax,
    path: &Path,
    text: &str,
) -> Option<Vec<ide_search::LiteralRange>> {
    let language = project.languages.detect(path, text.lines().next());
    let key = (language.clone(), blake3::hash(text.as_bytes()), text.len());
    let cached = LITERALS.lock().get(&key).cloned();
    if let Some(found) = cached {
        return Some(found.as_ref().clone());
    }
    let found: Arc<Vec<ide_search::LiteralRange>> =
        Arc::new(syntax.literals(&language, text)?.into_iter().map(literal_range).collect());
    {
        let mut cache = LITERALS.lock();
        if cache.len() >= LITERALS_CAPACITY {
            cache.clear();
        }
        cache.insert(key, Arc::clone(&found));
    }
    Some(found.as_ref().clone())
}

/// Finding what a search leaves out longer than this is logged: nothing shows meanwhile.
const SLOW_SETUP: std::time::Duration = std::time::Duration::from_millis(500);

/// Find in Files. Results stream through `on_event`; ends with `Done`.
/// Cancel with `cancel_request(request)`.
#[command(trust = always)]
pub async fn search_start(
    host: &Host,
    window: &str,
    request: RequestId,
    mut query: SearchQuery,
    on_event: Channel<SearchEvent>,
) -> IdeResult<()> {
    let project = host.project(window)?;
    let cancel = host.begin_project_read_request(window, request);
    let syntax = host.syntax();
    let requested_libraries = matches!(query.scope, ide_search::SearchScope::ProjectAndLibraries);
    let expanded = requested_libraries && project.is_trusted();
    let library_query = expanded.then(|| query.clone());
    // Only the project's emitted paths are needed to avoid a duplicate hit in
    // a declared library folder that is also covered by the project walk.
    let seen = Arc::new(Mutex::new(HashSet::new()));
    let result = async {
        let (p, s, c, events, found) =
            (project.clone(), syntax.clone(), cancel.clone(), on_event.clone(), seen.clone());
        let mut summary = host
            .blocking(move || {
                let started = std::time::Instant::now();
                if !query.include_excluded {
                    query.exclude.extend(p.search_excludes_for(&p.root, &query.scope));
                }
                let elapsed = started.elapsed();
                if elapsed > SLOW_SETUP {
                    tracing::info!(ms = elapsed.as_millis() as u64, "find in files: slow to find the excluded folders");
                }
                search_project(&p, &s, &query, &c, &|file| {
                    if expanded {
                        found.lock().insert(file.path.0.clone());
                    }
                    if !c.is_cancelled() {
                        let _ = events.send(SearchEvent::File { file });
                    }
                })
            })
            .await?;
        if let Some(mut query) = library_query
            && !query.pattern.is_empty()
            && !summary.limit_hit
            && !cancel.is_cancelled()
        {
            match super::sdk::search_library_roots(host, window, &project, &cancel).await {
                Ok(mut roots) if !cancel.is_cancelled() && project.is_trusted() => {
                    let max = if query.max_matches == 0 { 10_000 } else { query.max_matches };
                    query.max_matches = max.saturating_sub(summary.matches);
                    if query.max_matches != 0 {
                        let events = on_event.clone();
                        let c = cancel.clone();
                        let seen = std::mem::take(&mut *seen.lock());
                        let added = host
                            .blocking(move || {
                                library_search::include_attached_sources(
                                    &mut roots,
                                    &project.lsp.java_source_attachments(),
                                );
                                let literals = |path: &Path, text: &str| literals_of(&project, &syntax, path, text);
                                let decode =
                                    |path: &Path, bytes: &[u8]| project.documents.decode_search_bytes(path, bytes);
                                library_search::search(&roots, &query, Some(&literals), &decode, &c, seen, &|file| {
                                    if !c.is_cancelled() {
                                        let _ = events.send(SearchEvent::File { file });
                                    }
                                })
                            })
                            .await?;
                        summary.files = summary.files.saturating_add(added.files);
                        summary.matches = summary.matches.saturating_add(added.matches);
                        summary.elapsed_ms = summary.elapsed_ms.saturating_add(added.elapsed_ms);
                        summary.limit_hit |= added.limit_hit || summary.matches >= max;
                        summary.library_limit_hit |= added.library_limit_hit;
                        summary.cancelled |= added.cancelled;
                    }
                }
                // A failed discovery is an unavailable library pass, never a claim of completeness.
                Err(_) if !cancel.is_cancelled() => summary.library_limit_hit = true,
                _ => {}
            }
        }
        summary.cancelled |= cancel.is_cancelled();
        summary.library_limit_hit |= requested_libraries && !expanded && !summary.cancelled;
        Ok::<_, ide_core::IdeError>(summary)
    }
    .await;
    host.end_request(request);
    let _ = on_event.send(SearchEvent::Done { summary: result? });
    Ok(())
}

/// Shared Find in Files engine: project excludes are added by the caller.
pub(crate) fn search_project(
    project: &crate::project::Project,
    syntax: &ide_language::Syntax,
    query: &SearchQuery,
    cancel: &ide_core::CancellationToken,
    emit: &(dyn Fn(FileMatches) + Sync),
) -> IdeResult<SearchSummary> {
    let root = &project.root;
    let set = match query.scope {
        ide_search::SearchScope::FileSet { set } => Some(set),
        _ => None,
    };
    let roots = matches!(set, Some(ProjectFileSet::Production | ProjectFileSet::Test)).then(|| project.roots());
    let workspace = ide_workspace::workspace::Workspace::load(root)?.is_some_and(|w| w.is_container(root));
    // A directory inside a content root is searched from that root, so that the project's
    // exclusions (a `.*` name) meet the paths there as in a whole-project search.
    let within = match &query.scope {
        ide_search::SearchScope::Directory { path } => {
            project.content_roots().into_iter().filter(|r| path.0.starts_with(r)).max_by_key(|r| r.components().count())
        }
        _ => None,
    };
    let include_root = within.is_none()
        && (!workspace
            || matches!(
                query.scope,
                ide_search::SearchScope::Directory { .. } | ide_search::SearchScope::Files { .. }
            ));
    let content_roots: Vec<std::path::PathBuf> = match query.scope {
        ide_search::SearchScope::Project
        | ide_search::SearchScope::ProjectAndLibraries
        | ide_search::SearchScope::FileSet { .. }
        | ide_search::SearchScope::Pattern { .. } => project
            .content_roots()
            .into_iter()
            // Kept out of the root's walk only by its ignore rules, which this search does not apply.
            .filter(|r| !(query.include_excluded && include_root && r.starts_with(root)))
            .collect(),
        _ => within.into_iter().collect(),
    };
    let filter = |rel: &str| match set {
        Some(ProjectFileSet::Production) => !roots.as_ref().is_some_and(|r| r.is_test(rel)),
        Some(ProjectFileSet::Test) => roots.as_ref().is_some_and(|r| r.is_test(rel)),
        _ => true,
    };
    let literals = |path: &Path, text: &str| literals_of(project, syntax, path, text);
    // Search's UTF-8 fast path does not need to resolve the configured encoding.
    let fallback = |path: &Path| project.documents.configured_encoding_for(path);
    let read = Mutex::new(HashMap::<PathBuf, SearchedDoc>::new());
    let overlay = |path: &Path| {
        let (text, doc) = project.documents.search_text_at(path)?;
        if let Some((id, version)) = doc {
            read.lock().insert(path.to_path_buf(), SearchedDoc { id, version });
        }
        Some(text)
    };
    let prioritize = !matches!(query.scope, ide_search::SearchScope::Files { .. });
    let code_files = prioritize.then(|| CodeFileClassifier::new(&project.languages));
    let open_files: Vec<PathBuf> = if prioritize {
        project
            .documents
            .open_documents()
            .into_iter()
            .filter_map(|doc| project.documents.identity(doc).ok().map(|(path, _)| path))
            .filter(|path| {
                !ide_vfs::is_archive_path(path) && !path.to_str().is_some_and(ide_core::text::is_virtual_uri)
            })
            .collect()
    } else {
        Vec::new()
    };
    let index_scanning = prioritize && project.index.status().scan.is_some();
    let mut total = SearchSummary::default();
    // An open document may be spelled in another case than its file on disk.
    let spelled: HashMap<&Path, PathBuf> = open_files
        .iter()
        .filter(|_| cfg!(any(windows, target_os = "macos")) && !content_roots.is_empty())
        .filter_map(|path| Some((path.as_path(), ide_core::canonicalize(path).ok()?)))
        .filter(|(path, real)| real != path && path_starts_with(real, path))
        .collect();
    // Files with a match: a content root can lie in another one.
    let mut found = HashSet::<PathBuf>::new();
    for dir in std::iter::once(root).filter(|_| include_root).chain(&content_roots) {
        let mut remaining = query.clone();
        let prefix = (dir != root).then(|| content_root_prefix(root, dir, workspace));
        if let Some(prefix) = &prefix {
            remaining.include = rebase_masks(&query.include, prefix);
            remaining.exclude = rebase_masks(&query.exclude, prefix);
            // An attached project's own excluded folders: the project's were rebased away.
            if !query.include_excluded && project.member_excludes.read().contains_key(dir) {
                remaining.exclude.extend(project.search_excludes_for(dir, &query.scope));
            }
            // Only paths elsewhere were asked for.
            if remaining.include.is_empty() && !query.include.is_empty() {
                continue;
            }
        }
        let max = if query.max_matches == 0 { 10_000 } else { query.max_matches };
        remaining.max_matches = max.saturating_sub(total.matches).max(1);

        let scope_dir = match &remaining.scope {
            ide_search::SearchScope::Directory { path } => dir.join(&path.0),
            _ => dir.to_path_buf(),
        };
        let nested_roots: Vec<PathBuf> =
            content_roots.iter().filter(|r| *r != dir && r.starts_with(dir)).cloned().collect();
        let dir_open_files: Vec<PathBuf> = if prioritize {
            open_files
                .iter()
                .filter(|p| path_starts_with(p, &scope_dir) && !nested_roots.iter().any(|nr| path_starts_with(p, nr)))
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        let has_include = FileMask::has_include_entries(&remaining.include, &remaining.exclude);
        let indexed_files: Vec<PathBuf> = if let Some(classifier) = &code_files
            && !remaining.pattern.is_empty()
            && !remaining.include_excluded
            && !has_include
            && !(matches!(remaining.scope, ide_search::SearchScope::Directory { .. })
                && ide_index::walk_skips(dir, &scope_dir))
        {
            let nested_rels: Vec<&Path> =
                nested_roots.iter().filter_map(|nr| nr.strip_prefix(&scope_dir).ok()).collect();
            match project.index.files_matching_until(
                &scope_dir,
                |name| classifier.matches_name(name),
                |rel| !nested_rels.iter().any(|nr| rel.starts_with(nr)),
                usize::MAX,
                &|| cancel.is_cancelled(),
            ) {
                FilesMatch::Found(paths) => paths,
                FilesMatch::Empty | FilesMatch::Interrupted => Vec::new(),
            }
        } else {
            Vec::new()
        };
        let is_code = |path: &Path| code_files.as_ref().is_some_and(|c| c.matches_path(path));
        // Defer non-code files during the walk only when not searching excluded trees and when
        // the pre-discovered index list is absent or still being populated.
        let defer_non_priority =
            (!remaining.include_excluded && !has_include && (indexed_files.is_empty() || index_scanning))
                .then_some(&is_code as &(dyn Fn(&Path) -> bool + Sync));
        let priority = prioritize.then_some(SearchPriority {
            open_files: &dir_open_files,
            indexed_priority_files: &indexed_files,
            defer_non_priority,
            nested_roots: &nested_roots,
            project_root: Some(ide_index::ignore_boundary(root, !workspace, dir)),
        });

        let filter =
            |rel: &str, path: &Path| filter(rel) && !found.contains(spelled.get(path).map_or(path, PathBuf::as_path));
        let found_here = Mutex::new(Vec::new());
        let summary = ide_search::search_prioritized(
            dir,
            &remaining,
            Some(&filter),
            Some(&literals),
            ide_search::TextSource { overlay: &overlay, fallback: &fallback },
            priority,
            cancel,
            &|mut file| {
                if let Some(prefix) = &prefix {
                    file.rel_path = format!("{prefix}/{}", file.rel_path);
                }
                file.doc = read.lock().remove(&*file.path);
                if !content_roots.is_empty() {
                    found_here.lock().push(spelled.get(&*file.path).unwrap_or(&file.path.0).clone());
                }
                emit(file);
            },
        )?;
        found.extend(found_here.into_inner());
        total.files += summary.files;
        total.matches += summary.matches;
        total.elapsed_ms += summary.elapsed_ms;
        total.limit_hit |= summary.limit_hit || total.matches >= max;
        total.cancelled |= summary.cancelled;
        if total.limit_hit || total.cancelled {
            break;
        }
    }
    Ok(total)
}

/// What the files of the content root `dir` are shown below in a search of the project at
/// `root`: its folder name, or its path for one inside the project (one its walk skips), unless
/// the project is a `workspace` that only groups others.
fn content_root_prefix(root: &Path, dir: &Path, workspace: bool) -> String {
    match dir.strip_prefix(root) {
        Ok(rel) if !workspace => rel.to_string_lossy().replace('\\', "/"),
        _ => dir.file_name().unwrap_or_default().to_string_lossy().into_owned(),
    }
}

/// [`content_root_prefix`] of the project at `dir` attached to the one at `root`.
pub(crate) fn shown_as(root: &Path, dir: &Path) -> String {
    let workspace =
        ide_workspace::workspace::Workspace::load(root).ok().flatten().is_some_and(|w| w.is_container(root));
    content_root_prefix(root, dir, workspace)
}

/// Project-relative `masks` (each a comma-separated list) for a search from the content root
/// shown as `prefix`: paths below it lose the prefix, other paths can match nothing there and
/// are dropped, names and `**/` patterns (`*.rs`, `**/build/**`) stay as they are.
pub(crate) fn rebase_masks(masks: &[String], prefix: &str) -> Vec<String> {
    let prefix = format!("{}/", prefix.trim_end_matches('/'));
    masks
        .iter()
        .filter_map(|group| {
            let kept: Vec<String> = group
                .split(',')
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .filter_map(|mask| {
                    let (negated, body) = mask.strip_prefix('!').map_or(("", mask), |b| ("!", b.trim()));
                    let body = body.trim_start_matches("./");
                    // `/name` is a path from the root (an excluded file there), not a name anywhere.
                    let anchored = body.starts_with('/');
                    let body = body.trim_start_matches('/');
                    if !anchored && (!body.contains('/') || body.starts_with("**/")) {
                        return Some(mask.to_owned());
                    }
                    let anchor = if anchored { "/" } else { "" };
                    body.strip_prefix(&prefix).map(|rest| format!("{negated}{anchor}{rest}"))
                })
                .collect();
            (!kept.is_empty()).then(|| kept.join(","))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn search_leaves_unread_the_texts_the_parser_does_not_take() {
        assert_eq!(ide_search::MAX_LITERALS_TEXT_BYTES, ide_language::MAX_PARSE_BYTES);
    }

    #[test]
    fn code_file_classifier_separates_code_from_data_and_assets() {
        let registry = ide_language::LanguageRegistry::load(None).unwrap();
        let classifier = super::CodeFileClassifier::new(&registry);
        for name in [
            "Player.cs",
            "PLAYER.CS",
            "main.rs",
            "app.ts",
            "App.tsx",
            "Main.kt",
            "script.py",
            "Lit.shader",
            "Common.hlsl",
            "Makefile",
            "Dockerfile",
            "Dockerfile.prod",
            "CMakeLists.txt",
        ] {
            assert!(classifier.matches_name(name), "expected code file: {name}");
        }
        for name in [
            "locale.json",
            "config.xml",
            "ci.yaml",
            "Cargo.toml",
            "README.md",
            "notes.txt",
            "app.log",
            "Player.cs.meta",
            "Enemy.prefab",
            "Data.asset",
            "Mat.mat",
            "Main.unity",
            "Level.tscn",
            "hero.png",
        ] {
            assert!(!classifier.matches_name(name), "expected non-code file: {name}");
        }

        // Respects user File Types and matches compound extensions without leaking their suffix.
        let mut types = ide_language::FileTypes::default();
        types.associations.insert(
            "rust".into(),
            ide_core::settings::FileTypeAssociation {
                patterns: vec!["*.mycode".into(), "*.schema.json".into()],
                ..Default::default()
            },
        );
        types.associations.insert(
            "csharp".into(),
            ide_core::settings::FileTypeAssociation { removed_patterns: vec!["*.cs".into()], ..Default::default() },
        );
        registry.set_file_types(types);
        let updated = super::CodeFileClassifier::new(&registry);
        assert!(updated.matches_name("foo.mycode"));
        assert!(updated.matches_name("api.schema.json"));
        assert!(!updated.matches_name("locale.json"), "compound extension must not classify plain .json as code");
        assert!(!updated.matches_name("Player.cs"), "removed user pattern must take effect");
    }

    #[test]
    fn masks_follow_the_root_they_search() {
        let masks = vec![".wt/a/src/**, src/**".into(), "*.rs".into(), "!.wt/a/out/**".into(), "**/build/**".into()];
        assert_eq!(super::rebase_masks(&masks, ".wt/a"), ["src/**", "*.rs", "!out/**", "**/build/**"]);
        assert_eq!(super::rebase_masks(&["src/**".into()], ".wt/a"), Vec::<String>::new());
        // An excluded file is a path from the root: it follows the root, never a name anywhere.
        let files = vec!["/package-lock.json".into(), "/.wt/a/package-lock.json".into(), "/.wt/a/gen/x.json".into()];
        assert_eq!(super::rebase_masks(&files, ".wt/a"), ["/package-lock.json", "/gen/x.json"]);
    }

    /// The literals cache is keyed by language and content: repeated lookups of an unchanged
    /// file agree, while edited text and other line endings are parsed anew.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn literals_cache_follows_the_file_content() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("lib.rs");
        let text = "// note\nfn f() -> &'static str { \"text\" }\n";
        std::fs::write(&path, text).unwrap();
        let host = crate::Host::new(crate::HostConfig::for_test(&base));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        let syntax = host.syntax();

        let first = super::literals_of(&project, &syntax, &path, text).unwrap();
        let ranges: Vec<_> = first.iter().map(|l| (l.kind, &text[l.start..l.end])).collect();
        assert_eq!(
            ranges,
            [(ide_search::LiteralKind::Comment, "// note"), (ide_search::LiteralKind::String, "\"text\"")]
        );
        assert_eq!(super::literals_of(&project, &syntax, &path, text).unwrap(), first);

        let edited = "// changed\nfn f() -> &'static str { \"new\" }\n";
        let changed = super::literals_of(&project, &syntax, &path, edited).unwrap();
        assert_eq!(changed.len(), 2);
        assert_eq!(&edited[changed[0].start..changed[0].end], "// changed");
        assert_eq!(&edited[changed[1].start..changed[1].end], "\"new\"");
        assert_ne!(changed, first);

        let crlf = "// note\r\nfn f() -> &'static str { \"text\" }\r\n";
        let wrapped = super::literals_of(&project, &syntax, &path, crlf).unwrap();
        assert_eq!(wrapped.len(), 2);
        // The Rust grammar's line comment swallows the `\r`, so the CRLF entry is a distinct parse.
        assert_eq!(&crlf[wrapped[0].start..wrapped[0].end], "// note\r");
        assert_eq!(&crlf[wrapped[1].start..wrapped[1].end], "\"text\"");
        assert_ne!(wrapped, first);

        host.close_project("main");
        host.shutdown().await;
    }
}

pub mod commands;
pub use commands::*;

ide_command::domain!(search: search_start);
