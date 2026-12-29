use super::PluginHost;
use crate::ops::blocking;
use ide_command::command;
use ide_core::{IdeError, IdeResult};
use ide_plugin::Invocation;
use std::{path::PathBuf, sync::Arc};
#[derive(serde::Serialize, specta::Type)]
pub struct NavigationFiles {
    pub paths: Vec<ide_core::IpcPath>,
    pub indexing: bool,
    pub extensions: Vec<String>,
    /// File names indexed whatever their extension, exact or with `*` / `?` (API 1.24).
    pub filenames: Vec<String>,
    /// In-scope files matching `extensions` or `filenames`; `paths` holds the first
    /// `MAX_NAVIGATION_FILES` of them by path.
    pub total: u32,
    pub truncated: bool,
}

/// Discovery offers at most this many files; larger projects get navigation
/// on the first ones instead of none. As many as one graph covers, so the
/// "covers N of M files" notice stays true.
const MAX_NAVIGATION_FILES: usize = super::navigation::MAX_FILES;
const MAX_INDEX_BATCH: usize = 128;

/// The first `limit` files by path that `in_scope` accepts, and how many it accepts in all.
/// Sorting keeps the covered files the same across index rebuilds.
fn first_in_scope(files: Vec<PathBuf>, in_scope: impl Fn(&PathBuf) -> bool, limit: usize) -> (Vec<PathBuf>, usize) {
    let mut files: Vec<_> = files.into_iter().filter(in_scope).collect();
    files.sort_unstable();
    let total = files.len();
    files.truncate(limit);
    (files, total)
}

#[command(trust = trusted)]
pub async fn plugin_navigation_files(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
) -> IdeResult<NavigationFiles> {
    // File discovery is separate from clicking: the UI schedules small background
    // batches after initial index completion and updates only changed files later.
    let plugins = plugins.clone();
    let project = host.project(window)?;
    blocking(move || {
        let indexed = plugins.navigation_files(&project.root);
        if indexed.is_empty() {
            return Ok(NavigationFiles {
                paths: vec![],
                indexing: false,
                extensions: vec![],
                filenames: vec![],
                total: 0,
                truncated: false,
            });
        }
        let indexing = project.index.status().indexing;
        let files = project.index.files_where(|path| indexed.matches(path), usize::MAX);
        // A project window group's members are project scope: their files are
        // in the group's index (the group root holds none of them).
        let members = crate::project::workspace_member_roots(&project.root);
        let in_scope = |p: &PathBuf| p.starts_with(&project.root) || members.iter().any(|m| p.starts_with(m));
        let (files, total) = first_in_scope(files, in_scope, MAX_NAVIGATION_FILES);
        Ok(NavigationFiles {
            truncated: total > files.len(),
            total: u32::try_from(total).unwrap_or(u32::MAX),
            paths: files.into_iter().map(Into::into).collect(),
            indexing,
            extensions: indexed.extensions,
            filenames: indexed.filenames,
        })
    })
    .await
}

#[command(trust = trusted)]
pub fn plugin_navigation_invalidate(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    paths: Option<Vec<PathBuf>>,
) -> IdeResult<()> {
    let project = host.project(window)?;
    plugins.invalidate_client_navigation(&project.root, Some(window), paths.as_deref());
    Ok(())
}

struct LoadedNavigationDoc {
    path: PathBuf,
    document: Option<ide_core::DocId>,
    version: Option<u32>,
    text: String,
    symbols: Vec<ide_language::SymbolTag>,
    scope: String,
}

#[command(trust = trusted)]
pub async fn plugin_navigation_index(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    paths: Vec<PathBuf>,
    request: ide_core::RequestId,
) -> IdeResult<()> {
    if paths.len() > MAX_INDEX_BATCH {
        return Err(IdeError::invalid("navigation batches are limited to 128 files"));
    }
    let plugins = plugins.clone();
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let client = window.to_owned();
    let result = blocking(move || {
        if !project.is_trusted() {
            return Err(IdeError::unavailable("project is not trusted"));
        }
        let indexed = plugins.navigation_files(&project.root);
        let project_roots = project.roots();
        // A project window group's members are project scope.
        let mut roots = vec![project.root.clone()];
        roots.extend(crate::project::workspace_member_roots(&project.root));

        let mut loaded_docs = Vec::with_capacity(paths.len());
        let mut evict_paths = Vec::new();
        for raw_path in paths {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let Ok(path) = ide_plugin::resolve_in_roots(&roots, &raw_path.to_string_lossy()) else {
                evict_paths.push(raw_path);
                continue;
            };
            if !indexed.matches(&path) {
                evict_paths.push(path);
                continue;
            }
            let document = project.documents.by_path(&path);
            let (text, version, language) = if let Some(id) = document {
                let Ok(snapshot) = project.documents.text_snapshot(id) else {
                    evict_paths.push(path);
                    continue;
                };
                if snapshot.large {
                    evict_paths.push(path);
                    continue;
                }
                (snapshot.text, Some(snapshot.version), snapshot.language)
            } else {
                let Ok(loaded) = project.documents.load_file_bounded(&path, super::navigation::MAX_DOCUMENT_BYTES)
                else {
                    evict_paths.push(path);
                    continue;
                };
                if loaded.binary || loaded.large {
                    evict_paths.push(path);
                    continue;
                }
                let text = loaded.text;
                let language = project.languages.detect(&path, text.lines().next());
                (text, None, language)
            };
            if text.len() > crate::plugins::navigation::MAX_DOCUMENT_BYTES {
                evict_paths.push(path);
                continue;
            }
            let symbols = project
                .index
                .symbols_for_text(&path, &text)
                .unwrap_or_else(|| project.syntax.syntax().tags(&language, &text));
            let scope = project_roots
                .roots
                .iter()
                .filter(|r| path.starts_with(project.root.join(&r.path)))
                .max_by_key(|r| r.path.len())
                .and_then(|r| r.detected_from.as_deref())
                .unwrap_or("")
                .to_owned();
            loaded_docs.push(LoadedNavigationDoc { path, document, version, text, symbols, scope });
        }

        if !evict_paths.is_empty() {
            plugins.invalidate_client_navigation(&project.root, Some(&client), Some(&evict_paths));
        }

        if !loaded_docs.is_empty() {
            let snapshots: Vec<_> = loaded_docs
                .iter()
                .map(|doc| crate::plugins::navigation::Snapshot {
                    path: &doc.path,
                    version: doc.version,
                    text: &doc.text,
                    symbols: &doc.symbols,
                    scope: &doc.scope,
                })
                .collect();
            if let Err(err) = plugins.index_navigation_batch(
                &project.root,
                &snapshots,
                Invocation {
                    command_chain: Vec::new(),
                    client: Some(client.clone()),
                    workspace_root: Some(project.root.clone()),
                    editor: None,
                    selected_paths: Vec::new(),
                    global_settings: false,
                    git_action: None,
                    confirmed_tool_call: false,
                    input_ordering_navigation: None,
                },
                Some(&cancel),
            ) {
                let remaining_paths: Vec<PathBuf> = loaded_docs
                    .into_iter()
                    .filter(|doc| {
                        cancel.is_cancelled()
                            || doc.document.is_some_and(|id| project.documents.version(id).ok() != doc.version)
                    })
                    .map(|doc| doc.path)
                    .collect();
                if !remaining_paths.is_empty() {
                    plugins.invalidate_client_navigation(&project.root, Some(&client), Some(&remaining_paths));
                }
                return Err(err);
            }

            // A document edit while WASM was executing must not publish stale ranges.
            let stale_paths: Vec<PathBuf> = loaded_docs
                .into_iter()
                .filter(|doc| {
                    cancel.is_cancelled()
                        || doc.document.is_some_and(|id| project.documents.version(id).ok() != doc.version)
                })
                .map(|doc| doc.path)
                .collect();
            if !stale_paths.is_empty() {
                plugins.invalidate_client_navigation(&project.root, Some(&client), Some(&stale_paths));
            }
        }
        Ok(())
    })
    .await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn plugin_endpoints(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
) -> IdeResult<Vec<crate::plugins::endpoints::PluginEndpoint>> {
    // The HTTP routes `plugin_id` reports for this window's project.
    let plugins = plugins.clone();
    let project = host.project(window)?;
    blocking(move || Ok(plugins.endpoints(&plugin_id, &project.root)?.as_ref().clone())).await
}

#[command(trust = trusted)]
pub async fn plugin_navigation_goto(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    doc: ide_core::DocId,
    pos: ide_core::Pos,
) -> IdeResult<Option<crate::plugins::navigation::NavigationResult>> {
    let plugins = plugins.clone();
    let project = host.project(window)?;
    let client = window.to_owned();
    blocking(move || {
        let (path, version) = project.documents.identity(doc)?;
        Ok(plugins.navigation_at(&project.root, &path, version, pos, Some(&client), |p| {
            project.documents.by_path(p).and_then(|id| project.documents.version(id).ok())
        }))
    })
    .await
}

#[command(trust = trusted)]
pub async fn plugin_navigation_markers(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    paths: Vec<PathBuf>,
) -> IdeResult<Vec<crate::plugins::navigation::FileMarkers>> {
    if paths.len() > 64 {
        return Err(IdeError::invalid("marker batches are limited to 64 files"));
    }
    let plugins = plugins.clone();
    let project = host.project(window)?;
    let client = window.to_owned();
    blocking(move || {
        Ok(plugins.navigation_markers(&project.root, &paths, Some(&client), |p| {
            project.documents.by_path(p).and_then(|id| project.documents.version(id).ok())
        }))
    })
    .await
}

ide_command::domain!(
    plugins_index_ops:
    plugin_endpoints,
    plugin_navigation_files,
    plugin_navigation_goto,
    plugin_navigation_index,
    plugin_navigation_invalidate,
    plugin_navigation_markers,
);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_keeps_the_first_in_scope_files_and_counts_them_all() {
        let files: Vec<PathBuf> = (0..7).rev().map(|i| PathBuf::from(format!("/p/{}/f{i}.xml", i % 2))).collect();
        let (kept, total) = first_in_scope(files, |p| p.starts_with("/p/0"), 3);
        // Out-of-scope files neither take a slot nor count toward the total.
        assert_eq!(total, 4);
        assert_eq!(kept, ["/p/0/f0.xml", "/p/0/f2.xml", "/p/0/f4.xml"].map(PathBuf::from));
        let (kept, total) = first_in_scope(kept, |_| true, 20_000);
        assert_eq!((kept.len(), total), (3, 3));
    }
}
