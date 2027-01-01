//! API 1.x document indexers: background snapshots become project-scoped
//! associations. Navigation and gutter markers only read validated memory indexes.
use super::PluginHost;
use ide_core::{IdeError, IdeResult, Location, Pos, Range};
use ide_extension::{Capability, Disposable, ExtensionPoint, Package, Placement, Prepared, decode};
use ide_language::SymbolTag;
use ide_plugin::Invocation;
use serde::Deserialize;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

pub const MAX_DOCUMENT_BYTES: usize = ide_lsp::MAX_INJECTED_DOCUMENT_BYTES;
/// Files one plugin's graph covers per project and window.
pub const MAX_FILES: usize = 50_000;
const MAX_EDGES: usize = 4096;
const MAX_GRAPH_EDGES: usize = 1_000_000;
const MAX_ACTOR_CHUNK: usize = 16;
/// Upper bound on backward alias key expansion before falling back to a full scan.
const MAX_REVERSE_ALIAS_KEYS: usize = 8192;
/// Promote a key's referencing-file list from linear `Vec` to `HashSet` past this many files.
const SMALL_FILE_REFS: usize = 32;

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
enum FileRefs {
    Small(Vec<Arc<Path>>),
    Large(HashSet<Arc<Path>>),
}

impl FileRefs {
    fn single(path: Arc<Path>) -> Self {
        Self::Small(vec![path])
    }

    fn insert(&mut self, path: &Arc<Path>) {
        match self {
            Self::Small(vec) => {
                if vec.iter().any(|existing| Arc::ptr_eq(existing, path)) {
                    return;
                }
                if vec.len() < SMALL_FILE_REFS {
                    vec.push(Arc::clone(path));
                } else {
                    let mut set: HashSet<Arc<Path>> = vec.drain(..).collect();
                    set.insert(Arc::clone(path));
                    *self = Self::Large(set);
                }
            }
            Self::Large(set) => {
                set.insert(Arc::clone(path));
            }
        }
    }

    fn remove(&mut self, path: &Arc<Path>) -> bool {
        match self {
            Self::Small(vec) => {
                if let Some(pos) = vec.iter().position(|existing| Arc::ptr_eq(existing, path)) {
                    vec.swap_remove(pos);
                }
                vec.is_empty()
            }
            Self::Large(set) => {
                set.remove(path);
                set.is_empty()
            }
        }
    }

    fn extend_into<'a>(&'a self, out: &mut BTreeSet<&'a Arc<Path>>) {
        match self {
            Self::Small(vec) => out.extend(vec.iter()),
            Self::Large(set) => out.extend(set.iter()),
        }
    }
}

#[derive(Default)]
struct Graph {
    instance: Weak<super::LoadedPlugin>,
    files: BTreeMap<Arc<Path>, File>,
    definitions: HashMap<String, Vec<Location>>,
    /// Reverse index of non-empty reference anchors: key → files referencing that key.
    references: HashMap<String, FileRefs>,
    aliases: HashMap<String, Vec<(Arc<Path>, String)>>,
    /// Reverse index of `aliases`: `target#` → `{ prefix# → count of alias entries }`.
    reverse_aliases: HashMap<String, HashMap<String, usize>>,
    edges: usize,
    edge_capped: bool,
    edge_limit_warned: bool,
}
impl Graph {
    fn is_full(&self) -> bool {
        self.files.len() >= MAX_FILES || self.edges >= MAX_GRAPH_EDGES || self.edge_capped
    }

    fn targets(&self, key: &str) -> Vec<&Location> {
        if let Some(locations) = self.definitions.get(key) {
            return locations.iter().take(256).collect();
        }
        let Some(hash) = key.find('#') else {
            return Vec::new();
        };
        let Some(first_aliases) = self.aliases.get(&key[..=hash]) else {
            return Vec::new();
        };
        let suffix = &key[hash + 1..];
        let mut seen = HashSet::new();
        seen.insert(key.to_owned());
        let mut keys: Vec<String> = first_aliases
            .iter()
            .take(64)
            .map(|(_, target)| {
                let mut next = String::with_capacity(target.len() + suffix.len());
                next.push_str(target);
                next.push_str(suffix);
                next
            })
            .collect();
        let mut targets = Vec::new();
        while let Some(key) = keys.pop() {
            if seen.len() >= 64 || !seen.insert(key.clone()) {
                continue;
            }
            if let Some(locations) = self.definitions.get(&key) {
                targets.extend(locations.iter().take(256usize.saturating_sub(targets.len())));
                continue;
            }
            if let Some(hash) = key.find('#')
                && let Some(aliases) = self.aliases.get(&key[..=hash])
            {
                let suffix = &key[hash + 1..];
                for (_, target) in aliases.iter().take(64) {
                    let mut next = String::with_capacity(target.len() + suffix.len());
                    next.push_str(target);
                    next.push_str(suffix);
                    keys.push(next);
                }
            }
        }
        targets
    }
    fn scoped_targets(&self, key: &str, scope: &str) -> Vec<&Location> {
        let targets = self.targets(key);
        let local = targets.iter().any(|t| self.files.get(t.path.0.as_path()).is_some_and(|f| f.scope == scope));
        targets
            .into_iter()
            .filter(|t| !local || self.files.get(t.path.0.as_path()).is_some_and(|f| f.scope == scope))
            .collect()
    }
    fn remove(&mut self, path: &Path) {
        if let Some((arc_path, file)) = self.files.remove_entry(path) {
            self.edges -= file.edges.definitions.len()
                + file.edges.references.len()
                + file.edges.aliases.len()
                + file.edges.markers.len();
            if self.edges < MAX_GRAPH_EDGES {
                self.edge_capped = false;
                self.edge_limit_warned = false;
            }
            for alias in file.edges.aliases {
                if let Some(entries) = self.aliases.get_mut(&alias.prefix) {
                    entries.retain(|(p, _)| !Arc::ptr_eq(p, &arc_path));
                    if entries.is_empty() {
                        self.aliases.remove(&alias.prefix);
                    }
                }
                if let Some(prefixes) = self.reverse_aliases.get_mut(&alias.target) {
                    if let Some(count) = prefixes.get_mut(&alias.prefix) {
                        *count -= 1;
                        if *count == 0 {
                            prefixes.remove(&alias.prefix);
                        }
                    }
                    if prefixes.is_empty() {
                        self.reverse_aliases.remove(&alias.target);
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
            for anchor in file.edges.references {
                if !is_empty(anchor.range)
                    && let Some(refs) = self.references.get_mut(&anchor.key)
                    && refs.remove(&arc_path)
                {
                    self.references.remove(&anchor.key);
                }
            }
        }
    }
    fn insert(&mut self, path: PathBuf, file: File) {
        self.remove(&path);
        let arc_path: Arc<Path> = Arc::from(path.as_path());
        self.edges += file.edges.definitions.len()
            + file.edges.references.len()
            + file.edges.aliases.len()
            + file.edges.markers.len();
        for alias in &file.edges.aliases {
            if let Some(entries) = self.aliases.get_mut(&alias.prefix) {
                entries.push((Arc::clone(&arc_path), alias.target.clone()));
            } else {
                self.aliases.insert(alias.prefix.clone(), vec![(Arc::clone(&arc_path), alias.target.clone())]);
            }
            let prefixes = match self.reverse_aliases.get_mut(&alias.target) {
                Some(prefixes) => prefixes,
                None => self.reverse_aliases.entry(alias.target.clone()).or_default(),
            };
            if let Some(count) = prefixes.get_mut(&alias.prefix) {
                *count += 1;
            } else {
                prefixes.insert(alias.prefix.clone(), 1);
            }
        }
        for anchor in &file.edges.definitions {
            let loc = Location { path: path.clone().into(), range: anchor.range, uri: None };
            if let Some(locations) = self.definitions.get_mut(&anchor.key) {
                locations.push(loc);
            } else {
                self.definitions.insert(anchor.key.clone(), vec![loc]);
            }
        }
        for anchor in &file.edges.references {
            if is_empty(anchor.range) {
                continue;
            }
            if let Some(refs) = self.references.get_mut(&anchor.key) {
                refs.insert(&arc_path);
            } else {
                self.references.insert(anchor.key.clone(), FileRefs::single(Arc::clone(&arc_path)));
            }
        }
        self.files.insert(arc_path, file);
    }

    /// Collects all definition and reference anchors for the symbol under `(path, pos)` into
    /// `result`, using `definitions`, `references`, and `reverse_aliases` to visit only
    /// candidate files instead of scanning the entire graph.
    fn collect_indexed_symbol(&self, path: &Path, pos: Pos, result: &mut Option<IndexedSymbol>) {
        self.collect_indexed_symbol_with_limit(path, pos, MAX_REVERSE_ALIAS_KEYS, result);
    }

    fn collect_indexed_symbol_with_limit(
        &self,
        path: &Path,
        pos: Pos,
        max_reverse_alias_keys: usize,
        result: &mut Option<IndexedSymbol>,
    ) {
        let Some(source) = self.files.get(path) else { return };
        let anchors: Vec<_> = source
            .edges
            .definitions
            .iter()
            .chain(&source.edges.references)
            .filter(|anchor| contains(anchor.range, pos))
            .collect();
        let Some(primary) = anchors.first() else { return };
        let keys: HashSet<&str> = anchors.iter().map(|anchor| anchor.key.as_str()).collect();
        let targets: HashSet<&Location> = keys.iter().flat_map(|key| self.scoped_targets(key, &source.scope)).collect();
        let answer = result.get_or_insert_with(|| IndexedSymbol { range: primary.range, files: vec![] });

        let mut target_ranges_by_path: HashMap<&Path, HashSet<Range>> = HashMap::new();
        for target in &targets {
            target_ranges_by_path.entry(target.path.0.as_path()).or_default().insert(target.range);
        }

        let mut candidate_files: BTreeSet<&Arc<Path>> = BTreeSet::new();
        let mut candidate_keys: HashSet<String> = HashSet::new();
        let mut direct_keys: HashSet<&str> = HashSet::new();
        let mut fallback_full_scan = false;

        if targets.is_empty() {
            for &key in &keys {
                direct_keys.insert(key);
                if let Some(locations) = self.definitions.get(key) {
                    for loc in locations {
                        if let Some((arc_path, _)) = self.files.get_key_value(loc.path.0.as_path()) {
                            candidate_files.insert(arc_path);
                        }
                    }
                }
                if let Some(refs) = self.references.get(key) {
                    refs.extend_into(&mut candidate_files);
                }
            }
        } else {
            for (&target_path, ranges) in &target_ranges_by_path {
                if let Some((arc_path, file)) = self.files.get_key_value(target_path) {
                    candidate_files.insert(arc_path);
                    for def in &file.edges.definitions {
                        if ranges.contains(&def.range) {
                            direct_keys.insert(def.key.as_str());
                        }
                    }
                }
            }
            for &key in &direct_keys {
                if let Some(refs) = self.references.get(key) {
                    refs.extend_into(&mut candidate_files);
                }
            }
            if !self.reverse_aliases.is_empty() {
                let mut queue: VecDeque<(String, usize)> = VecDeque::new();
                for &key in &direct_keys {
                    // Seed backward expansion only for keys that actually have an alias pointing to them.
                    if key.match_indices('#').any(|(i, _)| self.reverse_aliases.contains_key(&key[..=i])) {
                        let owned = key.to_owned();
                        candidate_keys.insert(owned.clone());
                        queue.push_back((owned, 0));
                    }
                }
                while let Some((current, depth)) = queue.pop_front() {
                    if depth >= 64 {
                        continue;
                    }
                    for (hash_idx, _) in current.match_indices('#') {
                        let target_prefix = &current[..=hash_idx];
                        let Some(prefixes) = self.reverse_aliases.get(target_prefix) else { continue };
                        let suffix = &current[hash_idx + 1..];
                        for prefix in prefixes.keys() {
                            // Forward `targets()` splits at the FIRST `#`, so a prefix containing an
                            // earlier `#` can never be reached via `key.find('#')`.
                            if prefix[..prefix.len() - 1].contains('#') {
                                continue;
                            }
                            let mut prev = String::with_capacity(prefix.len() + suffix.len());
                            prev.push_str(prefix);
                            prev.push_str(suffix);
                            // Forward `targets()` returns `self.definitions[key]` without expanding aliases.
                            if self.definitions.contains_key(&prev) {
                                continue;
                            }
                            if candidate_keys.len() >= max_reverse_alias_keys {
                                fallback_full_scan = true;
                                break;
                            }
                            if candidate_keys.insert(prev.clone()) {
                                if let Some(refs) = self.references.get(&prev) {
                                    refs.extend_into(&mut candidate_files);
                                }
                                queue.push_back((prev, depth + 1));
                            }
                        }
                        if fallback_full_scan {
                            break;
                        }
                    }
                    if fallback_full_scan {
                        break;
                    }
                }
            }
        }

        let mut matches: HashMap<(&str, &str), bool> = HashMap::new();
        let files_to_visit: Vec<(&Path, &File)> = if fallback_full_scan {
            self.files.iter().map(|(p, f)| (p.as_ref(), f)).collect()
        } else {
            candidate_files.into_iter().filter_map(|p| self.files.get(p.as_ref()).map(|f| (p.as_ref(), f))).collect()
        };
        let filter_ref_keys = !fallback_full_scan;
        for (file_path, file) in files_to_visit {
            let mut ranges = BTreeSet::new();
            let mut definitions = BTreeSet::new();
            let path_targets = target_ranges_by_path.get(file_path);
            for candidate in file.edges.definitions.iter().filter(|a| !is_empty(a.range)) {
                if path_targets.is_some_and(|rs| rs.contains(&candidate.range))
                    || (targets.is_empty() && file.scope == source.scope && keys.contains(candidate.key.as_str()))
                {
                    ranges.insert(candidate.range);
                    definitions.insert(candidate.range);
                }
            }
            for candidate in file.edges.references.iter().filter(|a| !is_empty(a.range)) {
                let key = candidate.key.as_str();
                if filter_ref_keys && !direct_keys.contains(key) && !candidate_keys.contains(key) {
                    continue;
                }
                let same = *matches.entry((key, file.scope.as_str())).or_insert_with(|| {
                    let resolved = self.scoped_targets(key, &file.scope);
                    resolved.iter().any(|target| targets.contains(target))
                        || (targets.is_empty()
                            && resolved.is_empty()
                            && file.scope == source.scope
                            && keys.contains(key))
                });
                if same {
                    ranges.insert(candidate.range);
                }
            }
            if !ranges.is_empty() {
                answer.files.push(IndexedAnchors {
                    path: file_path.to_path_buf(),
                    version: file.version,
                    hash: file.hash,
                    ranges: ranges.into_iter().collect(),
                    definitions: definitions.into_iter().collect(),
                });
            }
        }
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
            let was_covered = graph.files.contains_key(path);
            let prev_edges = graph.edges;
            let prev_capped = graph.edge_capped;
            let prev_warned = graph.edge_limit_warned;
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
            if was_covered && graph.edges >= prev_edges {
                graph.edge_capped = prev_capped;
                graph.edge_limit_warned = prev_warned;
            }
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
                    .filter(|g| g.instance.ptr_eq(&Arc::downgrade(&plugin)) && g.is_full());
                prepared
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, (path, _))| {
                        if !files.matches(path) {
                            return None;
                        }
                        if full_graph.is_some_and(|g| !g.files.contains_key(path.as_path())) {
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
                let active_chunk: Vec<usize> = {
                    let index = self.navigation.lock();
                    let full_graph = index
                        .projects
                        .get(&project_key)
                        .and_then(|g| g.get(plugin.id()))
                        .filter(|g| g.instance.ptr_eq(&Arc::downgrade(&plugin)) && g.is_full());
                    match full_graph {
                        Some(g) => chunk
                            .iter()
                            .copied()
                            .filter(|&idx| g.files.contains_key(prepared[idx].0.as_path()))
                            .collect(),
                        None => chunk.to_vec(),
                    }
                };
                if active_chunk.is_empty() {
                    continue;
                }
                let items: Vec<_> = active_chunk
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
                        for &idx in &active_chunk {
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
                    let was_covered = graph.files.contains_key(path.as_path());
                    let prev_edges = graph.edges;
                    let prev_capped = graph.edge_capped;
                    let prev_warned = graph.edge_limit_warned;
                    graph.remove(path);
                    if let Err(err) = validate_edges(plugin.id(), path, snap.text, &edges) {
                        tracing::warn!("{err}");
                        summary.skipped_invalid += 1;
                        continue;
                    }
                    if edges_are_empty(&edges) {
                        continue;
                    }
                    if graph.files.len() >= MAX_FILES && !graph.files.contains_key(path.as_path()) {
                        continue;
                    }
                    let new_edges =
                        edges.definitions.len() + edges.references.len() + edges.aliases.len() + edges.markers.len();
                    if graph.edges + new_edges > MAX_GRAPH_EDGES {
                        if !was_covered {
                            graph.edge_capped = true;
                        }
                        if !graph.edge_limit_warned {
                            graph.edge_limit_warned = true;
                            tracing::warn!(
                                plugin = %plugin.id(),
                                path = %path.display(),
                                "navigation association limit reached; skipping document"
                            );
                        } else {
                            tracing::debug!(
                                plugin = %plugin.id(),
                                path = %path.display(),
                                "navigation association limit reached; skipping document"
                            );
                        }
                        if was_covered {
                            summary.skipped_invalid += 1;
                        }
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
                    if was_covered && graph.edges >= prev_edges {
                        graph.edge_capped = prev_capped;
                        graph.edge_limit_warned = prev_warned;
                    }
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
                let local =
                    targets.iter().any(|t| graph.files.get(t.path.0.as_path()).is_some_and(|f| f.scope == file.scope));
                for target in targets.iter().take(256) {
                    let Some(target_file) = graph.files.get(target.path.0.as_path()) else {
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
            graph.collect_indexed_symbol(path, pos, &mut result);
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
                let Some(file) = graph.files.get(path.as_path()) else { continue };
                if version_of(path).is_some_and(|v| file.version != Some(v)) {
                    continue;
                }
                let prefixes = icons.entry(id).or_insert_with(|| marker_icons(plugin));
                let mut markers = vec![];
                for anchor in &file.edges.markers {
                    let candidates = graph.targets(&anchor.key);
                    let local = candidates
                        .iter()
                        .any(|t| graph.files.get(t.path.0.as_path()).is_some_and(|f| f.scope == file.scope));
                    let mut targets = vec![];
                    for target in candidates {
                        let Some(other) = graph.files.get(target.path.0.as_path()) else { continue };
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

    /// Verbatim brute-force reference matching `main`'s linear scan across every file and anchor.
    fn linear_indexed_symbol(graph: &Graph, path: &Path, pos: Pos) -> Option<IndexedSymbol> {
        let source = graph.files.get(path)?;
        let anchors: Vec<_> = source
            .edges
            .definitions
            .iter()
            .chain(&source.edges.references)
            .filter(|anchor| contains(anchor.range, pos))
            .collect();
        let primary = anchors.first()?;
        let keys: HashSet<_> = anchors.iter().map(|anchor| anchor.key.as_str()).collect();
        let targets: HashSet<_> = keys.iter().flat_map(|key| graph.scoped_targets(key, &source.scope)).collect();
        let mut answer = IndexedSymbol { range: primary.range, files: vec![] };
        for (p, file) in &graph.files {
            let mut ranges = BTreeSet::new();
            let mut definitions = BTreeSet::new();
            for candidate in file.edges.definitions.iter().filter(|a| !is_empty(a.range)) {
                if targets.contains(&Location::file(p.to_path_buf(), candidate.range))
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
                    path: p.to_path_buf(),
                    version: file.version,
                    hash: file.hash,
                    ranges: ranges.into_iter().collect(),
                    definitions: definitions.into_iter().collect(),
                });
            }
        }
        Some(answer)
    }

    fn assert_same_symbol(actual: Option<IndexedSymbol>, expected: Option<IndexedSymbol>, context: &str) {
        assert_eq!(actual.is_some(), expected.is_some(), "{context}: presence mismatch");
        let (Some(a), Some(e)) = (actual, expected) else { return };
        assert_eq!(a.range, e.range, "{context}: primary range");
        assert_eq!(a.files.len(), e.files.len(), "{context}: file count");
        for (af, ef) in a.files.iter().zip(&e.files) {
            assert_eq!(af.path, ef.path, "{context}: path order");
            assert_eq!(af.version, ef.version, "{context}: version");
            assert_eq!(af.hash, ef.hash, "{context}: hash");
            assert_eq!(af.ranges, ef.ranges, "{context}: ranges for {}", af.path.display());
            assert_eq!(af.definitions, ef.definitions, "{context}: definitions for {}", af.path.display());
        }
    }

    fn line_range(line: u32) -> Range {
        Range::new(Pos::new(line, 0), Pos::new(line, 6))
    }

    fn make_file(scope: &str, edges: Edges) -> File {
        File { version: Some(1), scope: scope.to_owned(), hash: snapshot_hash(scope), edges }
    }

    #[test]
    fn reverse_indexed_symbol_matches_linear_scan_across_aliases_cycles_scopes_and_updates() {
        let mut graph = Graph::default();
        // Multi-scope definitions, overlapping keys at the same range, multi-`#` targets,
        // alias chains, alias cycles, shadowed definitions, empty ranges, and unresolved refs.
        let p_def_a = PathBuf::from("/p/a/def.idx");
        let p_def_b = PathBuf::from("/p/b/def.idx");
        let p_alias = PathBuf::from("/p/a/aliases.idx");
        let p_multi_hash = PathBuf::from("/p/a/multi_hash.idx");
        let p_use_a = PathBuf::from("/p/a/use.idx");
        let p_use_b = PathBuf::from("/p/b/use.idx");
        let p_use_c = PathBuf::from("/p/c/use.idx");
        let p_shadow = PathBuf::from("/p/a/shadow.idx");

        graph.insert(
            p_def_a.clone(),
            make_file(
                "a",
                Edges {
                    definitions: vec![
                        Anchor { key: "base#item".into(), range: line_range(0) },
                        // Second key at the exact same range as `base#item`.
                        Anchor { key: "alt#item".into(), range: line_range(0) },
                        // Multi-`#` target key reached through `mh# -> ns#sub#`.
                        Anchor { key: "ns#sub#leaf".into(), range: line_range(1) },
                        // Empty-range definition (must be excluded from ranges/definitions).
                        Anchor { key: "base#item".into(), range: Range::new(Pos::new(2, 0), Pos::new(2, 0)) },
                    ],
                    references: vec![Anchor { key: "ghost#missing".into(), range: line_range(3) }],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );
        graph.insert(
            p_def_b.clone(),
            make_file(
                "b",
                Edges {
                    definitions: vec![Anchor { key: "base#item".into(), range: line_range(0) }],
                    references: vec![Anchor { key: "ghost#missing".into(), range: line_range(1) }],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );
        graph.insert(
            p_alias.clone(),
            make_file(
                "a",
                Edges {
                    definitions: vec![],
                    references: vec![],
                    aliases: vec![
                        Alias { prefix: "mid#".into(), target: "base#".into() },
                        Alias { prefix: "top#".into(), target: "mid#".into() },
                        // Cycle between `cyc1#` and `cyc2#`, plus branch to `base#`.
                        Alias { prefix: "cyc1#".into(), target: "cyc2#".into() },
                        Alias { prefix: "cyc2#".into(), target: "cyc1#".into() },
                        Alias { prefix: "cyc2#".into(), target: "base#".into() },
                        // Prefix containing an earlier `#` (unreachable by `find('#')`).
                        Alias { prefix: "bad#prefix#".into(), target: "base#".into() },
                    ],
                    markers: vec![],
                },
            ),
        );
        graph.insert(
            p_multi_hash.clone(),
            make_file(
                "a",
                Edges {
                    definitions: vec![],
                    references: vec![Anchor { key: "mh#leaf".into(), range: line_range(0) }],
                    aliases: vec![Alias { prefix: "mh#".into(), target: "ns#sub#".into() }],
                    markers: vec![],
                },
            ),
        );
        // `shadow#item` has its own definition, so even with `shadow# -> base#` it must not alias to `base#item`.
        graph.insert(
            p_shadow.clone(),
            make_file(
                "a",
                Edges {
                    definitions: vec![Anchor { key: "shadow#item".into(), range: line_range(0) }],
                    references: vec![Anchor { key: "shadow#item".into(), range: line_range(1) }],
                    aliases: vec![Alias { prefix: "shadow#".into(), target: "base#".into() }],
                    markers: vec![],
                },
            ),
        );
        graph.insert(
            p_use_a.clone(),
            make_file(
                "a",
                Edges {
                    definitions: vec![],
                    references: vec![
                        Anchor { key: "top#item".into(), range: line_range(0) },
                        Anchor { key: "cyc1#item".into(), range: line_range(1) },
                        Anchor { key: "alt#item".into(), range: line_range(2) },
                        Anchor { key: "ghost#missing".into(), range: line_range(3) },
                        Anchor { key: "bad#prefix#item".into(), range: line_range(4) },
                        Anchor { key: "base#item".into(), range: Range::new(Pos::new(5, 0), Pos::new(5, 0)) },
                    ],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );
        graph.insert(
            p_use_b.clone(),
            make_file(
                "b",
                Edges {
                    definitions: vec![],
                    references: vec![Anchor { key: "top#item".into(), range: line_range(0) }],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );
        graph.insert(
            p_use_c.clone(),
            make_file(
                "c",
                Edges {
                    definitions: vec![],
                    references: vec![
                        Anchor { key: "top#item".into(), range: line_range(0) },
                        Anchor { key: "ghost#missing".into(), range: line_range(1) },
                    ],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );

        let verify_all_anchors = |graph: &Graph, phase: &str| {
            for (path, file) in &graph.files {
                for anchor in file.edges.definitions.iter().chain(&file.edges.references) {
                    let pos = anchor.range.start;
                    let mut fast = None;
                    graph.collect_indexed_symbol(path, pos, &mut fast);
                    let expected = linear_indexed_symbol(graph, path, pos);
                    assert_same_symbol(fast, expected, &format!("{phase}: {} @ {:?}", path.display(), pos));
                }
            }
        };

        verify_all_anchors(&graph, "initial");

        // Replace alias file (dropping `top#` and `cyc1#`) and remove `p_use_b`, then re-verify parity.
        graph.insert(
            p_alias.clone(),
            make_file(
                "a",
                Edges {
                    definitions: vec![],
                    references: vec![],
                    aliases: vec![Alias { prefix: "mid#".into(), target: "base#".into() }],
                    markers: vec![],
                },
            ),
        );
        graph.remove(&p_use_b);
        verify_all_anchors(&graph, "after alias update and removal");
        assert!(!graph.reverse_aliases.contains_key("mid#"));
        assert!(!graph.reverse_aliases.contains_key("cyc1#"));
    }

    #[test]
    fn file_refs_promote_from_small_to_large_and_clean_up_on_remove() {
        let mut graph = Graph::default();
        let def_path = PathBuf::from("/p/def.idx");
        graph.insert(
            def_path.clone(),
            make_file(
                "app",
                Edges {
                    definitions: vec![Anchor { key: "hot#sym".into(), range: line_range(0) }],
                    references: vec![],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );
        let count = SMALL_FILE_REFS + 15;
        let mut ref_paths = Vec::with_capacity(count);
        for i in 0..count {
            let p = PathBuf::from(format!("/p/use_{i:03}.idx"));
            graph.insert(
                p.clone(),
                make_file(
                    "app",
                    Edges {
                        definitions: vec![],
                        // Duplicate reference key inside the same file must not duplicate entries.
                        references: vec![
                            Anchor { key: "hot#sym".into(), range: line_range(0) },
                            Anchor { key: "hot#sym".into(), range: line_range(1) },
                        ],
                        aliases: vec![],
                        markers: vec![],
                    },
                ),
            );
            ref_paths.push(p);
        }
        assert!(matches!(graph.references.get("hot#sym"), Some(FileRefs::Large(set)) if set.len() == count));

        let mut fast = None;
        graph.collect_indexed_symbol(&def_path, Pos::new(0, 1), &mut fast);
        let expected = linear_indexed_symbol(&graph, &def_path, Pos::new(0, 1));
        assert_same_symbol(fast, expected, "promoted hot key");

        for p in &ref_paths {
            graph.remove(p);
        }
        assert!(!graph.references.contains_key("hot#sym"), "empty key must be evicted from reverse index");
    }

    #[test]
    fn reverse_indexed_symbol_matches_linear_scan_under_randomized_mutations() {
        let mut state: u64 = 0x5eed_cafe_1234_5678;
        let mut next = || {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (state >> 32) as usize
        };
        let scopes = ["a", "b", "c"];
        let prefixes = ["p0#", "p1#", "p2#", "p3#", "p4#", "p5#", "p6#sub#", "p7#"];
        let names = ["x", "y", "z", "w"];
        let mut graph = Graph::default();

        for round in 0..3 {
            for i in 0..60 {
                let path = PathBuf::from(format!("/r/f_{i}.idx"));
                if round > 0 && next() % 4 == 0 {
                    graph.remove(&path);
                    continue;
                }
                let scope = scopes[next() % scopes.len()];
                let mut definitions = Vec::new();
                let mut references = Vec::new();
                let mut aliases = Vec::new();
                for d in 0..(next() % 4) {
                    let key = format!("{}{}", prefixes[next() % prefixes.len()], names[next() % names.len()]);
                    let range = if next() % 8 == 0 {
                        Range::new(Pos::new(d as u32, 0), Pos::new(d as u32, 0))
                    } else {
                        line_range(d as u32)
                    };
                    definitions.push(Anchor { key, range });
                }
                for r in 0..(next() % 6) {
                    let key = format!("{}{}", prefixes[next() % prefixes.len()], names[next() % names.len()]);
                    let range = if next() % 8 == 0 {
                        Range::new(Pos::new((10 + r) as u32, 0), Pos::new((10 + r) as u32, 0))
                    } else {
                        line_range((10 + r) as u32)
                    };
                    references.push(Anchor { key, range });
                }
                if next() % 3 == 0 {
                    let from = prefixes[next() % prefixes.len()];
                    let to = prefixes[next() % prefixes.len()];
                    aliases.push(Alias { prefix: from.into(), target: to.into() });
                }
                graph.insert(path, make_file(scope, Edges { definitions, references, aliases, markers: vec![] }));
            }
            for (path, file) in &graph.files {
                for anchor in file.edges.definitions.iter().chain(&file.edges.references) {
                    let pos = anchor.range.start;
                    let mut fast = None;
                    graph.collect_indexed_symbol(path, pos, &mut fast);
                    let expected = linear_indexed_symbol(&graph, path, pos);
                    assert_same_symbol(fast, expected, &format!("round {round}: {} @ {:?}", path.display(), pos));
                }
            }
        }
    }

    #[test]
    fn reverse_indexed_symbol_matches_linear_scan_at_truncation_and_fallback_boundaries() {
        // 1. 63-, 64-, and 65-hop alias chains (`seen.len() >= 64` boundary in `targets()`).
        let mut chain = Graph::default();
        let def_path = PathBuf::from("/chain/def.idx");
        chain.insert(
            def_path.clone(),
            make_file(
                "app",
                Edges {
                    definitions: vec![Anchor { key: "h0#sym".into(), range: line_range(0) }],
                    references: vec![],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );
        let mut aliases = Vec::new();
        for hop in 1..=66 {
            aliases.push(Alias { prefix: format!("h{hop}#"), target: format!("h{}#", hop - 1) });
        }
        chain.insert(
            PathBuf::from("/chain/aliases.idx"),
            make_file("app", Edges { definitions: vec![], references: vec![], aliases, markers: vec![] }),
        );
        let mut hop_paths = Vec::new();
        for hop in [62usize, 63, 64, 65] {
            let p = PathBuf::from(format!("/chain/use_{hop}.idx"));
            chain.insert(
                p.clone(),
                make_file(
                    "app",
                    Edges {
                        definitions: vec![],
                        references: vec![Anchor { key: format!("h{hop}#sym"), range: line_range(0) }],
                        aliases: vec![],
                        markers: vec![],
                    },
                ),
            );
            hop_paths.push((hop, p));
        }
        for (label, path) in [
            ("def", &def_path),
            ("hop62", &hop_paths[0].1),
            ("hop63", &hop_paths[1].1),
            ("hop64", &hop_paths[2].1),
            ("hop65", &hop_paths[3].1),
        ] {
            let mut fast = None;
            chain.collect_indexed_symbol(path, Pos::new(0, 1), &mut fast);
            let expected = linear_indexed_symbol(&chain, path, Pos::new(0, 1));
            assert_same_symbol(fast, expected, label);
        }
        // Also exercise the `fallback_full_scan` branch explicitly with a low expansion limit.
        let mut fallback = None;
        chain.collect_indexed_symbol_with_limit(&def_path, Pos::new(0, 1), 4, &mut fallback);
        assert_same_symbol(fallback, linear_indexed_symbol(&chain, &def_path, Pos::new(0, 1)), "fallback_full_scan");

        // 2. >64 aliases on a single prefix (`aliases.iter().take(64)` truncation boundary).
        let mut fanout = Graph::default();
        let mut fan_aliases = Vec::new();
        for i in 0..70 {
            let p = PathBuf::from(format!("/fan/def_{i:03}.idx"));
            fanout.insert(
                p,
                make_file(
                    "app",
                    Edges {
                        definitions: vec![Anchor { key: format!("t{i}#sym"), range: line_range(0) }],
                        references: vec![],
                        aliases: vec![],
                        markers: vec![],
                    },
                ),
            );
            fan_aliases.push(Alias { prefix: "broad#".into(), target: format!("t{i}#") });
        }
        fanout.insert(
            PathBuf::from("/fan/aliases.idx"),
            make_file("app", Edges { definitions: vec![], references: vec![], aliases: fan_aliases, markers: vec![] }),
        );
        let fan_ref = PathBuf::from("/fan/use.idx");
        fanout.insert(
            fan_ref.clone(),
            make_file(
                "app",
                Edges {
                    definitions: vec![],
                    references: vec![Anchor { key: "broad#sym".into(), range: line_range(0) }],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );
        for (label, path) in [
            ("fan_ref", fan_ref),
            ("fan_def_in_64", PathBuf::from("/fan/def_010.idx")),
            ("fan_def_past_64", PathBuf::from("/fan/def_068.idx")),
        ] {
            let mut fast = None;
            fanout.collect_indexed_symbol(&path, Pos::new(0, 1), &mut fast);
            assert_same_symbol(fast, linear_indexed_symbol(&fanout, &path, Pos::new(0, 1)), label);
        }

        // 3. >256 definitions on a single key (`locations.iter().take(256)` truncation boundary).
        let mut crowded = Graph::default();
        for i in 0..270 {
            let p = PathBuf::from(format!("/crowd/d_{i:03}.idx"));
            crowded.insert(
                p,
                make_file(
                    "app",
                    Edges {
                        definitions: vec![Anchor { key: "many#sym".into(), range: line_range(0) }],
                        references: vec![],
                        aliases: vec![],
                        markers: vec![],
                    },
                ),
            );
        }
        let crowd_ref = PathBuf::from("/crowd/use.idx");
        crowded.insert(
            crowd_ref.clone(),
            make_file(
                "app",
                Edges {
                    definitions: vec![],
                    references: vec![Anchor { key: "many#sym".into(), range: line_range(0) }],
                    aliases: vec![],
                    markers: vec![],
                },
            ),
        );
        for (label, path) in [
            ("crowd_ref", crowd_ref),
            ("crowd_def_0", PathBuf::from("/crowd/d_000.idx")),
            ("crowd_def_265", PathBuf::from("/crowd/d_265.idx")),
        ] {
            let mut fast = None;
            crowded.collect_indexed_symbol(&path, Pos::new(0, 1), &mut fast);
            assert_same_symbol(fast, linear_indexed_symbol(&crowded, &path, Pos::new(0, 1)), label);
        }
    }
}
