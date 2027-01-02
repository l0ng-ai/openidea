//! Import candidates for a name from a Python interpreter's installed packages (PyCharm's
//! "Import this name" for library symbols). basedpyright offers import fixes for the project's
//! own symbols and the standard library only; this index covers `site-packages`.
//!
//! The module walk finds `import name` and `from package import submodule` without reading files; the
//! symbol pass reads every public module once (`__all__`, else its public top-level definitions,
//! [`Syntax::python_exports`]). Until it is done, a lookup parses only the files containing the
//! name, with the same result. Indexes are shared by every request for the same folders and
//! rebuilt in the background when one of the folders changes: installing, upgrading or removing
//! a package adds or removes entries there (its `.dist-info` at least).

use ide_core::CancellationToken;
use ide_core::LanguageId;
use ide_language::{ClassBases, Syntax};
use parking_lot::{Condvar, Mutex};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// Modules read at most: a very large environment is indexed in part rather than for minutes.
const MAX_MODULES: usize = 60_000;
/// Package nesting below `site-packages` that is still walked.
const MAX_DEPTH: usize = 8;
/// Candidates returned for one name.
const MAX_CANDIDATES: usize = 10;
/// Class-hierarchy query results kept per [`PythonLibraries`].
const MAX_CLASS_QUERIES: usize = 64;
/// Exporter lookups kept per [`ModuleIndex`] while the symbol pass builds.
const MAX_CACHED_NAME_LOOKUPS: usize = 64;

/// An import that binds a name: `from module import name`, or `import module` without `name`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonImportCandidate {
    pub module: String,
    pub name: Option<String>,
}

/// The public names of the modules below some `site-packages` folders.
#[derive(Clone, Debug, Default)]
pub struct PythonLibraryIndex {
    modules: Vec<String>,
    /// Name → the modules exporting it (indexes into `modules`).
    names: HashMap<String, Vec<u32>>,
    /// Importable top-level modules and packages.
    top_level: HashSet<String>,
}

/// A module found on disk and the file its names are read from (none for an extension module
/// without a stub).
struct Source {
    module: String,
    file: Option<PathBuf>,
    /// A folder without `__init__` holding modules: `from google import protobuf`, not `import google`.
    namespace: bool,
}

impl PythonLibraryIndex {
    /// Indexes the modules of `roots`, in `sys.path` order (the first folder holding a top-level
    /// name wins). None when `cancel` fired first.
    pub fn scan(roots: &[PathBuf], syntax: &Syntax, cancel: &CancellationToken) -> Option<Self> {
        let sources = walk_roots(roots, cancel)?;
        let index = Self::module_index(&sources);
        let exports = Self::exports(&sources, syntax, cancel)?;
        Some(Self::with_exports(index, exports))
    }

    /// The module walk alone: top-level modules and `from package import submodule` candidates,
    /// without reading any module file.
    fn module_index(sources: &[Source]) -> Self {
        let mut index = Self::default();
        let ids: HashMap<&str, u32> = sources.iter().enumerate().map(|(i, s)| (s.module.as_str(), i as u32)).collect();
        for source in sources {
            let module = &source.module;
            index.modules.push(module.clone());
            match module.rsplit_once('.') {
                // `from matplotlib import pyplot`
                Some((parent, last)) => {
                    if let Some(&parent) = ids.get(parent) {
                        index.names.entry(last.to_owned()).or_default().push(parent);
                    }
                }
                None if !source.namespace => {
                    index.top_level.insert(module.clone());
                }
                None => {}
            }
        }
        index.sort_names();
        index
    }

    /// The public names of every source, read and parsed in parallel.
    fn exports(sources: &[Source], syntax: &Syntax, cancel: &CancellationToken) -> Option<Vec<Vec<String>>> {
        let exports: Vec<Vec<String>> = sources
            .par_iter()
            .map(|s| match &s.file {
                Some(file) if !cancel.is_cancelled() => std::fs::metadata(file)
                    .ok()
                    .filter(|m| m.len() <= crate::MAX_SYMBOL_FILE)
                    .and_then(|_| std::fs::read_to_string(file).ok())
                    .map(|text| syntax.python_exports(&text))
                    .unwrap_or_default(),
                _ => Vec::new(),
            })
            .collect();
        if cancel.is_cancelled() { None } else { Some(exports) }
    }

    /// The modules of `sources` that export `name`: only files containing it are parsed, so the
    /// first lookup of one name need not wait for every module to be parsed.
    fn exporters(sources: &[Source], name: &str, syntax: &Syntax, cancel: &CancellationToken) -> Option<Vec<u32>> {
        if name.is_empty() {
            return Some(Vec::new());
        }
        if cancel.is_cancelled() {
            return None;
        }
        let found: Vec<u32> = sources
            .par_iter()
            .enumerate()
            .filter_map(|(i, source)| {
                if cancel.is_cancelled() {
                    return None;
                }
                let file = source.file.as_ref()?;
                std::fs::metadata(file)
                    .ok()
                    .filter(|m| m.len() <= crate::MAX_SYMBOL_FILE)
                    .and_then(|_| std::fs::read_to_string(file).ok())
                    .filter(|text| contains_word(text, name))
                    .is_some_and(|text| syntax.python_exports(&text).iter().any(|n| n == name))
                    .then_some(i as u32)
            })
            .collect();
        if cancel.is_cancelled() { None } else { Some(found) }
    }

    fn with_exports(mut index: Self, exports: Vec<Vec<String>>) -> Self {
        for (i, names) in exports.into_iter().enumerate() {
            for name in names {
                index.names.entry(name).or_default().push(i as u32);
            }
        }
        index.sort_names();
        index
    }

    fn sort_names(&mut self) {
        for modules in self.names.values_mut() {
            modules.sort_unstable();
            modules.dedup();
        }
    }

    /// The imports that bind `name`: `import name` for a top-level module, then the modules that
    /// export it, the shortest module path first (a package re-exporting a name before the
    /// submodule defining it).
    pub fn candidates(&self, name: &str) -> Vec<PythonImportCandidate> {
        self.candidates_with(name, &[])
    }

    /// [`Self::candidates`] plus the modules `extra` that export `name`.
    fn candidates_with(&self, name: &str, extra: &[u32]) -> Vec<PythonImportCandidate> {
        let mut out = Vec::new();
        if self.top_level.contains(name) {
            out.push(PythonImportCandidate { module: name.to_owned(), name: None });
        }
        let mut ids: Vec<u32> = self.names.get(name).into_iter().flatten().copied().collect();
        ids.extend_from_slice(extra);
        ids.sort_unstable();
        ids.dedup();
        let mut modules: Vec<&String> = ids.into_iter().map(|i| &self.modules[i as usize]).collect();
        let key = |m: &String| (m.matches('.').count(), m.len());
        modules.sort_by(|a, b| key(a).cmp(&key(b)).then_with(|| a.cmp(b)));
        out.extend(
            modules.into_iter().map(|m| PythonImportCandidate { module: m.clone(), name: Some(name.to_owned()) }),
        );
        out.truncate(MAX_CANDIDATES);
        out
    }
}

/// The walked modules and their module-only index, before any module file is parsed.
struct ModuleIndex {
    sources: Vec<Source>,
    index: PythonLibraryIndex,
    /// Name → the modules exporting it, as looked up while the symbol pass builds; cleared when
    /// full so repeated lookups of a name need not re-read its files.
    exporters: Mutex<HashMap<String, Vec<u32>>>,
}

impl ModuleIndex {
    fn from_sources(sources: Vec<Source>) -> Self {
        let index = PythonLibraryIndex::module_index(&sources);
        Self { sources, index, exporters: Mutex::new(HashMap::new()) }
    }

    /// The candidates of the finished index, without waiting for the symbol pass: `name` is looked
    /// up in the files that contain it. A name can be a module and a symbol (`import tqdm`,
    /// `from tqdm import tqdm`), so a module found by the walk alone is not the whole answer.
    /// None when `cancel` fired first.
    fn candidates(
        &self,
        name: &str,
        syntax: &Syntax,
        cancel: &CancellationToken,
    ) -> Option<Vec<PythonImportCandidate>> {
        if cancel.is_cancelled() {
            return None;
        }
        let cached = self.exporters.lock().get(name).cloned();
        let exporters = match cached {
            Some(exporters) => exporters,
            None => {
                let exporters = PythonLibraryIndex::exporters(&self.sources, name, syntax, cancel)?;
                let mut cache = self.exporters.lock();
                if !cache.contains_key(name) {
                    if cache.len() >= MAX_CACHED_NAME_LOOKUPS {
                        cache.clear();
                    }
                    cache.insert(name.to_owned(), exporters.clone());
                }
                exporters
            }
        };
        Some(self.index.candidates_with(name, &exporters))
    }
}

/// The classes below `roots` (`site-packages` folders) that are named `name` or write it as a base,
/// private modules included. Only files containing the name are parsed. A module with a stub beside
/// it answers from its source. None when `cancel` fired.
fn classes_related_to_uncached(
    roots: &[PathBuf],
    name: &str,
    syntax: &Syntax,
    cancel: &CancellationToken,
) -> Option<Vec<(PathBuf, ClassBases)>> {
    let mut files = Vec::new();
    for root in roots {
        let walk = ignore::WalkBuilder::new(root)
            .standard_filters(false)
            .filter_entry(|e| e.file_name() != "__pycache__")
            .build();
        for entry in walk.flatten() {
            if cancel.is_cancelled() {
                return None;
            }
            let path = entry.path();
            let source = match path.extension().and_then(std::ffi::OsStr::to_str) {
                Some("py") => true,
                Some("pyi") => !path.with_extension("py").is_file(),
                _ => false,
            };
            if source && files.len() < MAX_MODULES {
                files.push(entry.into_path());
            }
        }
    }
    let python = LanguageId::new("python");
    let mut found: Vec<(PathBuf, ClassBases)> = files
        .into_par_iter()
        .flat_map_iter(|file| {
            let text = (!cancel.is_cancelled()
                && std::fs::metadata(&file).is_ok_and(|m| m.len() <= crate::MAX_SYMBOL_FILE))
            .then(|| std::fs::read_to_string(&file).ok())
            .flatten()
            .filter(|text| text.contains(name));
            let classes = text.map(|text| syntax.class_bases(&python, &text)).unwrap_or_default();
            classes
                .into_iter()
                .filter(|class| class.name == name || class.bases.iter().any(|base| base == name))
                .map(|class| (file.clone(), class))
                .collect::<Vec<_>>()
        })
        .collect();
    if cancel.is_cancelled() {
        return None;
    }
    found.sort_by(|(a, x), (b, y)| a.cmp(b).then(x.line.cmp(&y.line)));
    Some(found)
}

/// Walks `roots` in `sys.path` order, dropping modules shadowed by an earlier folder. None when
/// `cancel` fired first.
fn walk_roots(roots: &[PathBuf], cancel: &CancellationToken) -> Option<Vec<Source>> {
    let mut sources = Vec::new();
    let mut taken = HashSet::new();
    for root in roots {
        let mut found = Vec::new();
        walk(root, "", 0, &mut found, cancel);
        for source in found {
            let top = source.module.split('.').next().unwrap_or_default();
            // A package shadowed by an earlier folder is not importable from this one.
            if taken.contains(top) || sources.len() >= MAX_MODULES {
                continue;
            }
            sources.push(source);
        }
        // Namespace packages span folders (`google.protobuf` here, `google.api` there).
        taken.extend(sources.iter().filter(|s| !s.namespace && !s.module.contains('.')).map(|s| s.module.clone()));
    }
    if cancel.is_cancelled() { None } else { Some(sources) }
}

/// Whether `text` contains `name` as a whole identifier (or as the exact content of a plain
/// string literal, whose quotes are boundaries), using the `is_public` alphabet.
fn contains_word(text: &str, name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let word_char = |c: char| c.is_alphanumeric() || c == '_';
    text.match_indices(name).any(|(at, _)| {
        let before = text[..at].chars().next_back();
        let after = text[at + name.len()..].chars().next();
        !before.is_some_and(word_char) && !after.is_some_and(word_char)
    })
}

/// A Python identifier that is not private (`_name`).
fn public_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_alphabetic()) && chars.all(|c| c == '_' || c.is_alphanumeric())
}

/// The public modules below `dir` (the package `prefix`, empty for a `site-packages` folder).
fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<Source>, cancel: &CancellationToken) {
    if depth > MAX_DEPTH || out.len() >= MAX_MODULES || cancel.is_cancelled() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    // Module name → (`.py`, `.pyi`, extension module); packages → their folder.
    let mut files: BTreeMap<String, (Option<PathBuf>, Option<PathBuf>, bool)> = BTreeMap::new();
    let mut packages: BTreeMap<String, PathBuf> = BTreeMap::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            // `pkg-stubs` (PEP 561 stub-only package) holds the stubs of `pkg`.
            let name = if depth == 0 { file_name.strip_suffix("-stubs").unwrap_or(&file_name) } else { &file_name };
            if public_identifier(name) && !matches!(name, "test" | "tests") {
                let stubs = name.len() != file_name.len();
                // Stubs win over the package itself.
                if stubs || !packages.contains_key(name) {
                    packages.insert(name.to_owned(), path);
                }
            }
            continue;
        }
        let (stem, kind) = if let Some(stem) = file_name.strip_suffix(".pyi") {
            (stem, 1)
        } else if let Some(stem) = file_name.strip_suffix(".py") {
            (stem, 0)
        } else if file_name.ends_with(".so") || file_name.ends_with(".pyd") {
            // `name.cpython-313-darwin.so`, `name.abi3.so`, `name.pyd`
            (file_name.split('.').next().unwrap_or_default(), 2)
        } else {
            continue;
        };
        if !public_identifier(stem) {
            continue;
        }
        let slot = files.entry(stem.to_owned()).or_default();
        match kind {
            0 => slot.0 = Some(path),
            1 => slot.1 = Some(path),
            _ => slot.2 = true,
        }
    }
    let qualified = |name: &str| if prefix.is_empty() { name.to_owned() } else { format!("{prefix}.{name}") };
    for (name, (py, pyi, extension)) in files {
        if out.len() >= MAX_MODULES {
            return;
        }
        if packages.contains_key(&name) {
            continue;
        }
        let file = pyi.or(py);
        if file.is_some() || extension {
            out.push(Source { module: qualified(&name), file, namespace: false });
        }
    }
    for (name, path) in packages {
        let init = ["__init__.pyi", "__init__.py"].iter().map(|f| path.join(f)).find(|p| p.is_file());
        let module = qualified(&name);
        let at = out.len();
        let package = init.is_some();
        out.push(Source { module: module.clone(), file: init, namespace: !package });
        walk(&path, &module, depth + 1, out, cancel);
        // A folder without `__init__` is a namespace package only when it holds modules.
        if !package && out.len() == at + 1 {
            out.pop();
        }
    }
}

/// A cached class-hierarchy lookup and the root mtimes it was computed from.
struct CachedClasses {
    stamp: Vec<Option<SystemTime>>,
    found: Arc<Vec<(PathBuf, ClassBases)>>,
}

/// The indexes of every set of `site-packages` folders asked for, shared by all requests.
#[derive(Default)]
pub struct PythonLibraries {
    builds: Mutex<HashMap<Vec<PathBuf>, Arc<Build>>>,
    classes: Mutex<BTreeMap<(Vec<PathBuf>, String), CachedClasses>>,
}

enum BuildState {
    /// The module walk is still running.
    Pending,
    /// The module walk finished; the symbol pass is still running.
    Modules(Arc<ModuleIndex>),
    /// The build finished (None when it failed or was cancelled).
    Finished(Option<Arc<PythonLibraryIndex>>),
}

struct Build {
    /// Modification times of the folders when the build started.
    stamp: Vec<Option<SystemTime>>,
    state: Mutex<BuildState>,
    done: Condvar,
    cancel: CancellationToken,
}

impl Build {
    fn modules(&self, modules: Arc<ModuleIndex>) {
        {
            let mut state = self.state.lock();
            if self.cancel.is_cancelled() || !matches!(&*state, BuildState::Pending) {
                return;
            }
            *state = BuildState::Modules(modules);
        }
        self.done.notify_all();
    }

    fn finish(&self, index: Option<PythonLibraryIndex>) {
        *self.state.lock() = BuildState::Finished(index.map(Arc::new));
        self.done.notify_all();
    }
}

/// Marks a build finished even when the indexing thread panics.
struct Finish(Arc<Build>);

impl Drop for Finish {
    fn drop(&mut self) {
        let mut state = self.0.state.lock();
        if !matches!(&*state, BuildState::Finished(_)) {
            *state = BuildState::Finished(None);
            drop(state);
            self.0.done.notify_all();
        }
    }
}

impl PythonLibraries {
    /// The index of `roots`. The first request, and the first after a folder changed, starts a
    /// build on its own thread; a request only waits for it, until `cancel` fires (None then).
    pub fn index(
        &self,
        roots: &[PathBuf],
        syntax: &Arc<Syntax>,
        cancel: &CancellationToken,
    ) -> Option<Arc<PythonLibraryIndex>> {
        if roots.is_empty() {
            return Some(Arc::default());
        }
        let build = self.build(roots, syntax);
        let mut state = build.state.lock();
        loop {
            if let BuildState::Finished(index) = &*state {
                return index.clone();
            }
            if cancel.is_cancelled() {
                return None;
            }
            build.done.wait_for(&mut state, Duration::from_millis(50));
        }
    }

    /// The import candidates of `name`. While the full index builds, they come from the module walk
    /// and the files containing `name`; later requests answer from the finished index. None when
    /// `cancel` fired first.
    pub fn candidates(
        &self,
        roots: &[PathBuf],
        syntax: &Arc<Syntax>,
        name: &str,
        cancel: &CancellationToken,
    ) -> Option<Vec<PythonImportCandidate>> {
        if roots.is_empty() {
            return Some(Vec::new());
        }
        let build = self.build(roots, syntax);
        let modules = {
            let mut state = build.state.lock();
            loop {
                match &*state {
                    BuildState::Finished(index) => return index.as_ref().map(|index| index.candidates(name)),
                    BuildState::Modules(modules) => break modules.clone(),
                    BuildState::Pending => {}
                }
                if cancel.is_cancelled() {
                    return None;
                }
                build.done.wait_for(&mut state, Duration::from_millis(50));
            }
        };
        modules.candidates(name, syntax, cancel)
    }

    /// The classes below `roots` named `name` or writing it as a base. Results are cached per
    /// roots and name until a root folder's modification time changes.
    pub fn classes_related_to(
        &self,
        roots: &[PathBuf],
        name: &str,
        syntax: &Syntax,
        cancel: &CancellationToken,
    ) -> Vec<(PathBuf, ClassBases)> {
        if roots.is_empty() || cancel.is_cancelled() {
            return Vec::new();
        }
        let stamp = stamp(roots);
        let key = (roots.to_vec(), name.to_owned());
        {
            let cache = self.classes.lock();
            if let Some(cached) = cache.get(&key)
                && cached.stamp == stamp
            {
                return cached.found.as_ref().clone();
            }
        }
        let Some(found) = classes_related_to_uncached(roots, name, syntax, cancel) else {
            return Vec::new();
        };
        let found = Arc::new(found);
        let mut cache = self.classes.lock();
        if cache.len() >= MAX_CLASS_QUERIES {
            let oldest = cache.keys().next().cloned();
            if let Some(oldest) = oldest {
                cache.remove(&oldest);
            }
        }
        cache.insert(key, CachedClasses { stamp, found: found.clone() });
        found.as_ref().clone()
    }

    fn build(&self, roots: &[PathBuf], syntax: &Arc<Syntax>) -> Arc<Build> {
        let stamp = stamp(roots);
        let mut builds = self.builds.lock();
        if let Some(build) = builds.get(roots).filter(|b| b.stamp == stamp) {
            return build.clone();
        }
        let build = Arc::new(Build {
            stamp,
            state: Mutex::new(BuildState::Pending),
            done: Condvar::new(),
            cancel: CancellationToken::new(),
        });
        if let Some(old) = builds.insert(roots.to_vec(), build.clone()) {
            old.cancel.cancel();
        }
        let (job, roots, syntax) = (Finish(build.clone()), roots.to_vec(), syntax.clone());
        // When the thread cannot start, dropping `job` finishes the build without an index.
        let _ = std::thread::Builder::new().name("python-library-index".into()).spawn(move || {
            let Some(sources) = walk_roots(&roots, &job.0.cancel) else {
                job.0.finish(None);
                return;
            };
            let modules = Arc::new(ModuleIndex::from_sources(sources));
            job.0.modules(modules.clone());
            let Some(exports) = PythonLibraryIndex::exports(&modules.sources, &syntax, &job.0.cancel) else {
                job.0.finish(None);
                return;
            };
            let index = PythonLibraryIndex::with_exports(modules.index.clone(), exports);
            job.0.finish(Some(index));
        });
        build
    }
}

fn stamp(roots: &[PathBuf]) -> Vec<Option<SystemTime>> {
    roots.iter().map(|r| std::fs::metadata(r).and_then(|m| m.modified()).ok()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn classes_related_to_a_name_come_from_every_module() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "core/_models.py", "class Chat:\n    pass\n");
        write(
            root,
            "openai/chat.py",
            "from core import Chat\n\nclass OpenAI(Chat):\n    pass\n\nclass Other:\n    pass\n",
        );
        write(root, "openai/chat.pyi", "class OpenAI(Chat): ...\n");
        write(root, "native/chat.pyi", "class Native(core.Chat): ...\n");
        write(root, "openai/__pycache__/x.py", "class Cached(Chat): ...\n");
        write(root, "openai/words.py", "# Chat\nclass ChatHistory(Base): ...\n");
        let roots = [root.to_path_buf()];
        let libraries = PythonLibraries::default();
        let find = |cancel: &CancellationToken| -> Vec<(String, String, u32)> {
            libraries
                .classes_related_to(&roots, "Chat", &Syntax::new(), cancel)
                .into_iter()
                .map(|(path, class)| {
                    (path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"), class.name, class.line)
                })
                .collect()
        };
        let hit = |path: &str, name: &str, line| (path.to_owned(), name.to_owned(), line);
        assert_eq!(
            find(&CancellationToken::new()),
            [
                hit("core/_models.py", "Chat", 0),
                hit("native/chat.pyi", "Native", 0),
                hit("openai/chat.py", "OpenAI", 2)
            ]
        );
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(find(&cancelled).is_empty());
    }

    #[test]
    fn class_queries_are_cached_until_a_root_changes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "core/models.py", "class Chat:\n    pass\n");
        write(root, "vendor/chat.py", "class Other:\n    pass\n");
        let roots = [root.to_path_buf()];
        let (libraries, syntax, cancel) = (PythonLibraries::default(), Syntax::new(), CancellationToken::new());
        let names = |found: Vec<(PathBuf, ClassBases)>| -> Vec<String> {
            found
                .into_iter()
                .map(|(path, class)| {
                    let rel = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
                    format!("{rel}:{}", class.name)
                })
                .collect()
        };
        assert_eq!(names(libraries.classes_related_to(&roots, "Chat", &syntax, &cancel)), ["core/models.py:Chat"]);

        // A file changed inside an existing package is not seen while the root's stamp is unchanged.
        write(root, "vendor/chat.py", "from core.models import Chat\nclass Vendor(Chat):\n    pass\n");
        assert_eq!(names(libraries.classes_related_to(&roots, "Chat", &syntax, &cancel)), ["core/models.py:Chat"]);

        // A new top-level entry changes the folder's modification time and invalidates the cache.
        std::thread::sleep(Duration::from_millis(20));
        write(root, "newpkg/__init__.py", "");
        #[cfg(unix)]
        fs::File::open(root).unwrap().set_modified(SystemTime::now() + Duration::from_secs(5)).ok();
        assert_eq!(
            names(libraries.classes_related_to(&roots, "Chat", &syntax, &cancel)),
            ["core/models.py:Chat", "vendor/chat.py:Vendor"]
        );

        // A cancelled query neither answers nor fills the cache.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(libraries.classes_related_to(&roots, "Vendor", &syntax, &cancelled).is_empty());
        assert_eq!(names(libraries.classes_related_to(&roots, "Vendor", &syntax, &cancel)), ["vendor/chat.py:Vendor"]);
    }

    #[test]
    fn class_query_cache_is_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "mod.py", "class Chat:\n    pass\n");
        let roots = [root.to_path_buf()];
        let (libraries, syntax, cancel) = (PythonLibraries::default(), Syntax::new(), CancellationToken::new());
        for i in 0..(MAX_CLASS_QUERIES + 8) {
            assert!(libraries.classes_related_to(&roots, &format!("Missing{i}"), &syntax, &cancel).is_empty());
        }
        assert!(libraries.classes.lock().len() <= MAX_CLASS_QUERIES);
    }

    fn describe(found: Vec<PythonImportCandidate>) -> Vec<String> {
        found
            .into_iter()
            .map(|c| match c.name {
                Some(name) => format!("from {} import {name}", c.module),
                None => format!("import {}", c.module),
            })
            .collect()
    }

    fn candidates(index: &PythonLibraryIndex, name: &str) -> Vec<String> {
        describe(index.candidates(name))
    }

    /// The shapes of the report: a name re-exported by a package's `__all__` from a submodule,
    /// and names defined in a public submodule only.
    fn site_packages() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "langchain/__init__.py", "");
        write(
            root,
            "langchain/agents/__init__.py",
            "from langchain.agents.factory import create_agent\n__all__ = ['create_agent']\n",
        );
        write(root, "langchain/agents/factory.py", "def create_agent(): pass\ndef _private(): pass\n");
        write(root, "matplotlib/__init__.py", "def use(): pass\n");
        write(root, "matplotlib/figure.py", "class Figure: pass\nclass SubFigure: pass\n");
        write(root, "matplotlib/colors.py", "class Normalize: pass\n");
        write(root, "matplotlib/pyplot.py", "def figure(): pass\n");
        write(root, "matplotlib/_private_module.py", "class Hidden: pass\n");
        write(root, "matplotlib/tests/test_figure.py", "class Figure: pass\n");
        write(root, "numpy/__init__.pyi", "class ndarray: ...\n");
        write(root, "numpy/__init__.py", "class ndarray: pass\nclass only_in_source: pass\n");
        write(root, "six.py", "def add_metaclass(): pass\n");
        write(root, "_cffi_backend.cpython-313-darwin.so", "");
        write(root, "orjson.cpython-313-x86_64-linux-gnu.so", "");
        write(root, "requests-stubs/__init__.pyi", "def get(url: str) -> None: ...\n");
        write(root, "requests/__init__.py", "def get(url): pass\ndef untyped(): pass\n");
        write(root, "google/protobuf/__init__.py", "");
        write(root, "google/protobuf/message.py", "class Message: pass\n");
        write(root, "langchain-1.0.dist-info/METADATA", "");
        dir
    }

    fn scan(roots: &[PathBuf]) -> PythonLibraryIndex {
        PythonLibraryIndex::scan(roots, &Syntax::new(), &CancellationToken::new()).unwrap()
    }

    #[test]
    fn indexes_the_public_names_of_installed_modules() {
        let dir = site_packages();
        let index = scan(&[dir.path().to_path_buf()]);
        assert_eq!(
            candidates(&index, "create_agent"),
            ["from langchain.agents import create_agent", "from langchain.agents.factory import create_agent"]
        );
        assert_eq!(candidates(&index, "Figure"), ["from matplotlib.figure import Figure"]);
        assert_eq!(candidates(&index, "Normalize"), ["from matplotlib.colors import Normalize"]);
        assert_eq!(candidates(&index, "pyplot"), ["from matplotlib import pyplot"]);
        assert_eq!(candidates(&index, "add_metaclass"), ["from six import add_metaclass"]);
        assert_eq!(candidates(&index, "Message"), ["from google.protobuf.message import Message"]);
        // Top-level modules and extension modules are imported as a whole.
        assert_eq!(candidates(&index, "matplotlib"), ["import matplotlib"]);
        assert_eq!(candidates(&index, "orjson"), ["import orjson"]);
        assert_eq!(candidates(&index, "six"), ["import six"]);
        // A namespace package is not offered; its subpackage is.
        assert_eq!(candidates(&index, "google"), Vec::<String>::new());
        assert_eq!(candidates(&index, "protobuf"), ["from google import protobuf"]);
    }

    #[test]
    fn leaves_out_private_and_test_modules_and_prefers_stubs() {
        let dir = site_packages();
        let index = scan(&[dir.path().to_path_buf()]);
        for hidden in ["_private", "Hidden", "_cffi_backend", "_private_module", "tests", "only_in_source", "untyped"] {
            assert_eq!(candidates(&index, hidden), Vec::<String>::new(), "{hidden}");
        }
        assert_eq!(candidates(&index, "ndarray"), ["from numpy import ndarray"]);
        assert_eq!(candidates(&index, "get"), ["from requests import get"]);
    }

    #[test]
    fn an_earlier_folder_shadows_a_package_of_a_later_one() {
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        write(first.path(), "pkg/__init__.py", "def new(): pass\n");
        write(second.path(), "pkg/__init__.py", "def old(): pass\n");
        write(second.path(), "other.py", "def thing(): pass\n");
        let index = scan(&[first.path().to_path_buf(), second.path().to_path_buf()]);
        assert_eq!(candidates(&index, "new"), ["from pkg import new"]);
        assert_eq!(candidates(&index, "old"), Vec::<String>::new());
        assert_eq!(candidates(&index, "thing"), ["from other import thing"]);
    }

    #[test]
    fn a_cancelled_scan_has_no_result() {
        let dir = site_packages();
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(PythonLibraryIndex::scan(&[dir.path().to_path_buf()], &Syntax::new(), &cancel).is_none());
    }

    #[test]
    fn module_walk_answers_before_files_are_parsed_and_symbols_match_the_scan() {
        let dir = site_packages();
        let roots = [dir.path().to_path_buf()];
        let syntax = Syntax::new();
        let cancel = CancellationToken::new();
        let sources = walk_roots(&roots, &cancel).unwrap();
        let partial = ModuleIndex::from_sources(sources);
        // Module facts need no syntax parse.
        assert_eq!(candidates(&partial.index, "matplotlib"), ["import matplotlib"]);
        assert_eq!(candidates(&partial.index, "orjson"), ["import orjson"]);
        assert_eq!(candidates(&partial.index, "pyplot"), ["from matplotlib import pyplot"]);
        assert_eq!(candidates(&partial.index, "protobuf"), ["from google import protobuf"]);
        assert_eq!(candidates(&partial.index, "google"), Vec::<String>::new());
        assert_eq!(candidates(&partial.index, "Figure"), Vec::<String>::new());

        let full = scan(&roots);
        for name in [
            "create_agent",
            "Figure",
            "Normalize",
            "pyplot",
            "add_metaclass",
            "Message",
            "matplotlib",
            "orjson",
            "six",
            "google",
            "protobuf",
            "ndarray",
            "_private",
        ] {
            let found = describe(partial.candidates(name, &syntax, &cancel).unwrap());
            assert_eq!(found, candidates(&full, name), "{name}");
        }

        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(partial.candidates("Figure", &syntax, &cancelled).is_none());
        assert!(partial.candidates("matplotlib", &syntax, &cancelled).is_none());
    }

    #[test]
    fn a_name_that_is_a_module_and_a_symbol_has_both_before_the_scan_ends() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "tqdm/__init__.py", "from .std import tqdm\n__all__ = ['tqdm']\n");
        write(dir.path(), "tqdm/std.py", "class tqdm: pass\n");
        let roots = [dir.path().to_path_buf()];
        let partial = ModuleIndex::from_sources(walk_roots(&roots, &CancellationToken::new()).unwrap());
        let found = describe(partial.candidates("tqdm", &Syntax::new(), &CancellationToken::new()).unwrap());
        assert_eq!(found, ["import tqdm", "from tqdm import tqdm", "from tqdm.std import tqdm"]);
        assert_eq!(found, candidates(&scan(&roots), "tqdm"));
    }

    #[test]
    fn exporter_lookups_are_cached_while_the_symbol_pass_builds() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pkg.py");
        write(dir.path(), "pkg.py", "def Widget(): pass\n");
        let modules = ModuleIndex::from_sources(vec![Source {
            module: "pkg".into(),
            file: Some(path.clone()),
            namespace: false,
        }]);
        let (syntax, cancel) = (Syntax::new(), CancellationToken::new());
        let first = describe(modules.candidates("Widget", &syntax, &cancel).unwrap());
        assert_eq!(first, ["from pkg import Widget"]);

        // The second lookup answers from the cache, even though the file is gone now.
        fs::remove_file(&path).unwrap();
        assert_eq!(describe(modules.candidates("Widget", &syntax, &cancel).unwrap()), first);

        // Other names are still looked up on disk.
        assert!(modules.candidates("Other", &syntax, &cancel).unwrap().is_empty());

        // A cancelled request does not answer from the cache either.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(modules.candidates("Widget", &syntax, &cancelled).is_none());
    }

    #[test]
    fn contains_word_matches_whole_identifiers_only() {
        assert!(!contains_word("def updated(): pass\n", "pd"));
        assert!(!contains_word("postgres", "os"));
        assert!(contains_word("def os(): pass\n", "os"));
        assert!(contains_word("__all__ = [\"os\"]\n", "os"));
        assert!(!contains_word("caféos", "café"));
        assert!(contains_word("def café(): pass\n", "café"));
        assert!(!contains_word("x_os", "os"));
        assert!(!contains_word("os_1", "os"));
        assert!(!contains_word("any", ""));
    }

    #[test]
    fn substring_only_files_are_not_parsed_for_exports() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "postgres.py", "def updated(): pass\n");
        write(root, "plain/__init__.py", "def os(): pass\n");
        write(root, "listed.py", "__all__ = [\"os\"]\n");
        let roots = [root.to_path_buf()];
        let modules = ModuleIndex::from_sources(walk_roots(&roots, &CancellationToken::new()).unwrap());
        let (syntax, cancel) = (Syntax::new(), CancellationToken::new());
        assert!(modules.candidates("pd", &syntax, &cancel).unwrap().is_empty());
        let found = describe(modules.candidates("os", &syntax, &cancel).unwrap());
        assert_eq!(found, ["from plain import os", "from listed import os"]);
        assert_eq!(found, candidates(&scan(&roots), "os"));
    }

    #[test]
    fn builds_are_shared_and_redone_when_a_folder_changes() {
        let dir = site_packages();
        let roots = vec![dir.path().to_path_buf()];
        let (libraries, syntax, cancel) =
            (PythonLibraries::default(), Arc::new(Syntax::new()), CancellationToken::new());
        let first = libraries.index(&roots, &syntax, &cancel).unwrap();
        assert!(Arc::ptr_eq(&first, &libraries.index(&roots, &syntax, &cancel).unwrap()));
        assert!(first.candidates("installed_later").is_empty());

        // `pip install`: a new top-level entry changes the folder's modification time.
        std::thread::sleep(Duration::from_millis(20));
        write(dir.path(), "newpkg/__init__.py", "def installed_later(): pass\n");
        // Coarse file system clocks may not move within the test; push it forward. Windows can't
        // open a directory as a plain file (it needs backup semantics), and NTFS keeps fine times.
        #[cfg(unix)]
        fs::File::open(dir.path()).unwrap().set_modified(SystemTime::now() + Duration::from_secs(5)).ok();
        let second = libraries.index(&roots, &syntax, &cancel).unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        assert_eq!(candidates(&second, "installed_later"), ["from newpkg import installed_later"]);
    }

    #[test]
    fn library_candidates_answer_and_follow_root_changes() {
        let dir = site_packages();
        let roots = vec![dir.path().to_path_buf()];
        let (libraries, syntax, cancel) =
            (PythonLibraries::default(), Arc::new(Syntax::new()), CancellationToken::new());
        let expected = [
            ("matplotlib", vec!["import matplotlib".to_owned()]),
            ("pyplot", vec!["from matplotlib import pyplot".to_owned()]),
            ("Figure", vec!["from matplotlib.figure import Figure".to_owned()]),
            (
                "create_agent",
                vec![
                    "from langchain.agents import create_agent".to_owned(),
                    "from langchain.agents.factory import create_agent".to_owned(),
                ],
            ),
        ];
        for (name, wanted) in &expected {
            let found = describe(libraries.candidates(&roots, &syntax, name, &cancel).unwrap());
            assert_eq!(found, *wanted, "{name}");
        }
        let full = libraries.index(&roots, &syntax, &cancel).unwrap();
        for (name, _) in &expected {
            let found = describe(libraries.candidates(&roots, &syntax, name, &cancel).unwrap());
            assert_eq!(found, candidates(&full, name), "{name}");
        }

        std::thread::sleep(Duration::from_millis(20));
        write(dir.path(), "newpkg/__init__.py", "def installed_later(): pass\n");
        #[cfg(unix)]
        fs::File::open(dir.path()).unwrap().set_modified(SystemTime::now() + Duration::from_secs(5)).ok();
        assert_eq!(
            describe(libraries.candidates(&roots, &syntax, "installed_later", &cancel).unwrap()),
            ["from newpkg import installed_later"]
        );
        assert_eq!(describe(libraries.candidates(&roots, &syntax, "newpkg", &cancel).unwrap()), ["import newpkg"]);
    }

    #[test]
    fn a_cancelled_candidates_request_stops_waiting() {
        let dir = site_packages();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let libraries = PythonLibraries::default();
        let syntax = Arc::new(Syntax::new());
        // Either the build finished first or the request gave up; it never blocks.
        if let Some(found) = libraries.candidates(&[dir.path().to_path_buf()], &syntax, "Figure", &cancel) {
            assert_eq!(describe(found), ["from matplotlib.figure import Figure"]);
        }
        let none = libraries.candidates(&[], &syntax, "Figure", &cancel).unwrap();
        assert!(none.is_empty());
    }

    #[test]
    fn a_cancelled_request_stops_waiting() {
        let dir = site_packages();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let libraries = PythonLibraries::default();
        // Either the build finished first or the request gave up; it never blocks.
        let _ = libraries.index(&[dir.path().to_path_buf()], &Arc::new(Syntax::new()), &cancel);
        assert!(libraries.index(&[], &Arc::new(Syntax::new()), &cancel).is_some());
    }
}
