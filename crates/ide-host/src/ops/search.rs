use super::Channel;
use crate::Host;
use ide_command::command;
use ide_core::{IdeResult, RequestId};
use ide_search::{FileMatches, ProjectFileSet, SearchQuery, SearchSummary};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::Path;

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

/// Comments and string literals of `text`, for the search context of Find and Replace in Files.
pub(crate) fn literals_of(
    project: &crate::project::Project,
    syntax: &ide_language::Syntax,
    path: &Path,
    text: &str,
) -> Option<Vec<ide_search::LiteralRange>> {
    let language = project.languages.detect(path, text.lines().next());
    Some(syntax.literals(&language, text)?.into_iter().map(literal_range).collect())
}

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
    let cancel = host.begin_request(request);
    let events = on_event.clone();
    let syntax = host.syntax();
    let summary = host
        .blocking(move || {
            if !query.include_excluded {
                query.exclude.extend(project.search_excludes_for(&project.root, &query.scope));
            }
            search_project(&project, &syntax, &query, &cancel, &|file| {
                let _ = events.send(SearchEvent::File { file });
            })
        })
        .await;
    host.end_request(request);
    let _ = on_event.send(SearchEvent::Done { summary: summary? });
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
    let roots = project.roots();
    let set = match query.scope {
        ide_search::SearchScope::FileSet { set } => Some(set),
        _ => None,
    };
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
        Some(ProjectFileSet::Production) => !roots.is_test(rel),
        Some(ProjectFileSet::Test) => roots.is_test(rel),
        _ => true,
    };
    let literals = |path: &Path, text: &str| literals_of(project, syntax, path, text);
    // Search's UTF-8 fast path does not need to resolve the configured encoding.
    let fallback = |path: &Path| project.documents.configured_encoding_for(path);
    let mut total = SearchSummary::default();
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
        let summary = ide_search::search_in_context(
            dir,
            &remaining,
            Some(&filter),
            Some(&literals),
            ide_search::TextSource { overlay: &|p| project.documents.search_text_of(p), fallback: &fallback },
            cancel,
            &|mut file| {
                if let Some(prefix) = &prefix {
                    file.rel_path = format!("{prefix}/{}", file.rel_path);
                }
                emit(file);
            },
        )?;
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
    fn masks_follow_the_root_they_search() {
        let masks = vec![".wt/a/src/**, src/**".into(), "*.rs".into(), "!.wt/a/out/**".into(), "**/build/**".into()];
        assert_eq!(super::rebase_masks(&masks, ".wt/a"), ["src/**", "*.rs", "!out/**", "**/build/**"]);
        assert_eq!(super::rebase_masks(&["src/**".into()], ".wt/a"), Vec::<String>::new());
        // An excluded file is a path from the root: it follows the root, never a name anywhere.
        let files = vec!["/package-lock.json".into(), "/.wt/a/package-lock.json".into(), "/.wt/a/gen/x.json".into()];
        assert_eq!(super::rebase_masks(&files, ".wt/a"), ["/package-lock.json", "/gen/x.json"]);
    }
}

pub mod commands;
pub use commands::*;

ide_command::domain!(search: search_start);
