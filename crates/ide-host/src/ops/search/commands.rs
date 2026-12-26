use crate::Host;
use crate::ops::Channel;
use ide_command::command;
use ide_core::{IdeResult, Pos, RequestId, TextEdit};
use ide_search::{LineMatch, ReplaceEvent, ReplaceHost, ReplacePreview, ReplaceTarget, SearchQuery};
use ide_workspace::Documents;
use std::path::{Path, PathBuf};

struct DocumentsHost<'a>(&'a Documents, &'a super::library_search::ReadOnlyLibraries);

impl ReplaceHost for DocumentsHost<'_> {
    fn edit_file(
        &self,
        path: &Path,
        compute: &mut dyn FnMut(&str) -> IdeResult<Vec<TextEdit>>,
        applied: &mut Vec<TextEdit>,
    ) -> IdeResult<bool> {
        if self.1.contains(path) {
            return Err(ide_core::IdeError::invalid("library search results are read-only"));
        }
        let docs = self.0;
        let (doc, transient) = match docs.by_path(path) {
            Some(doc) => (doc, false),
            None => (docs.open(path)?.id, true),
        };
        // A buffer without unsaved changes (open only for the search preview, or a clean
        // tab) is saved like a closed file; one the user is editing is left unsaved.
        let save = transient || !docs.is_dirty(doc)?;
        let result = (|| {
            // Recompute if the user typed between reading the text and applying.
            for _ in 0..3 {
                let snap = docs.text_snapshot(doc)?;
                let edits = compute(&snap.text)?;
                if edits.is_empty() {
                    return Ok(false);
                }
                if docs.apply_edits_at(doc, snap.version, &edits)?.is_none() {
                    continue;
                }
                *applied = edits;
                // An open tab's file may have changed on disk before the watcher reported it:
                // autosave keeps that change and leaves the replacement unsaved. A file opened
                // just for this was read now.
                return if transient {
                    docs.save(doc)?;
                    Ok(false)
                } else {
                    Ok(save && !docs.autosave(doc)?)
                };
            }
            Err(ide_core::IdeError::unavailable("the file kept changing during Replace"))
        })();
        if transient {
            docs.close(doc);
        }
        if result.is_err() && !applied.is_empty() && docs.by_path(path) != Some(doc) {
            applied.clear();
        }
        result
    }
}

/// Replace in Files. Runs off the command thread; progress streams through
/// `on_event` and ends with `Done`. Cancel with `cancel_request(request)`.
///
/// Edits go through the document layer as one patch per file, so open editors
/// update live and undo the whole file's replacements in one step. Unsaved
/// editor buffers are replaced in place and left unsaved; other open documents
/// are saved unless the file changed on disk meanwhile (then the replacement stays
/// unsaved, as autosave does), and files that were not open are opened
/// transiently, saved and closed.
///
/// With `all_in_scope` (Replace All after the search hit its match limit) the
/// scope is searched again without the limit and every match in it is replaced,
/// as IDEA does: `targets` then only carry the `skip` positions of their files.
/// A target's `found` results are compared with the text about to be edited: a match that is no
/// longer where the search found it is skipped, not whatever is there now replaced.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn replace_in_files(
    host: &Host,
    window: &str,
    request: RequestId,
    mut query: SearchQuery,
    replacement: String,
    preserve_case: bool,
    targets: Vec<ReplaceTarget>,
    all_in_scope: bool,
    on_event: Channel<ReplaceEvent>,
) -> IdeResult<()> {
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let events = on_event.clone();
    let syntax = host.syntax();
    let roots = host.mcp_reports.library_snapshot(host.owner_window(window), &project).unwrap_or_default();
    // Replace All reruns the query past the visible cap, but never expands into
    // dependency roots. Individual targets are independently checked by DocumentsHost.
    if matches!(query.scope, ide_search::SearchScope::ProjectAndLibraries) {
        query.scope = ide_search::SearchScope::Project;
    }
    let summary = tokio::task::spawn_blocking(move || {
        let roots = super::library_search::ReadOnlyLibraries::new(&roots);
        let targets = if all_in_scope {
            let mut targets = scope_targets(&project, &syntax, &query, targets, &cancel)?;
            targets.retain(|t| !roots.contains(&t.path.0));
            targets
        } else {
            targets
        };
        let host = DocumentsHost(&project.documents, &roots);
        let literals = |path: &Path, text: &str| super::literals_of(&project, &syntax, path, text);
        ide_search::replace_files_in_context(
            &host,
            &query,
            &replacement,
            preserve_case,
            &targets,
            Some(&literals),
            &|path| closed_matches(&project, &syntax, &query, path, &cancel),
            &cancel,
            &|e| {
                let _ = events.send(e);
            },
        )
    })
    .await
    .map_err(|e| ide_core::IdeError::internal(e.to_string()));
    host.end_request(request);
    let summary = summary??;
    let _ = on_event.send(ReplaceEvent::Done { summary });
    Ok(())
}

/// What the search reports in `path` as a closed file: it reads the bytes on disk, the text of a
/// document only once that is open (the preview of the results opens it). Nothing with unsaved
/// changes, which the bytes don't have.
fn closed_matches(
    project: &crate::project::Project,
    syntax: &ide_language::Syntax,
    query: &SearchQuery,
    path: &Path,
    cancel: &ide_core::CancellationToken,
) -> Vec<LineMatch> {
    let docs = &project.documents;
    if docs.by_path(path).is_some_and(|doc| docs.is_dirty(doc).unwrap_or(true)) {
        return Vec::new();
    }
    let query = SearchQuery {
        scope: ide_search::SearchScope::Files { paths: vec![path.into()] },
        include: Vec::new(),
        exclude: Vec::new(),
        include_excluded: true,
        max_matches: u32::MAX,
        ..query.clone()
    };
    let literals = |path: &Path, text: &str| super::literals_of(project, syntax, path, text);
    let fallback = |path: &Path| docs.configured_encoding_for(path);
    let text = ide_search::TextSource { overlay: &|_| None, fallback: &fallback };
    let found = std::sync::Mutex::new(Vec::new());
    let on_file = |file: ide_search::FileMatches| *found.lock().unwrap() = file.matches;
    match ide_search::search_in_context(&project.root, &query, None, Some(&literals), text, cancel, &on_file) {
        Ok(_) => found.into_inner().unwrap(),
        Err(_) => Vec::new(),
    }
}

/// Every file of `query`'s scope with a match (no match limit), sorted, each
/// keeping the `skip` positions `listed` gives it. A file found under two names
/// (a content root that is a symlink) is there once, or it would be edited twice.
fn scope_targets(
    project: &crate::project::Project,
    syntax: &ide_language::Syntax,
    query: &SearchQuery,
    listed: Vec<ReplaceTarget>,
    cancel: &ide_core::CancellationToken,
) -> IdeResult<Vec<ReplaceTarget>> {
    let mut query = query.clone();
    query.max_matches = u32::MAX;
    query.exclude.extend(project.search_excludes_for(&project.root, &query.scope));
    let found = std::sync::Mutex::new(Vec::new());
    super::search_project(project, syntax, &query, cancel, &|file| found.lock().unwrap().push(file.path))?;
    let real = |path: &Path| ide_core::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let mut skip = std::collections::HashMap::<PathBuf, Vec<Pos>>::new();
    for target in listed {
        skip.entry(real(&target.path.0)).or_default().extend(target.skip.unwrap_or_default());
    }
    let mut paths = found.into_inner().unwrap();
    paths.sort();
    let mut seen = std::collections::HashSet::new();
    Ok(paths
        .into_iter()
        .filter_map(|path| {
            let file = real(&path.0);
            let skip = skip.remove(&file);
            seen.insert(file).then_some(ReplaceTarget { path, only: None, skip, found: None })
        })
        .collect())
}

/// Before / after text of `path` for Replace › Preview (unsaved buffer included). `only` and
/// `found` as in [`ReplaceTarget`], so it shows what Replace would do.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn replace_preview(
    host: &Host,
    window: &str,
    query: SearchQuery,
    replacement: String,
    preserve_case: bool,
    path: PathBuf,
    only: Option<Vec<Pos>>,
    found: Option<Vec<LineMatch>>,
) -> IdeResult<ReplacePreview> {
    let project = host.project(window)?;
    let roots = host.mcp_reports.library_snapshot(host.owner_window(window), &project).unwrap_or_default();
    let syntax = host.syntax();
    tokio::task::spawn_blocking(move || {
        if super::library_search::read_only(&roots, &path) {
            return Err(ide_core::IdeError::invalid("library search results are read-only"));
        }
        let text = project.text_of(&path)?;
        let only = match (only, found) {
            (Some(only), Some(found)) => {
                let literals = (query.context != ide_search::SearchContext::Any)
                    .then(|| super::literals_of(&project, &syntax, &path, &text).unwrap_or_default());
                let closed = || closed_matches(&project, &syntax, &query, &path, &Default::default());
                Some(ide_search::still_found(&text, &query, literals.as_deref(), &only, &found, &closed)?.0)
            }
            (only, _) => only,
        };
        ide_search::preview(&text, &query, &replacement, preserve_case, only.as_deref())
    })
    .await
    .map_err(|e| ide_core::IdeError::internal(e.to_string()))?
}

/// Validates a query (e.g. regex syntax), and what Replace would insert, while the user types.
#[command(trust = always)]
pub fn search_validate(query: SearchQuery, replacement: Option<String>) -> IdeResult<()> {
    ide_search::validate_query(&query)?;
    replacement.map_or(Ok(()), |r| ide_search::validate_replacement(&query, &r))
}

ide_command::domain!(search_commands: replace_in_files, replace_preview, search_validate);
