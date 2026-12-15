//! API 1.x document indexers: background snapshots become project-scoped
//! associations. Navigation and gutter markers only read validated memory indexes.
use super::PluginHost;
use ide_core::{IdeError, IdeResult, Location, Pos, Range};
use ide_extension::{Capability, Disposable, ExtensionPoint, Package, Placement, Prepared, decode};
use ide_language::SymbolTag;
use ide_plugin::Invocation;
use serde::Deserialize;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

pub const MAX_DOCUMENT_BYTES: usize = ide_lsp::MAX_INJECTED_DOCUMENT_BYTES;
/// Files one plugin's graph covers per project and window.
pub const MAX_FILES: usize = 20_000;
const MAX_EDGES: usize = 4096;
const MAX_GRAPH_EDGES: usize = 200_000;
const MAX_ACTOR_CHUNK: usize = 16;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct BatchIndexSummary {
    pub skipped_invalid: usize,
}

fn edges_are_empty(edges: &Edges) -> bool {
    edges.definitions.is_empty() && edges.references.is_empty() && edges.aliases.is_empty() && edges.markers.is_empty()
}

fn validate_edges(plugin_id: &str, path: &Path, text: &str, edges: &Edges) -> IdeResult<()> {
    if edges_are_empty(edges) {
        return Ok(());
    }
    let lines: Vec<_> = text.split('\n').map(|l| l.encode_utf16().count()).collect();
    let output_bytes = edges
        .definitions
        .iter()
        .chain(&edges.references)
        .chain(&edges.markers)
        .map(|a| a.key.len().saturating_add(32))
        .sum::<usize>()
        .saturating_add(edges.aliases.iter().map(|a| a.prefix.len() + a.target.len()).sum::<usize>());
    if output_bytes > MAX_DOCUMENT_BYTES {
        return Err(IdeError::invalid("document index output is too large"));
    }
    if edges.aliases.len() > 256
        || edges.aliases.iter().any(|a| {
            !a.prefix.ends_with('#') || !a.target.ends_with('#') || a.prefix.len() > 1024 || a.target.len() > 1024
        })
        || edges.definitions.len() + edges.references.len() > MAX_EDGES
        || edges
            .definitions
            .iter()
            .chain(&edges.references)
            .any(|a| a.key.is_empty() || a.key.len() > 1024 || !valid_range(&lines, a.range))
    {
        return Err(IdeError::invalid(format!("{plugin_id}: invalid navigation anchors in {}", path.display())));
    }
    if edges.markers.len() > MAX_EDGES
        || edges.markers.iter().any(|a| a.key.is_empty() || a.key.len() > 1024 || !valid_range(&lines, a.range))
    {
        return Err(IdeError::invalid(format!("{plugin_id}: invalid navigation markers in {}", path.display())));
    }
    Ok(())
}

fn to_index_symbols(symbols: &[SymbolTag]) -> Vec<ide_plugin::indexing::IndexSymbol> {
    symbols
        .iter()
        .map(|s| ide_plugin::indexing::IndexSymbol {
            name: s.name.clone(),
            kind: serde_json::to_value(s.kind).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default(),
            container: s.container.clone(),
            range: s.range,
        })
        .collect()
}

pub struct Snapshot<'a> {
    pub path: &'a Path,
    pub version: Option<u32>,
    pub text: &'a str,
    pub symbols: &'a [SymbolTag],
    pub scope: &'a str,
}

pub use ide_plugin::indexing::*;

struct File {
    version: Option<u32>,
    scope: String,
    hash: blake3::Hash,
    edges: Edges,
}
#[derive(Default)]
struct Graph {
    instance: Weak<super::LoadedPlugin>,
    files: BTreeMap<PathBuf, File>,
    definitions: HashMap<String, Vec<Location>>,
    aliases: HashMap<String, Vec<(PathBuf, String)>>,
    edges: usize,
}
impl Graph {
    fn targets(&self, key: &str) -> Vec<&Location> {
        let mut keys = vec![key.to_owned()];
        let mut seen = std::collections::HashSet::new();
        let mut targets = vec![];
        while let Some(key) = keys.pop() {
            if seen.len() >= 64 || !seen.insert(key.clone()) {
                continue;
            }
            if let Some(locations) = self.definitions.get(&key) {
                targets.extend(locations.iter().take(256usize.saturating_sub(targets.len())));
                continue;
            }
            if let Some((prefix, suffix)) = key.split_once('#')
                && let Some(aliases) = self.aliases.get(&format!("{prefix}#"))
            {
                for (_, target) in aliases.iter().take(64) {
                    keys.push(format!("{target}{suffix}"));
                }
            }
        }
        targets
    }
    fn scoped_targets(&self, key: &str, scope: &str) -> Vec<&Location> {
        let targets = self.targets(key);
        let local = targets.iter().any(|t| self.files.get(&t.path.0).is_some_and(|f| f.scope == scope));
        targets.into_iter().filter(|t| !local || self.files.get(&t.path.0).is_some_and(|f| f.scope == scope)).collect()
    }
    fn remove(&mut self, path: &Path) {
        if let Some(file) = self.files.remove(path) {
            self.edges -= file.edges.definitions.len()
                + file.edges.references.len()
                + file.edges.aliases.len()
                + file.edges.markers.len();
            for alias in file.edges.aliases {
                if let Some(entries) = self.aliases.get_mut(&alias.prefix) {
                    entries.retain(|(p, _)| p != path);
                    if entries.is_empty() {
                        self.aliases.remove(&alias.prefix);
                    }
                }
            }
            for anchor in file.edges.definitions {
                if let Some(locations) = self.definitions.get_mut(&anchor.key) {
                    locations.retain(|l| l.path.0.as_path() != path);
                    if locations.is_empty() {
                        self.definitions.remove(&anchor.key);
                    }
                }
            }
        }
    }
    fn insert(&mut self, path: PathBuf, file: File) {
        self.remove(&path);
        self.edges += file.edges.definitions.len()
            + file.edges.references.len()
            + file.edges.aliases.len()
            + file.edges.markers.len();
        for alias in &file.edges.aliases {
            self.aliases.entry(alias.prefix.clone()).or_default().push((path.clone(), alias.target.clone()));
        }
        for anchor in &file.edges.definitions {
            self.definitions.entry(anchor.key.clone()).or_default().push(Location {
                path: path.clone().into(),
                range: anchor.range,
                uri: None,
            });
        }
        self.files.insert(path, file);
    }
}

#[derive(Default)]
pub(crate) struct NavigationIndex {
    projects: HashMap<(PathBuf, Option<String>), HashMap<String, Graph>>,
    generation: u64,
    epochs: HashMap<PathBuf, u64>,
}

fn contains(range: Range, pos: Pos) -> bool {
    (range.start.line, range.start.col) <= (pos.line, pos.col) && (pos.line, pos.col) < (range.end.line, range.end.col)
}
/// Inside the document, start not after end. An empty range marks a position (a template file's
/// definition at its start, say): navigation lands there, but it has no text to rename.
fn valid_range(lines: &[usize], range: Range) -> bool {
    let pos = |p: Pos| lines.get(p.line as usize).is_some_and(|&length| p.col as usize <= length);
    pos(range.start) && pos(range.end) && (range.start.line, range.start.col) <= (range.end.line, range.end.col)
}
fn is_empty(range: Range) -> bool {
    (range.start.line, range.start.col) == (range.end.line, range.end.col)
}

impl PluginHost {
    pub(crate) fn clear_plugin_navigation(&self, id: &str) {
        let mut index = self.navigation.lock();
        index.generation = index.generation.wrapping_add(1);
        let epoch = index.generation;
        let roots: Vec<_> = index.projects.keys().cloned().collect();
        for root in roots {
            index.epochs.insert(root.0, epoch);
        }
        for graphs in index.projects.values_mut() {
            graphs.remove(id);
        }
        drop(index);
        self.emit(None, super::PluginEvent::DocumentIndexesChanged);
    }

    /// The files an active, permissioned navigation provider indexes for this root.
    pub fn navigation_files(&self, root: &Path) -> IndexedFiles {
        if !(self.project_policy.read())(root) {
            return IndexedFiles::default();
        }
        let mut files = IndexedFiles::default();
        for d in self
            .plugins
            .read()
            .values()
            .filter(|p| p.status().is_live() && self.enabled_for_project(p, Some(root)))
            .filter_map(|p| declaration(p))
        {
            files.extensions.extend(d.extensions);
            files.filenames.extend(d.filenames);
        }
        files
    }

    /// Remove stale contributions before scheduling replacement work. `None`
    /// disposes the project, including reverse-index entries, on project close.
    pub fn invalidate_navigation(&self, root: &Path, paths: Option<&[PathBuf]>) {
        self.invalidate_navigation_scope(root, None, paths);
    }

    pub fn invalidate_client_navigation(&self, root: &Path, client: Option<&str>, paths: Option<&[PathBuf]>) {
        self.invalidate_navigation_scope(root, Some(client), paths);
    }

    fn invalidate_navigation_scope(&self, root: &Path, client: Option<Option<&str>>, paths: Option<&[PathBuf]>) {
        let matches = |key: &(PathBuf, Option<String>)| key.0 == root && client.is_none_or(|c| key.1.as_deref() == c);
        let mut index = self.navigation.lock();
        index.generation = index.generation.wrapping_add(1);
        let epoch = index.generation;
        index.epochs.insert(root.to_owned(), epoch);
        if index.epochs.len() > 64
            && let Some(oldest) = index.epochs.iter().min_by_key(|(_, v)| **v).map(|(p, _)| p.clone())
        {
            index.epochs.remove(&oldest);
        }
        match paths {
            None => {
                index.projects.retain(|key, _| !matches(key));
            }
            Some(paths) => {
                for graphs in index.projects.iter_mut().filter(|(key, _)| matches(key)).map(|(_, graphs)| graphs) {
                    for graph in graphs.values_mut() {
                        for path in paths {
                            graph.remove(path);
                        }
                    }
                }
            }
        }
    }

    /// Index one bounded snapshot. No directory traversal or parsing happens in
    /// navigation_at. Call off the UI thread, in small cancellable batches.
    pub fn index_navigation(&self, root: &Path, snapshot: Snapshot<'_>, invocation: Invocation) -> IdeResult<()> {
        let Snapshot { path, version, text, symbols, scope } = snapshot;
        let path = dunce::simplified(path);
        if !(self.project_policy.read())(root) {
            return Err(IdeError::unavailable("project is not trusted"));
        }
        if text.len() > MAX_DOCUMENT_BYTES {
            return Err(IdeError::invalid("navigation document is too large"));
        }
        // A project window group's members are project scope: a member's file
        // is indexed into the group's graph like any file of the group root.
        let mut roots = vec![root.to_path_buf()];
        roots.extend(crate::project::workspace_member_roots(root));
        let real = ide_plugin::resolve_in_roots(&roots, &path.to_string_lossy()).map_err(IdeError::invalid)?;
        if real != path {
            return Err(IdeError::invalid("navigation requires a canonical project path"));
        }
        let project_key = (root.to_owned(), invocation.client.clone());
        let generation = self.navigation.lock().epochs.get(root).copied();
        let plugins: Vec<_> = self
            .plugins
            .read()
            .values()
            .filter(|p| {
                p.status().is_live()
                    && self.enabled_for_project(p, Some(root))
                    && p.meta.lock().granted.contains(&Capability::ProjectRead)
                    && declaration(p).is_some_and(|d| d.files().matches(path))
            })
            .cloned()
            .collect();
        if plugins.is_empty() {
            return Ok(());
        }
        for plugin in plugins {
            // A full graph keeps the files it covers; discovery already told the user
            // the rest are left out, so they are skipped without running the plugin.
            if self.navigation.lock().projects.get(&project_key).and_then(|g| g.get(plugin.id())).is_some_and(|g| {
                g.instance.ptr_eq(&Arc::downgrade(&plugin)) && g.files.len() >= MAX_FILES && !g.files.contains_key(path)
            }) {
                continue;
            }
            let (actor, activated) = self.ensure_active(&plugin, invocation.client.as_deref())?;
            if activated {
                self.changed();
            }
            let (owned_path, owned_text) = (path.to_string_lossy().into_owned(), text.to_owned());
            let symbols = to_index_symbols(symbols);
            let ctx = invocation.clone();
            let started = std::time::Instant::now();
            let result = actor.call(None, move |rt| rt.index_document(&owned_path, &owned_text, &symbols, ctx));
            let edges = self
                .finish_provider_call(&plugin, &actor, started, result)
                .ok_or_else(|| IdeError::unavailable("document indexer did not return a result"))?;
            validate_edges(plugin.id(), path, text, &edges)?;
            let mut index = self.navigation.lock();
            if index.epochs.get(root).copied() != generation {
                return Err(IdeError::cancelled());
            }
            // Keep a bounded number of project graphs, including closed windows
            // whose frontend did not get an opportunity to dispose its state.
            if index.projects.len() >= 16 && !index.projects.contains_key(&project_key) {
                return Err(IdeError::unavailable("navigation project limit reached"));
            }
            let graph =
                index.projects.entry(project_key.clone()).or_default().entry(plugin.id().to_owned()).or_default();
            if !graph.instance.ptr_eq(&Arc::downgrade(&plugin)) {
                *graph = Graph { instance: Arc::downgrade(&plugin), ..Default::default() };
            }
            graph.remove(path);
            if edges_are_empty(&edges) {
                continue;
            }
            if graph.files.len() >= MAX_FILES && !graph.files.contains_key(path) {
                continue;
            }
            if graph.edges
                + edges.definitions.len()
                + edges.references.len()
                + edges.aliases.len()
                + edges.markers.len()
                > MAX_GRAPH_EDGES
            {
                return Err(IdeError::unavailable("navigation association limit reached"));
            }
            graph.insert(path.to_owned(), File { version, scope: scope.to_owned(), hash: snapshot_hash(text), edges });
        }
        Ok(())
    }

    /// Index a batch of bounded snapshots in short actor chunks (up to 16 files per call).
    /// Full graphs skip uncovered files before running the plugin, empty-edge documents are not
    /// stored, and individual invalid documents are skipped/evicted without failing the batch.
    pub fn index_navigation_batch(
        &self,
        root: &Path,
        snapshots: &[Snapshot<'_>],
        invocation: Invocation,
        cancel: Option<&ide_core::CancellationToken>,
    ) -> IdeResult<BatchIndexSummary> {
        if snapshots.is_empty() {
            return Ok(BatchIndexSummary::default());
        }
        if !(self.project_policy.read())(root) {
            return Err(IdeError::unavailable("project is not trusted"));
        }
        let mut roots = vec![root.to_path_buf()];
        roots.extend(crate::project::workspace_member_roots(root));
        let mut summary = BatchIndexSummary::default();
        let mut prepared = Vec::with_capacity(snapshots.len());
        for snap in snapshots {
            if snap.text.len() > MAX_DOCUMENT_BYTES {
                tracing::warn!(path = %snap.path.display(), "navigation document is too large");
                summary.skipped_invalid += 1;
                continue;
            }
            let path = dunce::simplified(snap.path);
            match ide_plugin::resolve_in_roots(&roots, &path.to_string_lossy()) {
                Ok(real) if real == path => prepared.push((path.to_owned(), snap)),
                Ok(_) | Err(_) => {
                    tracing::warn!(path = %path.display(), "navigation skipped invalid path");
                    summary.skipped_invalid += 1;
                }
            }
        }
        if prepared.is_empty() {
            return Ok(summary);
        }

        let project_key = (root.to_owned(), invocation.client.clone());
        let generation = self.navigation.lock().epochs.get(root).copied();
        let plugins: Vec<(Arc<super::LoadedPlugin>, IndexedFiles)> = self
            .plugins
            .read()
            .values()
            .filter(|p| {
                p.status().is_live()
                    && self.enabled_for_project(p, Some(root))
                    && p.meta.lock().granted.contains(&Capability::ProjectRead)
            })
            .filter_map(|p| declaration(p).map(|d| (p.clone(), d.files())))
            .collect();
        if plugins.is_empty() {
            return Ok(summary);
        }

        for (plugin, files) in plugins {
            let matching_indices: Vec<usize> = {
                let index = self.navigation.lock();
                let full_graph = index
                    .projects
                    .get(&project_key)
                    .and_then(|g| g.get(plugin.id()))
                    .filter(|g| g.instance.ptr_eq(&Arc::downgrade(&plugin)) && g.files.len() >= MAX_FILES);
                prepared
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, (path, _))| {
                        if !files.matches(path) {
                            return None;
                        }
                        if full_graph.is_some_and(|g| !g.files.contains_key(path)) {
                            return None;
                        }
                        Some(idx)
                    })
                    .collect()
            };
            if matching_indices.is_empty() {
                continue;
            }
            if cancel.is_some_and(ide_core::CancellationToken::is_cancelled) {
                return Err(IdeError::cancelled());
            }
            let (actor, activated) = self.ensure_active(&plugin, invocation.client.as_deref())?;
            if activated {
                self.changed();
            }

            for chunk in matching_indices.chunks(MAX_ACTOR_CHUNK) {
                if cancel.is_some_and(ide_core::CancellationToken::is_cancelled) {
                    return Err(IdeError::cancelled());
                }
                let items: Vec<_> = chunk
                    .iter()
                    .map(|&idx| {
                        let (ref path, snap) = prepared[idx];
                        (idx, path.to_string_lossy().into_owned(), snap.text.to_owned(), to_index_symbols(snap.symbols))
                    })
                    .collect();
                let ctx = invocation.clone();
                let chunk_cancel = cancel.cloned();
                let started = std::time::Instant::now();
                let result = actor.call(None, move |rt| {
                    let mut out = Vec::with_capacity(items.len());
                    for (idx, owned_path, owned_text, symbols) in items {
                        if chunk_cancel.as_ref().is_some_and(ide_core::CancellationToken::is_cancelled) {
                            return Ok(None);
                        }
                        let edges = rt.index_document(&owned_path, &owned_text, &symbols, ctx.clone())?;
                        out.push((idx, edges));
                    }
                    Ok(Some(out))
                });
                let Some(maybe_edges) = self.finish_provider_call(&plugin, &actor, started, result) else {
                    let mut index = self.navigation.lock();
                    if let Some(graph) = index.projects.get_mut(&project_key).and_then(|g| g.get_mut(plugin.id())) {
                        for &idx in chunk {
                            graph.remove(&prepared[idx].0);
                        }
                    }
                    return Err(IdeError::unavailable("document indexer did not return a result"));
                };
                let Some(chunk_edges) = maybe_edges else {
                    return Err(IdeError::cancelled());
                };
                if cancel.is_some_and(ide_core::CancellationToken::is_cancelled) {
                    return Err(IdeError::cancelled());
                }

                let mut index = self.navigation.lock();
                if index.epochs.get(root).copied() != generation {
                    return Err(IdeError::cancelled());
                }
                if index.projects.len() >= 16 && !index.projects.contains_key(&project_key) {
                    return Err(IdeError::unavailable("navigation project limit reached"));
                }
                let graph =
                    index.projects.entry(project_key.clone()).or_default().entry(plugin.id().to_owned()).or_default();
                if !graph.instance.ptr_eq(&Arc::downgrade(&plugin)) {
                    *graph = Graph { instance: Arc::downgrade(&plugin), ..Default::default() };
                }
                for (idx, edges) in chunk_edges {
                    let (ref path, snap) = prepared[idx];
                    graph.remove(path);
                    if let Err(err) = validate_edges(plugin.id(), path, snap.text, &edges) {
                        tracing::warn!("{err}");
                        summary.skipped_invalid += 1;
                        continue;
                    }
                    if edges_are_empty(&edges) {
                        continue;
                    }
                    if graph.files.len() >= MAX_FILES && !graph.files.contains_key(path) {
                        continue;
                    }
                    let new_edges =
                        edges.definitions.len() + edges.references.len() + edges.aliases.len() + edges.markers.len();
                    if graph.edges + new_edges > MAX_GRAPH_EDGES {
                        tracing::warn!(
                            plugin = %plugin.id(),
                            path = %path.display(),
                            "navigation association limit reached; skipping document"
                        );
                        summary.skipped_invalid += 1;
                        continue;
                    }
                    graph.insert(
                        path.clone(),
                        File {
                            version: snap.version,
                            scope: snap.scope.to_owned(),
                            hash: snapshot_hash(snap.text),
                            edges,
                        },
                    );
                }
            }
        }
        Ok(summary)
    }

    /// Resolves only current live providers. Disable/reload/trap cannot retain
    /// navigable stale data, even if a background snapshot finished concurrently.
    pub fn navigation_at(
        &self,
        root: &Path,
        path: &Path,
        version: u32,
        pos: Pos,
        client: Option<&str>,
        version_of: impl Fn(&Path) -> Option<u32>,
    ) -> Option<NavigationResult> {
        if !(self.project_policy.read())(root) {
            return None;
        }
        let plugins = self.plugins.read();
        let index = self.navigation.lock();
        let graphs = index.projects.get(&(root.to_owned(), client.map(str::to_owned)))?;
        let mut result: Option<NavigationResult> = None;
        for (id, graph) in graphs {
            let Some(plugin) = plugins.get(id) else { continue };
            if !plugin.status().is_live() || !graph.instance.ptr_eq(&Arc::downgrade(plugin)) {
                continue;
            }
            let Some(file) = graph.files.get(path) else { continue };
            if file.version != Some(version) {
                continue;
            }
            for reference in &file.edges.references {
                if !contains(reference.range, pos) {
                    continue;
                }
                let targets = graph.targets(&reference.key);
                if targets.is_empty() {
                    continue;
                }
                let answer = result.get_or_insert_with(|| NavigationResult { range: reference.range, targets: vec![] });
                let local = targets.iter().any(|t| graph.files.get(&t.path.0).is_some_and(|f| f.scope == file.scope));
                for target in targets.iter().take(256) {
                    let Some(target_file) = graph.files.get(&target.path.0) else {
                        continue;
                    };
                    if local && target_file.scope != file.scope {
                        continue;
                    }
                    if version_of(&target.path).is_some_and(|v| target_file.version != Some(v)) {
                        continue;
                    }
                    if (target.path.0.as_path() != path || !contains(target.range, pos))
                        && !answer.targets.iter().any(|t| t.path == target.path && t.range == target.range)
                    {
                        answer.targets.push((*target).clone());
                    }
                }
            }
        }
        result.filter(|r| !r.targets.is_empty())
    }
    /// Definitions and references of each indexed key under the caret. Markers
    /// are navigation affordances, not name anchors, and never participate.
    pub fn indexed_symbol_at(&self, root: &Path, path: &Path, pos: Pos, client: Option<&str>) -> Option<IndexedSymbol> {
        if !(self.project_policy.read())(root) {
            return None;
        }
        let plugins = self.plugins.read();
        let index = self.navigation.lock();
        let graphs = index.projects.get(&(root.to_owned(), client.map(str::to_owned)))?;
        let mut result: Option<IndexedSymbol> = None;
        for (id, graph) in graphs {
            let Some(plugin) = plugins.get(id) else { continue };
            if !plugin.status().is_live() || !graph.instance.ptr_eq(&Arc::downgrade(plugin)) {
                continue;
            }
            let Some(source) = graph.files.get(path) else { continue };
            let anchors: Vec<_> = source
                .edges
                .definitions
                .iter()
                .chain(&source.edges.references)
                .filter(|anchor| contains(anchor.range, pos))
                .collect();
            let Some(primary) = anchors.first() else { continue };
            let keys: std::collections::HashSet<_> = anchors.iter().map(|anchor| anchor.key.as_str()).collect();
            let targets: std::collections::HashSet<_> =
                keys.iter().flat_map(|key| graph.scoped_targets(key, &source.scope)).collect();
            let answer = result.get_or_insert_with(|| IndexedSymbol { range: primary.range, files: vec![] });
            for (path, file) in &graph.files {
                let mut ranges = std::collections::BTreeSet::new();
                let mut definitions = std::collections::BTreeSet::new();
                for candidate in file.edges.definitions.iter().filter(|a| !is_empty(a.range)) {
                    if targets.contains(&Location::file(path.clone(), candidate.range))
                        || (targets.is_empty() && file.scope == source.scope && keys.contains(candidate.key.as_str()))
                    {
                        ranges.insert(candidate.range);
                        definitions.insert(candidate.range);
                    }
                }
                let mut matches = HashMap::new();
                for candidate in file.edges.references.iter().filter(|a| !is_empty(a.range)) {
                    let same = *matches.entry(candidate.key.as_str()).or_insert_with(|| {
                        let resolved = graph.scoped_targets(&candidate.key, &file.scope);
                        resolved.iter().any(|target| targets.contains(target))
                            || (targets.is_empty()
                                && resolved.is_empty()
                                && file.scope == source.scope
                                && keys.contains(candidate.key.as_str()))
                    });
                    if same {
                        ranges.insert(candidate.range);
                    }
                }
                if !ranges.is_empty() {
                    answer.files.push(IndexedAnchors {
                        path: path.clone(),
                        version: file.version,
                        hash: file.hash,
                        ranges: ranges.into_iter().collect(),
                        definitions: definitions.into_iter().collect(),
                    });
                }
            }
        }
        result
    }

    /// Gutter markers of visible files. Uses only existing graph entries; never executes WASM.
    pub fn navigation_markers(
        &self,
        root: &Path,
        paths: &[PathBuf],
        client: Option<&str>,
        version_of: impl Fn(&Path) -> Option<u32>,
    ) -> Vec<FileMarkers> {
        if !(self.project_policy.read())(root) {
            return vec![];
        }
        let plugins = self.plugins.read();
        let index = self.navigation.lock();
        let Some(graphs) = index.projects.get(&(root.to_owned(), client.map(str::to_owned))) else {
            return vec![];
        };
        let mut result = vec![];
        let mut icons = HashMap::new();
        for path in paths {
            for (id, graph) in graphs {
                let Some(plugin) = plugins.get(id) else { continue };
                if !plugin.status().is_live() || !graph.instance.ptr_eq(&Arc::downgrade(plugin)) {
                    continue;
                }
                let Some(file) = graph.files.get(path) else { continue };
                if version_of(path).is_some_and(|v| file.version != Some(v)) {
                    continue;
                }
                let prefixes = icons.entry(id).or_insert_with(|| marker_icons(plugin));
                let mut markers = vec![];
                for anchor in &file.edges.markers {
                    let candidates = graph.targets(&anchor.key);
                    let local =
                        candidates.iter().any(|t| graph.files.get(&t.path.0).is_some_and(|f| f.scope == file.scope));
                    let mut targets = vec![];
                    for target in candidates {
                        let Some(other) = graph.files.get(&target.path.0) else { continue };
                        if (local && other.scope != file.scope)
                            || version_of(&target.path).is_some_and(|v| other.version != Some(v))
                            || (target.path.0 == *path && target.range == anchor.range)
                        {
                            continue;
                        }
                        if !targets.iter().any(|t: &Location| t.path == target.path && t.range == target.range) {
                            targets.push(target.clone());
                        }
                    }
                    if !targets.is_empty() {
                        markers.push(IndexedMarker {
                            range: anchor.range,
                            targets,
                            plugin_id: id.clone(),
                            icon: prefixes
                                .iter()
                                .find(|(prefix, _)| anchor.key.starts_with(prefix.as_str()))
                                .map(|(_, icon)| icon.clone()),
                        });
                    }
                }
                if !markers.is_empty() {
                    result.push(FileMarkers { path: path.clone(), version: file.version, markers });
                }
            }
        }
        result
    }
}

#[derive(Clone)]
pub struct IndexedSymbol {
    pub range: Range,
    pub files: Vec<IndexedAnchors>,
}

#[derive(Clone)]
pub struct IndexedAnchors {
    pub path: PathBuf,
    pub version: Option<u32>,
    pub hash: blake3::Hash,
    pub ranges: Vec<Range>,
    /// The `ranges` a plugin indexed as definitions: declarations, left out of usages
    /// searched without `includeDeclaration`.
    pub definitions: Vec<Range>,
}

pub(crate) fn snapshot_hash(text: &str) -> blake3::Hash {
    blake3::hash(ide_text::normalize_line_endings(text).as_bytes())
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Decl {
    #[serde(default)]
    extensions: Vec<String>,
    /// File names, exact or with `*` / `?` (API 1.24): `BUILD`, `.bazelrc`, `*.bzl.template`.
    #[serde(default)]
    filenames: Vec<String>,
}

impl Decl {
    fn files(&self) -> IndexedFiles {
        IndexedFiles { extensions: self.extensions.clone(), filenames: self.filenames.clone() }
    }
}

/// The files document indexers declare: by extension, or by file name as a language's
/// `filenames` match (exact, or with `*` / `?`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IndexedFiles {
    pub extensions: Vec<String>,
    pub filenames: Vec<String>,
}

impl IndexedFiles {
    pub fn is_empty(&self) -> bool {
        self.extensions.is_empty() && self.filenames.is_empty()
    }

    pub fn matches(&self, path: &Path) -> bool {
        path.extension().and_then(|e| e.to_str()).is_some_and(|e| self.extensions.iter().any(|x| x == e))
            || path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| self.filenames.iter().any(|f| f == name || ide_language::wildcard_match(f, name)))
    }
}
#[derive(Deserialize)]
struct MarkerIconPrefixes {
    id: String,
    #[serde(default)]
    markers: Vec<String>,
}
fn marker_icons(p: &super::LoadedPlugin) -> Vec<(String, String)> {
    let mut prefixes: Vec<_> = p
        .manifest()
        .declarations(super::ui_points::MARKER_ICONS)
        .into_iter()
        .filter_map(|d| decode::<MarkerIconPrefixes>(super::ui_points::MARKER_ICONS, d).ok())
        .flat_map(|d| d.markers.into_iter().map(move |prefix| (prefix, d.id.clone())))
        .collect();
    prefixes.sort_by_key(|(prefix, _)| std::cmp::Reverse(prefix.len()));
    prefixes
}
fn declaration(p: &super::LoadedPlugin) -> Option<Decl> {
    p.manifest()
        .declarations("documentIndexers")
        .into_iter()
        .next()
        .and_then(|d| decode("documentIndexers", d.clone()).ok())
}
pub struct IndexersPoint;
impl ExtensionPoint for IndexersPoint {
    fn id(&self) -> &'static str {
        "documentIndexers"
    }
    fn placement(&self) -> Placement {
        Placement::Workspace
    }
    fn prepare(&self, pkg: &Package, value: toml::Value) -> Result<Prepared, String> {
        let d: Decl = decode(self.id(), value)?;
        if !d.filenames.is_empty() {
            pkg.manifest.needs_api("`filenames` in [[contributes.documentIndexers]]", 24)?;
        }
        if pkg.manifest.wasm.is_none()
            || d.extensions.is_empty() && d.filenames.is_empty()
            || d.extensions.len() > 32
            || d.extensions
                .iter()
                .any(|e| e.is_empty() || e.len() > 32 || !e.bytes().all(|c| c.is_ascii_alphanumeric()))
        {
            return Err("documentIndexers requires wasm and 1-32 file extensions, or file names".into());
        }
        // Names, not paths: a language's `filenames` rules.
        if d.filenames.len() > 32
            || d.filenames.iter().any(|f| {
                f.is_empty()
                    || f.len() > 128
                    || f.contains(['/', '\\'])
                    || f == "."
                    || f == ".."
                    || f.chars().any(char::is_control)
            })
        {
            return Err("documentIndexers `filenames` holds 1-32 file names (`*` and `?` allowed), not paths".into());
        }
        if pkg.manifest.declarations(self.id()).len() > 1 {
            return Err("declare one document indexer per plugin".into());
        }
        let summary = d.extensions.iter().chain(&d.filenames).cloned().collect::<Vec<_>>().join(", ");
        Ok(Prepared::new(summary, || Ok(Disposable::new(|| {}))).capability(Capability::ProjectRead))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_ranges_inside_the_document_are_valid_positions() {
        let lines = [3, 0];
        let range = |a: (u32, u32), b: (u32, u32)| Range::new(Pos::new(a.0, a.1), Pos::new(b.0, b.1));
        assert!(valid_range(&lines, range((0, 0), (0, 0))));
        assert!(valid_range(&lines, range((1, 0), (1, 0))));
        assert!(valid_range(&lines, range((0, 1), (0, 3))));
        assert!(!valid_range(&lines, range((0, 2), (0, 1))), "reversed");
        assert!(!valid_range(&lines, range((0, 4), (0, 4))), "past the line end");
        assert!(!valid_range(&lines, range((2, 0), (2, 0))), "past the last line");
        assert!(is_empty(range((0, 0), (0, 0))) && !is_empty(range((0, 0), (0, 1))));
    }
}
