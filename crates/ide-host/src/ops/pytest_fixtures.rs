//! pytest fixtures across files: the modules a test file sees, nearest first (the file, its
//! `conftest.py` files up to the project root, the modules `pytest_plugins` names, installed
//! plugins' `pytest11` entry points, pytest's own `_pytest` package), for Go to Declaration
//! and completion of fixture names.

use crate::Project;
use ide_core::{
    DocId, FileEdit, IdeError, IdeResult, IpcPath, LanguageId, Location, Pos, Range, TextEdit, WorkspaceEdit,
};
use ide_language::{PytestModule, Syntax, resolve_fixture, visible_fixtures};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PytestFixtureAt {
    /// The fixture name at the position, and the definition pytest uses for it.
    pub reference: Option<PytestFixtureReference>,
    /// At a place a fixture name goes (a test's parameters, a `usefixtures` string): the
    /// fixtures visible there, nearest first.
    pub completions: Option<Vec<PytestFixtureItem>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PytestFixtureReference {
    pub name: String,
    pub range: Range,
    /// None when no visible module defines it (`request`, a fixture from a hook).
    pub definition: Option<Location>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PytestFixtureItem {
    pub name: String,
    /// The file defining it.
    pub path: IpcPath,
}

/// Parsed fixture modules of open documents, one per document version: the fixture requests all
/// ask for the same document after each edit, so one parse serves every request for that version.
const MAX_CACHED_PYTEST_MODULES: usize = 32;
type PytestModules = HashMap<(DocId, u32), Arc<PytestModule>>;
static PYTEST_MODULES: LazyLock<Mutex<PytestModules>> = LazyLock::new(Default::default);

/// The pytest module of `doc` at its current version, parsed only on a cache miss. The lock is
/// held across the version read and the parse so the burst of requests after one edit is
/// single-flight: one parses and the rest hit the cache. No caller holds the documents lock while
/// taking this one.
fn cached_pytest_module(
    doc: DocId,
    cache: &Mutex<PytestModules>,
    version: impl FnOnce() -> IdeResult<u32>,
    parse: impl FnOnce() -> IdeResult<(u32, PytestModule)>,
) -> IdeResult<Arc<PytestModule>> {
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    let current = version()?;
    if let Some(module) = cache.get(&(doc, current)) {
        return Ok(module.clone());
    }
    let (actual, module) = parse()?;
    let module = Arc::new(module);
    let key = (doc, actual);
    if cache.len() >= MAX_CACHED_PYTEST_MODULES && !cache.contains_key(&key) {
        cache.clear();
    }
    cache.insert(key, module.clone());
    Ok(module)
}

/// Fixtures at `pos` of the Python document `doc` at `version`, with its `path` and `text`.
pub(crate) fn fixture_at(
    project: &Project,
    syntax: &Syntax,
    doc: DocId,
    version: u32,
    path: &Path,
    text: &str,
    pos: Pos,
) -> PytestFixtureAt {
    let Ok(own) = cached_pytest_module(
        doc,
        &PYTEST_MODULES,
        || Ok(version),
        || Ok((version, syntax.pytest_module(&python(), text))),
    ) else {
        return PytestFixtureAt::default();
    };
    let usage = own.use_at(pos).cloned();
    let slot = own.slot_at(pos).cloned();
    if usage.is_none() && slot.is_none() {
        return PytestFixtureAt::default();
    }
    let layers = Scope::new(project).layers(project, syntax, path, own);
    let modules: Vec<&PytestModule> = layers.iter().map(|(_, m)| m.as_ref()).collect();
    let reference = usage.map(|u| {
        let found = resolve_fixture(&modules, &u.name, u.class.as_deref(), u.in_fixture.as_deref() == Some(&u.name));
        PytestFixtureReference {
            definition: found.map(|(l, f)| Location {
                path: IpcPath::from(layers[l].0.clone()),
                range: modules[l].fixtures[f].selection,
                uri: None,
            }),
            name: u.name,
            range: u.range,
        }
    });
    let completions = slot.map(|s| {
        visible_fixtures(&modules, s.class.as_deref())
            .into_iter()
            // `_name` fixtures are internal, as `pytest --fixtures` hides them.
            .filter(|&(l, f)| !modules[l].fixtures[f].name.starts_with('_'))
            .map(|(l, f)| PytestFixtureItem {
                name: modules[l].fixtures[f].name.clone(),
                path: IpcPath::from(layers[l].0.clone()),
            })
            .collect()
    });
    PytestFixtureAt { reference, completions }
}

fn python() -> LanguageId {
    LanguageId::new("python")
}

type Layer = (PathBuf, Arc<PytestModule>);

/// A project's installed layers: the parsed modules of pytest and its plugins, reused for a short
/// TTL so each fixture request does not canonicalize and stat every one of them.
struct CachedLayers {
    /// The tail the modules were read for; a rebuilt tail is a new `Arc`.
    tail: Arc<Vec<PathBuf>>,
    /// When the layers were last resolved; an entry answers for [`TAIL_STAMP_TTL`].
    checked: Instant,
    /// Parsed modules by path, never holding an open document's buffer.
    modules: HashMap<PathBuf, Arc<PytestModule>>,
}

impl CachedLayers {
    fn new(tail: &Arc<Vec<PathBuf>>, now: Instant) -> Self {
        Self { tail: tail.clone(), checked: now, modules: HashMap::new() }
    }

    /// Whether these modules still answer for the tail within the TTL.
    fn current(&self, tail: &Arc<Vec<PathBuf>>, now: Instant) -> bool {
        Arc::ptr_eq(&self.tail, tail) && now.saturating_duration_since(self.checked) < TAIL_STAMP_TTL
    }
}

/// Bounds memory for long sessions that open many projects.
const MAX_LAYER_CACHE: usize = 32;

static LAYER_CACHE: LazyLock<Mutex<HashMap<PathBuf, CachedLayers>>> = LazyLock::new(Default::default);

/// The paths of the project's open documents, whose text always wins over the disk.
fn open_document_paths(project: &Project) -> HashSet<PathBuf> {
    let mut paths = HashSet::new();
    for doc in project.documents.open_documents() {
        if let Ok((path, _)) = project.documents.identity(doc) {
            paths.insert(path);
        }
    }
    paths
}

/// Module lookups of one [`Scope::layers`] call: open documents come from their editor buffers,
/// installed files from the layer cache (or parsed and cached on a miss), project files from disk.
/// Repeats within the call — the same module imported under several names — are answered from
/// the request-local `resolved` and `imports` memos, which drop with the call.
struct LayerModules<'a> {
    project: &'a Project,
    syntax: &'a Syntax,
    open: &'a HashSet<PathBuf>,
    modules: &'a mut HashMap<PathBuf, Arc<PytestModule>>,
    /// Modules read by this call, open buffers and project files included.
    resolved: HashMap<PathBuf, Option<Arc<PytestModule>>>,
    /// Imported module files found by this call, as [`import_file_cached`] keys them.
    imports: HashMap<(Option<PathBuf>, String), Option<PathBuf>>,
}

impl LayerModules<'_> {
    fn module(&mut self, path: &Path) -> Option<Arc<PytestModule>> {
        let project_file = is_project_file(self.project, path);
        if project_file || self.open.contains(path) {
            if let Some(hit) = self.resolved.get(path) {
                return hit.clone();
            }
            // The user edits these, also outside the IDE: a request after a change must see it.
            // An open non-project buffer must not stay in the installed-file cache either: once
            // the document closes, pytest reads the file (whose edits may not have been saved).
            if !project_file {
                self.modules.remove(path);
            }
            let module = module_of(self.project, self.syntax, path);
            self.resolved.insert(path.to_path_buf(), module.clone());
            return module;
        }
        if let Some(module) = self.modules.get(path) {
            return Some(module.clone());
        }
        let module = module_of(self.project, self.syntax, path)?;
        self.modules.insert(path.to_path_buf(), module.clone());
        Some(module)
    }
}

/// What every file of the project sees after its own `conftest.py` files: the folders
/// `pytest_plugins` modules are found in, installed plugins and pytest's own modules.
struct Scope {
    search: Vec<PathBuf>,
    tail: Arc<Vec<PathBuf>>,
}

impl Scope {
    fn new(project: &Project) -> Self {
        let packages = interpreter_site_packages(project);
        let mut search = super::python::recent_paths(project);
        search.extend(packages.iter().cloned());
        // `pytest_plugins = ["pytester"]` names pytest's own optional plugins by their short name.
        search.extend(packages.iter().map(|p| p.join("_pytest")));
        Self { search, tail: tail_for(&packages) }
    }

    /// The modules `path` sees, nearest first, `own` being its own: its `conftest.py` files up to
    /// the project root, the modules their `pytest_plugins` name, then installed plugins and pytest.
    fn layers(&self, project: &Project, syntax: &Syntax, path: &Path, own: Arc<PytestModule>) -> Vec<Layer> {
        self.layers_at(project, syntax, path, own, Instant::now())
    }

    /// [`Self::layers`] at `now`, reusing cached non-open modules while the tail is the same and
    /// the TTL has not expired; open documents always resolve from their buffers.
    fn layers_at(
        &self,
        project: &Project,
        syntax: &Syntax,
        path: &Path,
        own: Arc<PytestModule>,
        now: Instant,
    ) -> Vec<Layer> {
        let open = open_document_paths(project);
        let mut cache = LAYER_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= MAX_LAYER_CACHE && !cache.contains_key(&project.root) {
            cache.clear();
        }
        let entry = cache.entry(project.root.clone()).or_insert_with(|| CachedLayers::new(&self.tail, now));
        if !entry.current(&self.tail, now) {
            *entry = CachedLayers::new(&self.tail, now);
        }
        if open.contains(path) {
            entry.modules.remove(path);
        }
        let mut modules = LayerModules {
            project,
            syntax,
            open: &open,
            modules: &mut entry.modules,
            resolved: HashMap::new(),
            imports: HashMap::new(),
        };
        self.layers_with(&mut modules, path, own)
    }

    fn layers_with(&self, modules: &mut LayerModules<'_>, path: &Path, own: Arc<PytestModule>) -> Vec<Layer> {
        let mut out: Vec<Layer> = vec![(path.to_path_buf(), own)];
        let mut dir = path.parent();
        while let Some(d) = dir.filter(|d| d.starts_with(&modules.project.root)) {
            let conftest = d.join("conftest.py");
            if conftest != path
                && let Some(m) = modules.module(&conftest)
            {
                out.push((conftest, m));
            }
            dir = d.parent();
        }
        let named: Vec<String> = out.iter().flat_map(|(_, m)| m.plugins.clone()).collect();
        let extra =
            named.iter().filter_map(|module| module_file(module, &self.search)).chain(self.tail.iter().cloned());
        for file in extra.collect::<Vec<_>>() {
            if !out.iter().any(|(p, _)| *p == file)
                && let Some(m) = modules.module(&file)
            {
                out.push((file, m));
            }
        }
        // A fixture imported into a project module is that module's own, right after it.
        let mut layers = Vec::with_capacity(out.len());
        for (file, m) in out {
            let imported =
                if is_project_file(modules.project, &file) { self.imported(modules, &file, &m) } else { Vec::new() };
            layers.push((file, m));
            layers.extend(imported);
        }
        layers
    }

    /// The fixtures `module` (the file `path`) imports, one layer per module imported from, each
    /// named as it is bound here.
    fn imported(&self, modules: &mut LayerModules<'_>, path: &Path, module: &PytestModule) -> Vec<Layer> {
        let mut out: Vec<(PathBuf, PytestModule)> = Vec::new();
        for import in &module.imports {
            let Some(file) = import_file_cached(&mut modules.imports, &import.module, path, &self.search) else {
                continue;
            };
            let Some(from) = modules.module(&file) else { continue };
            let picked = from.fixtures.iter().filter(|f| f.class.is_none()).filter_map(|f| {
                let star = import.name == "*" && !f.function.starts_with('_');
                if !star && f.function != import.name {
                    return None;
                }
                // pytest takes the name a fixture is bound to, unless `name=` gives one.
                let name = if f.by_argument || star { f.name.clone() } else { import.alias.clone() };
                Some(ide_language::PytestFixture { name, ..f.clone() })
            });
            let picked: Vec<_> = picked.collect();
            if picked.is_empty() {
                continue;
            }
            match out.iter_mut().find(|(p, _)| *p == file) {
                Some((_, m)) => m.fixtures.extend(picked),
                None => out.push((file, PytestModule { fixtures: picked, ..Default::default() })),
            }
        }
        out.into_iter().map(|(p, m)| (p, Arc::new(m))).collect()
    }
}

/// The file of `module` imported from `path`: relative (`.fixtures`, `..`) from its folder, else
/// from the import search path.
fn import_file(module: &str, path: &Path, search: &[PathBuf]) -> Option<PathBuf> {
    let rest = module.trim_start_matches('.');
    let dots = module.len() - rest.len();
    if dots == 0 {
        return module_file(module, search);
    }
    let mut base = path.parent()?;
    for _ in 1..dots {
        base = base.parent()?;
    }
    if rest.is_empty() {
        return Some(base.join("__init__.py")).filter(|p| p.is_file());
    }
    module_file(rest, &[base.to_path_buf()])
}

/// [`import_file`] remembered for one request: the same import is resolved once. The key keeps
/// the module as written (leading dots included), so `.foo` and `..foo` from one file resolve
/// against their own base folders.
fn import_file_cached(
    memo: &mut HashMap<(Option<PathBuf>, String), Option<PathBuf>>,
    module: &str,
    path: &Path,
    search: &[PathBuf],
) -> Option<PathBuf> {
    let key = (if module.starts_with('.') { path.parent().map(Path::to_path_buf) } else { None }, module.to_owned());
    if let Some(hit) = memo.get(&key) {
        return hit.clone();
    }
    let file = import_file(module, path, search);
    memo.insert(key, file.clone());
    file
}

/// A fixture definition: its file and the range of its name there.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Definition {
    name: String,
    path: PathBuf,
    selection: Range,
    /// Named by its function (no `name=`): renaming it renames the function.
    function_name: bool,
}

impl Definition {
    fn of(path: &Path, fixture: &ide_language::PytestFixture) -> Self {
        Self {
            name: fixture.name.clone(),
            path: path.to_path_buf(),
            selection: fixture.selection,
            function_name: !fixture.by_argument,
        }
    }
}

/// Where pytest finds the fixture `u` asks for, seen from `layers`.
fn definition_of(layers: &[Layer], u: &ide_language::PytestFixtureUse) -> Option<Definition> {
    let modules: Vec<&PytestModule> = layers.iter().map(|(_, m)| m.as_ref()).collect();
    let (l, f) = resolve_fixture(&modules, &u.name, u.class.as_deref(), u.in_fixture.as_deref() == Some(&u.name))?;
    Some(Definition::of(&layers[l].0, &modules[l].fixtures[f]))
}

/// The fixture at `pos` of `path` and the range of its name there: the one defined there, the
/// one a test asks for there, or the one whose parameter a function body reads there.
fn target_at(
    project: &Project,
    syntax: &Syntax,
    scope: &Scope,
    path: &Path,
    own: &Arc<PytestModule>,
    pos: Pos,
) -> Option<(Definition, Range)> {
    if let Some(f) = own.definition_at(pos) {
        let fixture = &own.fixtures[f];
        return Some((Definition::of(path, fixture), fixture.selection));
    }
    let (usage, range) = own.use_or_read_at(pos)?;
    Some((definition_of(&scope.layers(project, syntax, path, own.clone()), usage)?, range))
}

/// The pytest fixture at a position, found without searching the project (for Rename to
/// decide what it renames before asking for the new name).
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PytestFixtureTarget {
    pub name: String,
    /// The name at the position: a definition, a place asking for the fixture, or a read of
    /// such a parameter in a function body.
    pub range: Range,
    pub definition: Location,
    /// Defined in the project (not by a plugin or pytest): it may be renamed.
    pub in_project: bool,
    /// Named by its function (no `name=`): Python code may refer to the function too.
    pub function_name: bool,
}

pub(crate) fn fixture_target(
    project: &Project,
    syntax: &Syntax,
    path: &Path,
    text: &str,
    pos: Pos,
) -> Option<PytestFixtureTarget> {
    let own = Arc::new(syntax.pytest_module(&python(), text));
    if own.definition_at(pos).is_none() && own.use_or_read_at(pos).is_none() {
        return None;
    }
    let (target, range) = target_at(project, syntax, &Scope::new(project), path, &own, pos)?;
    Some(PytestFixtureTarget {
        name: target.name.clone(),
        range,
        in_project: is_project_file(project, &target.path),
        function_name: target.function_name,
        definition: Location { path: IpcPath::from(target.path), range: target.selection, uri: None },
    })
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PytestFixtureUsages {
    pub name: String,
    pub definition: Location,
    /// Every place that gets this fixture: parameters, `usefixtures` and `getfixturevalue` strings.
    pub usages: Vec<Location>,
}

struct Usage {
    path: PathBuf,
    use_: ide_language::PytestFixtureUse,
    /// The modules its file sees, as `Scope::layers` gives them.
    layers: Arc<Vec<Layer>>,
}

/// The fixture at `pos` of the Python document `path` / `text` (a definition or a place asking
/// for it) and every place that gets it.
pub(crate) fn fixture_usages(
    project: &Project,
    syntax: &Syntax,
    path: &Path,
    text: &str,
    pos: Pos,
    cancelled: &dyn Fn() -> bool,
) -> IdeResult<Option<PytestFixtureUsages>> {
    let own = Arc::new(syntax.pytest_module(&python(), text));
    // Find Usages on a read in a body stays the language server's (the parameter's uses).
    if own.definition_at(pos).is_none() && own.use_at(pos).is_none() {
        return Ok(None);
    }
    let Some((target, usages)) = usages_of(project, syntax, path, own, pos, cancelled)? else { return Ok(None) };
    Ok(Some(PytestFixtureUsages {
        name: target.name.clone(),
        definition: Location { path: IpcPath::from(target.path), range: target.selection, uri: None },
        usages: usages
            .into_iter()
            .map(|u| Location { path: IpcPath::from(u.path), range: u.use_.range, uri: None })
            .collect(),
    }))
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PytestFixtureRename {
    pub edit: WorkspaceEdit,
    /// A parameter or fixture that already has the new name, which the rename would clash with
    /// (the edit is empty then).
    pub clash: Option<Location>,
}

/// Rename of the fixture at `pos`: its definition (the `name=` string, else the function name),
/// every place that gets it, and the reads of a renamed parameter in its function's body.
pub(crate) fn rename_fixture(
    project: &Project,
    syntax: &Syntax,
    path: &Path,
    text: &str,
    pos: Pos,
    new_name: &str,
    cancelled: &dyn Fn() -> bool,
) -> IdeResult<PytestFixtureRename> {
    let own = Arc::new(syntax.pytest_module(&python(), text));
    let Some((target, usages)) = usages_of(project, syntax, path, own, pos, cancelled)? else {
        return Err(IdeError::invalid("No pytest fixture here"));
    };
    if !is_project_file(project, &target.path) {
        return Err(IdeError::invalid("The fixture is defined outside the project"));
    }
    if let Some(clash) = clash(project, syntax, &target, &usages, new_name) {
        return Ok(PytestFixtureRename { edit: WorkspaceEdit::default(), clash: Some(clash) });
    }
    let mut by_file: Vec<(PathBuf, Vec<TextEdit>)> = Vec::new();
    let mut edit = |file: &Path, range: Range| {
        let edits = match by_file.iter_mut().find(|(p, _)| p == file) {
            Some((_, edits)) => edits,
            None => {
                by_file.push((file.to_path_buf(), Vec::new()));
                &mut by_file.last_mut().expect("just pushed").1
            }
        };
        if !edits.iter().any(|e| e.range == range) {
            edits.push(TextEdit { range, new_text: new_name.to_owned() });
        }
    };
    edit(&target.path, target.selection);
    for u in &usages {
        edit(&u.path, u.use_.range);
        for &r in &u.use_.body {
            edit(&u.path, r);
        }
    }
    let files = by_file
        .into_iter()
        .map(|(p, mut edits)| {
            edits.sort_by_key(|e| e.range);
            FileEdit::Edit { path: IpcPath::from(p), edits, version: None }
        })
        .collect();
    Ok(PytestFixtureRename { edit: WorkspaceEdit { files, preconditions: Vec::new() }, clash: None })
}

/// Where `new_name` is already taken: a name a function that gets the fixture already uses
/// (a parameter, a name in its body), a fixture of that name a place that gets it sees (an
/// override in a lower conftest, a class's own fixture), or another fixture of the definition's scope.
fn clash(
    project: &Project,
    syntax: &Syntax,
    target: &Definition,
    usages: &[Usage],
    new_name: &str,
) -> Option<Location> {
    for u in usages {
        if u.use_.taken.iter().any(|p| p == new_name) {
            return Some(Location { path: IpcPath::from(u.path.clone()), range: u.use_.range, uri: None });
        }
    }
    for u in usages {
        let modules: Vec<&PytestModule> = u.layers.iter().map(|(_, m)| m.as_ref()).collect();
        if let Some((l, f)) = resolve_fixture(&modules, new_name, u.use_.class.as_deref(), false) {
            return Some(Location {
                path: IpcPath::from(u.layers[l].0.clone()),
                range: modules[l].fixtures[f].selection,
                uri: None,
            });
        }
    }
    let module = module_of(project, syntax, &target.path)?;
    let class = module.fixtures.iter().find(|f| f.selection == target.selection)?.class.clone();
    let other = module.fixtures.iter().find(|f| f.name == new_name && f.class == class)?;
    Some(Location { path: IpcPath::from(target.path.clone()), range: other.selection, uri: None })
}

fn usages_of(
    project: &Project,
    syntax: &Syntax,
    path: &Path,
    own: Arc<PytestModule>,
    pos: Pos,
    cancelled: &dyn Fn() -> bool,
) -> IdeResult<Option<(Definition, Vec<Usage>)>> {
    let scope = Scope::new(project);
    let Some((target, _)) = target_at(project, syntax, &scope, path, &own, pos) else { return Ok(None) };
    let patterns = test_file_patterns(&project.root);
    let mut files = candidate_files(project, &target.path, &patterns);
    if !files.iter().any(|f| f == path) && is_project_file(project, path) {
        files.push(path.to_path_buf());
    }
    let mut usages = Vec::new();
    for file in files {
        if cancelled() {
            return Err(IdeError::cancelled());
        }
        let module = if file == path { Some(own.clone()) } else { module_of(project, syntax, &file) };
        let Some(module) = module else { continue };
        if !module.uses.iter().any(|u| u.name == target.name) {
            continue;
        }
        let layers = Arc::new(scope.layers(project, syntax, &file, module.clone()));
        for u in module.uses.iter().filter(|u| u.name == target.name) {
            if definition_of(&layers, u).as_ref() == Some(&target) {
                usages.push(Usage { path: file.clone(), use_: u.clone(), layers: layers.clone() });
            }
        }
    }
    Ok(Some((target, usages)))
}

/// Where the files that may get a fixture are.
#[derive(Debug, PartialEq, Eq)]
enum Searched<'a> {
    /// A test module's fixtures are its own.
    Itself,
    /// A `conftest.py`'s: the test files below its folder; any other module's (one that
    /// `pytest_plugins` loads or a conftest imports) and a plugin's: the whole project's.
    Below(&'a Path),
}

fn searched<'a>(root: &'a Path, definition: &'a Path, in_project: bool, patterns: &[String]) -> Searched<'a> {
    let name = definition.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    match () {
        _ if !in_project => Searched::Below(root),
        _ if name == "conftest.py" => Searched::Below(definition.parent().unwrap_or(root)),
        _ if is_test_module(name, patterns) => Searched::Itself,
        _ => Searched::Below(root),
    }
}

/// The files that may get a fixture defined in `definition`, from the file index (or the disk,
/// while the index is still being built).
fn candidate_files(project: &Project, definition: &Path, patterns: &[String]) -> Vec<PathBuf> {
    let dir = match searched(&project.root, definition, is_project_file(project, definition), patterns) {
        Searched::Itself => return vec![definition.to_path_buf()],
        Searched::Below(dir) => dir,
    };
    let wanted = |rel: &Path| rel.file_name().and_then(|n| n.to_str()).is_some_and(|n| is_test_file(n, patterns));
    let mut files = project.index.files_matching(dir, wanted, MAX_FILES).unwrap_or_else(|| {
        ignore::WalkBuilder::new(dir)
            .build()
            .flatten()
            .map(|e| e.into_path())
            .filter(|p| p.strip_prefix(dir).is_ok_and(wanted))
            .take(MAX_FILES)
            .collect()
    });
    files.retain(|f| is_project_file(project, f));
    // A module `pytest_plugins` loads is searched too (it may use its own fixtures).
    if is_project_file(project, definition) && !files.iter().any(|f| f == definition) {
        files.push(definition.to_path_buf());
    }
    files.sort();
    files
}

const MAX_FILES: usize = 20_000;

/// A file of the project's own code: below its root, not in an installed package (a
/// virtualenv inside the project holds pytest and its plugins).
fn is_project_file(project: &Project, path: &Path) -> bool {
    path.starts_with(&project.root) && !path.components().any(|c| c.as_os_str() == "site-packages")
}

/// The test modules pytest collects (`python_files`, default `test_*.py` and `*_test.py`) and
/// `conftest.py`, which it loads.
fn is_test_file(name: &str, patterns: &[String]) -> bool {
    name == "conftest.py" || is_test_module(name, patterns)
}

fn is_test_module(name: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| glob_match(p, name))
}

/// `python_files` from the project's pytest configuration (the first of `pytest.toml`,
/// `.pytest.toml`, `pytest.ini`, `.pytest.ini`, `pyproject.toml`, `tox.ini`, `setup.cfg` that
/// pytest takes), else pytest's default.
fn test_file_patterns(root: &Path) -> Vec<String> {
    let read = |name: &str| std::fs::read_to_string(root.join(name)).ok();
    // `Some(value)` when the file is the configuration; `value` is None without `python_files`.
    let from_ini = |text: String, section: &str, always: bool| -> Option<Option<String>> {
        let mut found: Option<Option<String>> = always.then_some(None);
        let (mut inside, mut continued) = (false, false);
        for raw in text.lines() {
            let line = raw.trim();
            if continued && raw.starts_with([' ', '\t']) && !line.is_empty() {
                if !line.starts_with(['#', ';'])
                    && let Some(Some(value)) = &mut found
                {
                    value.push(' ');
                    value.push_str(line);
                }
                continue;
            }
            continued = false;
            if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
                inside = name == section;
                if inside && found.is_none() {
                    found = Some(None);
                }
            } else if inside
                && let Some((key, value)) = line.split_once('=')
                && key.trim() == "python_files"
            {
                found = Some(Some(value.trim().to_owned()));
                continued = true;
            }
        }
        found
    };
    let from_toml = |text: String, tables: &[&[&str]], always: bool| -> Option<Option<String>> {
        let table = text.parse::<toml::Table>().ok()?;
        let options = tables.iter().find_map(|path| {
            let mut at = table.get(path[0])?;
            for key in &path[1..] {
                at = at.get(*key)?;
            }
            Some(at)
        });
        let Some(options) = options else { return always.then_some(None) };
        Some(match options.get("python_files") {
            Some(toml::Value::String(s)) => Some(s.clone()),
            Some(toml::Value::Array(a)) => Some(a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" ")),
            _ => None,
        })
    };
    // The first file pytest takes, in its order; a pytest.toml or pytest.ini counts even when empty.
    let pytest_toml = |t: String| from_toml(t, &[&["pytest"]], true);
    let pytest_ini = |t: String| from_ini(t, "pytest", true);
    let configured = read("pytest.toml")
        .and_then(pytest_toml)
        .or_else(|| read(".pytest.toml").and_then(pytest_toml))
        .or_else(|| read("pytest.ini").and_then(pytest_ini))
        .or_else(|| read(".pytest.ini").and_then(pytest_ini))
        .or_else(|| {
            read("pyproject.toml")
                .and_then(|t| from_toml(t, &[&["tool", "pytest", "ini_options"], &["tool", "pytest"]], false))
        })
        .or_else(|| read("tox.ini").and_then(|t| from_ini(t, "pytest", false)))
        .or_else(|| read("setup.cfg").and_then(|t| from_ini(t, "tool:pytest", false)))
        .flatten();
    match configured {
        Some(value) if !value.trim().is_empty() => value.split_whitespace().map(str::to_owned).collect(),
        _ => vec!["test_*.py".to_owned(), "*_test.py".to_owned()],
    }
}

/// `fnmatch` with `*`, `?` and `[…]` / `[!…]` (ranges too), as pytest matches `python_files`
/// against a file name.
fn glob_match(pattern: &str, name: &str) -> bool {
    /// The class at the start of `p` (after `[`): whether it matches `c`, and its length with `]`.
    fn class(p: &[char], c: char) -> Option<(bool, usize)> {
        let negated = p.first() == Some(&'!');
        let mut i = usize::from(negated);
        let mut hit = false;
        // A `]` right after `[` or `[!` is a member.
        let start = i;
        while i < p.len() && (p[i] != ']' || i == start) {
            if i + 2 < p.len() && p[i + 1] == '-' && p[i + 2] != ']' {
                hit |= p[i] <= c && c <= p[i + 2];
                i += 3;
            } else {
                hit |= p[i] == c;
                i += 1;
            }
        }
        (i < p.len()).then_some((hit != negated, i + 1))
    }
    fn go(p: &[char], n: &[char]) -> bool {
        match p.split_first() {
            None => n.is_empty(),
            Some(('*', rest)) => (0..=n.len()).any(|i| go(rest, &n[i..])),
            Some(('?', rest)) => !n.is_empty() && go(rest, &n[1..]),
            Some(('[', rest))
                if let Some(&c) = n.first()
                    && let Some((hit, len)) = class(rest, c) =>
            {
                hit && go(&rest[len..], &n[1..])
            }
            Some((c, rest)) => n.first() == Some(c) && go(rest, &n[1..]),
        }
    }
    let p: Vec<char> = pattern.chars().collect();
    let n: Vec<char> = name.chars().collect();
    go(&p, &n)
}

/// The `site-packages` of the project's interpreter: its virtualenv's, else its install prefix's.
fn interpreter_site_packages(project: &Project) -> Vec<PathBuf> {
    super::python::recent_python(project).map(|environment| environment.site_packages).unwrap_or_default()
}

/// `pkg.mod` → `pkg/mod.py` or `pkg/mod/__init__.py` in the first folder that has it.
fn module_file(module: &str, search: &[PathBuf]) -> Option<PathBuf> {
    let rel: PathBuf = module.split('.').collect();
    search.iter().find_map(|base| {
        let file = base.join(&rel).with_extension("py");
        let package = base.join(&rel).join("__init__.py");
        [file, package].into_iter().find(|p| p.is_file())
    })
}

/// The modules of the `[pytest11]` entry points of the distributions in `site_packages`.
fn entry_point_modules(site_packages: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(site_packages) else { return Vec::new() };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().ends_with(".dist-info") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(entry.path().join("entry_points.txt")) else { continue };
        out.extend(pytest11_modules(&text));
    }
    out.sort();
    out
}

/// The modules of the `[pytest11]` section of an `entry_points.txt` (`name = module:attr`).
fn pytest11_modules(text: &str) -> Vec<String> {
    let mut section = "";
    let mut out = Vec::new();
    for line in text.lines().map(str::trim) {
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            section = name;
        } else if section == "pytest11"
            && let Some((_, value)) = line.split_once('=')
        {
            let module = value.trim().split(':').next().unwrap_or_default().trim();
            if !module.is_empty() {
                out.push(module.to_owned());
            }
        }
    }
    out
}

/// pytest's own plugins that are off unless `pytest_plugins` names them.
const OPTIONAL_BUILTINS: [&str; 2] = ["pytester.py", "pytester_assertions.py"];

/// pytest's own modules that may define fixtures: `_pytest/*.py`, one level of subpackages.
fn builtin_modules(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else { return out };
    for entry in entries.flatten() {
        let path = entry.path();
        if OPTIONAL_BUILTINS.iter().any(|name| entry.file_name() == *name) {
            continue;
        }
        if path.extension().is_some_and(|e| e == "py") {
            out.push(path);
        } else if path.is_dir() {
            out.extend(
                std::fs::read_dir(&path)
                    .into_iter()
                    .flatten()
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| p.extension().is_some_and(|e| e == "py")),
            );
        }
    }
    out.sort();
    out
}

/// The plugin and pytest modules of `roots` (`site-packages` folders): entry points resolved to
/// files, then pytest's own modules.
fn build_tail(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut tail = Vec::new();
    for root in roots {
        tail.extend(entry_point_modules(root).iter().filter_map(|m| module_file(m, std::slice::from_ref(root))));
    }
    for root in roots {
        tail.extend(builtin_modules(&root.join("_pytest")));
    }
    tail
}

/// A folder's modification time and entry names: a new or removed `.dist-info`, module or
/// `_pytest` subpackage changes it even when the clock has not ticked.
type DirStamp = (Option<SystemTime>, Vec<OsString>);

fn dir_stamp(dir: &Path) -> DirStamp {
    let modified = std::fs::metadata(dir).and_then(|m| m.modified()).ok();
    let mut entries: Vec<OsString> =
        std::fs::read_dir(dir).map(|entries| entries.flatten().map(|e| e.file_name()).collect()).unwrap_or_default();
    entries.sort();
    (modified, entries)
}

/// The folders `build_tail` reads: each site-packages root, its `_pytest` folder and `_pytest`'s
/// subpackages (except `__pycache__`, whose time changes when pytest runs).
type TailStamp = Vec<DirStamp>;

fn tail_stamp(roots: &[PathBuf]) -> TailStamp {
    let mut stamp = Vec::new();
    for root in roots {
        let pytest = root.join("_pytest");
        let pytest_stamp = dir_stamp(&pytest);
        let subdirs: Vec<PathBuf> = pytest_stamp
            .1
            .iter()
            .filter(|name| name.to_str() != Some("__pycache__"))
            .map(|name| pytest.join(name))
            .filter(|dir| dir.is_dir())
            .collect();
        stamp.push(dir_stamp(root));
        stamp.push(pytest_stamp);
        stamp.extend(subdirs.iter().map(|dir| dir_stamp(dir)));
    }
    stamp
}

struct CachedTail {
    stamp: TailStamp,
    tail: Arc<Vec<PathBuf>>,
    /// When the folders were last stamped, found unchanged or rebuilt.
    checked: Instant,
}

/// Bounds memory for long sessions that touch many projects.
const MAX_TAIL_CACHE: usize = 32;

/// How long an unchanged stamp answers without re-reading the folders: a venv's site-packages
/// holds hundreds of entries and `_pytest` dozens of subpackages, so restamping on every
/// fixture request walks them all while the cached tail is almost always still right.
const TAIL_STAMP_TTL: Duration = Duration::from_secs(2);

static TAIL_CACHE: LazyLock<Mutex<HashMap<Vec<PathBuf>, CachedTail>>> = LazyLock::new(Default::default);

/// `build_tail(roots)`, reused while the folders it was read from are unchanged. Returns whether
/// the cache answered.
///
/// An entry answers within [`TAIL_STAMP_TTL`] without touching the filesystem; after that the
/// folders are restamped and the tail rebuilt only when they changed. Newly installed pytest or
/// plugins (and other `_pytest` changes) can therefore be picked up to `TAIL_STAMP_TTL` later.
fn cached_tail(roots: &[PathBuf], now: Instant) -> (Arc<Vec<PathBuf>>, bool) {
    if let Ok(cache) = TAIL_CACHE.lock()
        && let Some(cached) = cache.get(roots)
        && now.saturating_duration_since(cached.checked) < TAIL_STAMP_TTL
    {
        return (cached.tail.clone(), true);
    }
    let stamp = tail_stamp(roots);
    if let Ok(mut cache) = TAIL_CACHE.lock()
        && let Some(cached) = cache.get_mut(roots)
        && cached.stamp == stamp
    {
        cached.checked = now;
        return (cached.tail.clone(), true);
    }
    let tail = Arc::new(build_tail(roots));
    if let Ok(mut cache) = TAIL_CACHE.lock() {
        if cache.len() >= MAX_TAIL_CACHE && !cache.contains_key(roots) {
            cache.clear();
        }
        cache.insert(roots.to_vec(), CachedTail { stamp, tail: tail.clone(), checked: now });
    }
    (tail, false)
}

fn tail_for(roots: &[PathBuf]) -> Arc<Vec<PathBuf>> {
    cached_tail(roots, Instant::now()).0
}

/// A parsed file and the modification time and length it was read at.
type Cached = (SystemTime, u64, Arc<PytestModule>);

/// Bound memory for long sessions that read many closed files.
const MAX_CACHED_CLOSED_MODULES: usize = 256;
static CLOSED_MODULES: LazyLock<Mutex<HashMap<PathBuf, Cached>>> = LazyLock::new(Default::default);

/// The module of the closed file `path` at `stamp`, reused while its stamp is unchanged; `parse`
/// reads and parses the file, answering `None` when it cannot be read.
fn cached_closed_module(
    cache: &Mutex<HashMap<PathBuf, Cached>>,
    path: &Path,
    stamp: (SystemTime, u64),
    parse: impl FnOnce() -> Option<Arc<PytestModule>>,
) -> Option<Arc<PytestModule>> {
    if let Some((time, len, module)) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(path)
        && (*time, *len) == stamp
    {
        return Some(module.clone());
    }
    let module = parse()?;
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= MAX_CACHED_CLOSED_MODULES && !cache.contains_key(path) {
        cache.clear();
    }
    cache.insert(path.to_path_buf(), (stamp.0, stamp.1, module.clone()));
    Some(module)
}

/// The fixtures of a file: from its open editor, else from disk, parsed once per modification.
fn module_of(project: &Project, syntax: &Syntax, path: &Path) -> Option<Arc<PytestModule>> {
    if let Some(doc) = project.documents.by_path(path)
        && let Ok(module) = cached_pytest_module(
            doc,
            &PYTEST_MODULES,
            || project.documents.version(doc),
            || {
                let snap = project.documents.text_snapshot(doc)?;
                Ok((snap.version, syntax.pytest_module(&python(), &snap.text)))
            },
        )
    {
        return Some(module);
    }
    let meta = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
    if meta.len() > project.documents.max_code_insight_bytes() {
        return None;
    }
    let stamp = (meta.modified().ok()?, meta.len());
    cached_closed_module(&CLOSED_MODULES, path, stamp, || {
        let text = std::fs::read_to_string(path).ok()?;
        Some(Arc::new(syntax.pytest_module(&python(), &ide_text::normalize_line_endings(&text))))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, HostConfig};
    use ide_core::{ChangeSet, TextChange};

    #[test]
    fn test_files_are_the_ones_pytest_loads() {
        let default = vec!["test_*.py".to_owned(), "*_test.py".to_owned()];
        for (name, expected) in [
            ("test_a.py", true),
            ("a_test.py", true),
            ("conftest.py", true),
            ("helpers.py", false),
            ("test_a.json", false),
        ] {
            assert_eq!(is_test_file(name, &default), expected, "{name}");
        }
        let custom = vec!["check_*.py".to_owned(), "tests.py".to_owned()];
        assert!(is_test_file("check_cli.py", &custom) && is_test_file("tests.py", &custom));
        assert!(!is_test_file("test_a.py", &custom));
    }

    #[test]
    fn reads_python_files_from_the_first_pytest_configuration() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(test_file_patterns(dir.path()), ["test_*.py", "*_test.py"]);
        std::fs::write(dir.path().join("setup.cfg"), "[tool:pytest]\npython_files = check_*.py\n").unwrap();
        assert_eq!(test_file_patterns(dir.path()), ["check_*.py"]);
        std::fs::write(
            dir.path().join("pyproject.toml"),
            "[tool.pytest.ini_options]\npython_files = [\"tests.py\", \"t_*.py\"]\n",
        )
        .unwrap();
        assert_eq!(test_file_patterns(dir.path()), ["tests.py", "t_*.py"]);
        // A pytest.ini section without python_files means pytest's default, even with the others.
        std::fs::write(dir.path().join("pytest.ini"), "[pytest]\naddopts = -q\n").unwrap();
        assert_eq!(test_file_patterns(dir.path()), ["test_*.py", "*_test.py"]);
        // pytest.toml comes first, its options in `[pytest]`.
        std::fs::write(dir.path().join("pytest.toml"), "[pytest]\npython_files = [\"spec_*.py\"]\n").unwrap();
        assert_eq!(test_file_patterns(dir.path()), ["spec_*.py"]);
    }

    #[test]
    fn reads_python_files_written_over_several_lines_and_in_any_pytest_table() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("setup.cfg"),
            "[tool:pytest]\npython_files =\n    check_*.py\n    t_*.py\nx = 1\n",
        )
        .unwrap();
        assert_eq!(test_file_patterns(dir.path()), ["check_*.py", "t_*.py"]);
        // An empty pytest.ini still is the configuration: pytest's default.
        std::fs::write(dir.path().join("pytest.ini"), "").unwrap();
        assert_eq!(test_file_patterns(dir.path()), ["test_*.py", "*_test.py"]);
        std::fs::remove_file(dir.path().join("pytest.ini")).unwrap();
        // pytest 9's `[tool.pytest]` with native lists.
        std::fs::write(dir.path().join("pyproject.toml"), "[tool.pytest]\npython_files = [\"it_*.py\"]\n").unwrap();
        assert_eq!(test_file_patterns(dir.path()), ["it_*.py"]);
        assert!(glob_match("test_[ab].py", "test_a.py") && !glob_match("test_[!ab].py", "test_a.py"));
        assert!(glob_match("test_[!ab].py", "test_c.py") && !glob_match("test_[ab].py", "test_c.py"));
    }

    #[test]
    fn a_fixture_is_searched_where_pytest_lets_tests_see_it() {
        let root = Path::new("/p");
        let default = vec!["test_*.py".to_owned(), "*_test.py".to_owned()];
        let at = |path: &'static str, in_project: bool| searched(root, Path::new(path), in_project, &default);
        assert_eq!(at("/p/tests/test_a.py", true), Searched::Itself);
        assert_eq!(at("/p/tests/conftest.py", true), Searched::Below(Path::new("/p/tests")));
        // A module that `pytest_plugins` loads, or that a conftest imports.
        assert_eq!(at("/p/tests/fixtures.py", true), Searched::Below(root));
        assert_eq!(at("/p/.venv/lib/python3.12/site-packages/_pytest/tmpdir.py", false), Searched::Below(root));
    }

    #[test]
    fn reads_pytest11_entry_points() {
        let text =
            "[console_scripts]\nx = a:b\n\n[pytest11]\nmock = pytest_mock\nasyncio = pytest_asyncio.plugin:main\n";
        assert_eq!(pytest11_modules(text), ["pytest_mock", "pytest_asyncio.plugin"]);
    }

    #[test]
    fn finds_module_files_and_packages() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("pkg/sub")).unwrap();
        std::fs::write(dir.path().join("pkg/fixtures.py"), "").unwrap();
        std::fs::write(dir.path().join("pkg/sub/__init__.py"), "").unwrap();
        let search = [dir.path().to_path_buf()];
        assert_eq!(module_file("pkg.fixtures", &search), Some(dir.path().join("pkg/fixtures.py")));
        assert_eq!(module_file("pkg.sub", &search), Some(dir.path().join("pkg/sub/__init__.py")));
        assert_eq!(module_file("pkg.none", &search), None);
    }

    fn write_file(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn fake_site_packages(dir: &Path) -> PathBuf {
        let site = dir.join("site-packages");
        write_file(&site.join("pytest_mock-3.0.dist-info/entry_points.txt"), "[pytest11]\nmock = pytest_mock\n");
        write_file(&site.join("pytest_mock.py"), "");
        write_file(&site.join("_pytest/fixtures.py"), "");
        site
    }

    #[test]
    fn caches_the_plugin_and_pytest_tail() {
        let dir = tempfile::tempdir().unwrap();
        let site = fake_site_packages(dir.path());
        let roots = [site.clone()];
        let now = Instant::now();

        let (first, hit) = cached_tail(&roots, now);
        assert!(!hit);
        assert_eq!(*first, [site.join("pytest_mock.py"), site.join("_pytest/fixtures.py")]);

        // The unchanged folders answer from the cache: same shared tail, no rescan.
        let (second, hit) = cached_tail(&roots, now);
        assert!(hit);
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(first, second);
    }

    #[test]
    fn package_and_pytest_changes_invalidate_the_cached_tail() {
        let dir = tempfile::tempdir().unwrap();
        let site = fake_site_packages(dir.path());
        let roots = [site.clone()];
        let mut now = Instant::now();

        let (initial, hit) = cached_tail(&roots, now);
        assert!(!hit);
        assert!(initial.contains(&site.join("pytest_mock.py")));

        // A newly installed plugin's dist-info entry point.
        write_file(
            &site.join("pytest_asyncio-0.23.dist-info/entry_points.txt"),
            "[pytest11]\nasyncio = pytest_asyncio.plugin\n",
        );
        write_file(&site.join("pytest_asyncio/plugin.py"), "");
        now += Duration::from_secs(5);
        let (added, hit) = cached_tail(&roots, now);
        assert!(!hit);
        assert!(!Arc::ptr_eq(&initial, &added));
        assert!(added.contains(&site.join("pytest_asyncio/plugin.py")));
        assert!(added.contains(&site.join("pytest_mock.py")));

        // A removed distribution.
        std::fs::remove_dir_all(site.join("pytest_mock-3.0.dist-info")).unwrap();
        now += Duration::from_secs(5);
        let (removed, hit) = cached_tail(&roots, now);
        assert!(!hit);
        assert!(!removed.contains(&site.join("pytest_mock.py")));
        assert!(removed.contains(&site.join("pytest_asyncio/plugin.py")));

        // A pytest upgrade: a new module in `_pytest`.
        write_file(&site.join("_pytest/new_plugin.py"), "");
        now += Duration::from_secs(5);
        let (upgraded, hit) = cached_tail(&roots, now);
        assert!(!hit);
        assert!(upgraded.contains(&site.join("_pytest/new_plugin.py")));

        // A new module in a `_pytest` subpackage: the subpackage's folder changes, not `_pytest`'s.
        write_file(&site.join("_pytest/sub/base.py"), "");
        now += Duration::from_secs(5);
        let (sub_base, hit) = cached_tail(&roots, now);
        assert!(!hit);
        assert!(sub_base.contains(&site.join("_pytest/sub/base.py")));
        write_file(&site.join("_pytest/sub/ext.py"), "");
        now += Duration::from_secs(5);
        let (sub_ext, hit) = cached_tail(&roots, now);
        assert!(!hit);
        assert!(sub_ext.contains(&site.join("_pytest/sub/ext.py")));
    }

    #[test]
    fn an_unchanged_tail_is_not_restamped_within_the_ttl() {
        let dir = tempfile::tempdir().unwrap();
        let site = fake_site_packages(dir.path());
        let roots = [site.clone()];
        let now = Instant::now();

        let (first, hit) = cached_tail(&roots, now);
        assert!(!hit);

        // A second call at the same instant is a cache hit sharing the same tail.
        let (second, hit) = cached_tail(&roots, now);
        assert!(hit);
        assert!(Arc::ptr_eq(&first, &second));

        // A newly installed plugin made after the first call is not seen inside the TTL: the
        // cached tail is served without restamping the folders.
        write_file(
            &site.join("pytest_asyncio-0.23.dist-info/entry_points.txt"),
            "[pytest11]\nasyncio = pytest_asyncio.plugin\n",
        );
        write_file(&site.join("pytest_asyncio/plugin.py"), "");
        let within = now + TAIL_STAMP_TTL - Duration::from_millis(1);
        let (stale, hit) = cached_tail(&roots, within);
        assert!(hit);
        assert!(Arc::ptr_eq(&first, &stale));
        assert!(!stale.contains(&site.join("pytest_asyncio/plugin.py")));

        // Once the TTL has passed, the folders are restamped and the change is picked up.
        let expired = now + TAIL_STAMP_TTL;
        let (rebuilt, hit) = cached_tail(&roots, expired);
        assert!(!hit);
        assert!(!Arc::ptr_eq(&first, &rebuilt));
        assert!(rebuilt.contains(&site.join("pytest_asyncio/plugin.py")));

        // An expired check that finds no change serves the same tail and refreshes `checked`.
        let refreshed = expired + TAIL_STAMP_TTL;
        let (same, hit) = cached_tail(&roots, refreshed);
        assert!(hit);
        assert!(Arc::ptr_eq(&rebuilt, &same));

        // Because `checked` moved to `refreshed`, a later change is not seen within the TTL of
        // that check, then is seen once the TTL from `refreshed` passes.
        write_file(&site.join("_pytest/new_plugin.py"), "");
        let (still, hit) = cached_tail(&roots, refreshed + TAIL_STAMP_TTL - Duration::from_millis(1));
        assert!(hit);
        assert!(Arc::ptr_eq(&rebuilt, &still));
        assert!(!still.contains(&site.join("_pytest/new_plugin.py")));
        let (seen, hit) = cached_tail(&roots, refreshed + TAIL_STAMP_TTL);
        assert!(!hit);
        assert!(seen.contains(&site.join("_pytest/new_plugin.py")));
    }

    #[test]
    fn tails_of_different_site_packages_stay_separate() {
        let dir = tempfile::tempdir().unwrap();
        let a = fake_site_packages(&dir.path().join("a"));
        let b = fake_site_packages(&dir.path().join("b"));
        write_file(
            &b.join("pytest_asyncio-0.23.dist-info/entry_points.txt"),
            "[pytest11]\nasyncio = pytest_asyncio.plugin\n",
        );
        write_file(&b.join("pytest_asyncio/plugin.py"), "");

        let now = Instant::now();
        let (tail_a, hit_a) = cached_tail(std::slice::from_ref(&a), now);
        let (tail_b, hit_b) = cached_tail(std::slice::from_ref(&b), now);
        assert!(!hit_a && !hit_b);
        assert!(!tail_a.contains(&b.join("pytest_asyncio/plugin.py")));
        assert!(tail_b.contains(&b.join("pytest_asyncio/plugin.py")));

        assert!(cached_tail(std::slice::from_ref(&a), now).1);
        assert!(cached_tail(std::slice::from_ref(&b), now).1);
    }

    /// A `Host` with an open project in `base/project`.
    fn test_host(base: &Path) -> (Host, Arc<Project>) {
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = Host::new(HostConfig::for_test(base));
        let project = host.open_project("main", &root).unwrap();
        (host, project)
    }

    /// 0-based line and UTF-16 column of the first `needle` in `text`, `skip` characters in.
    fn pos_of(text: &str, needle: &str, skip: usize) -> Pos {
        let at = text.find(needle).unwrap_or_else(|| panic!("{needle:?} not found")) + skip;
        let before = &text[..at];
        let line = before.matches('\n').count() as u32;
        let line_start = before.rfind('\n').map_or(0, |i| i + 1);
        let col = text[line_start..at].encode_utf16().count() as u32;
        Pos::new(line, col)
    }

    fn fixture_names(module: &PytestModule) -> Vec<&str> {
        module.fixtures.iter().map(|f| f.name.as_str()).collect()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_open_documents_module_is_reused_until_it_is_edited() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let syntax = host.syntax();
        let path = project.root.join("test_mod.py");
        let text =
            "import pytest\n\n\n@pytest.fixture\ndef a():\n    return 1\n\n\ndef test_it(a):\n    assert a == 1\n";
        std::fs::write(&path, text).unwrap();
        let info = project.documents.open(&path).unwrap();

        let names = |at: &PytestFixtureAt| -> Vec<String> {
            at.completions.as_ref().expect("parameter slot").iter().map(|item| item.name.clone()).collect()
        };
        let at_pos = pos_of(&info.text, "(a)", 1);
        let at = fixture_at(&project, &syntax, info.id, info.version, &path, &info.text, at_pos);
        let reference = at.reference.as_ref().expect("the parameter asks for a fixture");
        assert_eq!(reference.name, "a");
        let definition = reference.definition.as_ref().expect("defined in the document");
        assert_eq!(definition.path, IpcPath::from(path.clone()));
        assert_eq!(names(&at), ["a"]);

        // The parsed module is cached by document version and shared with `module_of`.
        let cached = PYTEST_MODULES
            .lock()
            .unwrap()
            .get(&(info.id, info.version))
            .cloned()
            .expect("fixture_at cached the module");
        let first = module_of(&project, &syntax, &path).expect("parsed module");
        assert!(Arc::ptr_eq(&first, &cached));
        let second = module_of(&project, &syntax, &path).expect("parsed module");
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(fixture_names(&first), ["a"]);

        // Editing the open document gives a new version with the new fixture.
        let end = info.text.encode_utf16().count() as u32;
        let insert = "\n@pytest.fixture\ndef b():\n    return 2\n";
        let edit = ChangeSet { changes: vec![TextChange { from: end, to: end, insert: insert.into() }] };
        let version = project.documents.edit(info.id, info.version, edit).unwrap();
        assert!(version > info.version);
        let snap = project.documents.text_snapshot(info.id).unwrap();
        assert_eq!(snap.version, version);
        let edited = module_of(&project, &syntax, &path).expect("parsed module");
        assert!(!Arc::ptr_eq(&first, &edited));
        assert_eq!(fixture_names(&edited), ["a", "b"]);
        assert!(Arc::ptr_eq(&edited, &module_of(&project, &syntax, &path).expect("cached module")));
        let at_pos = pos_of(&snap.text, "(a)", 1);
        let at = fixture_at(&project, &syntax, info.id, snap.version, &path, &snap.text, at_pos);
        assert_eq!(names(&at), ["a", "b"]);
        crate::ops::project::close_project(&host, "main");
    }

    #[test]
    fn the_closed_file_cache_is_bounded() {
        let cache = Mutex::new(HashMap::new());
        let stamp = (SystemTime::now(), 1);
        for i in 0..=(MAX_CACHED_CLOSED_MODULES as u32) {
            let path = PathBuf::from(format!("module_{i}.py"));
            let module = cached_closed_module(&cache, &path, stamp, || Some(Arc::new(PytestModule::default())));
            assert!(module.is_some());
            assert!(cache.lock().unwrap().len() <= MAX_CACHED_CLOSED_MODULES);
        }
        let cache = cache.lock().unwrap();
        assert_eq!(cache.len(), 1);
        assert!(cache.contains_key(Path::new("module_256.py")));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn layer_modules_are_reused_until_the_ttl_expires() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let syntax = host.syntax();
        let conftest = project.root.join("conftest.py");
        let tail = base.join("venv/lib/site-packages/plugin.py");
        let conftest_text = "import pytest\n\n\n@pytest.fixture\ndef db():\n    return 1\n";
        let tail_text = "import pytest\n\n\n@pytest.fixture\ndef installed():\n    return 1\n";
        write_file(&conftest, conftest_text);
        write_file(&tail, tail_text);
        let path = project.root.join("test_mod.py");
        let own = Arc::new(syntax.pytest_module(&python(), "def test_it(db, installed):\n    pass\n"));
        let scope = Scope { search: vec![project.root.clone()], tail: Arc::new(vec![tail.clone()]) };
        let now = Instant::now();

        let first = scope.layers_at(&project, &syntax, &path, own.clone(), now);
        let paths: Vec<&Path> = first.iter().map(|(p, _)| p.as_path()).collect();
        assert_eq!(paths, [path.as_path(), conftest.as_path(), tail.as_path()]);
        assert_eq!(fixture_names(&first[1].1), ["db"]);
        assert_eq!(fixture_names(&first[2].1), ["installed"]);

        // Repeated requests within the TTL share the cached closed modules.
        let second = scope.layers_at(&project, &syntax, &path, own.clone(), now);
        assert_eq!(second.len(), first.len());
        for (a, b) in first.iter().zip(&second) {
            assert_eq!(a.0, b.0);
            assert!(Arc::ptr_eq(&a.1, &b.1));
        }

        // An edited installed file is not statted again within the TTL; a project file is.
        let edited_conftest = "import pytest\n\n\n@pytest.fixture\ndef db2():\n    return 2\n";
        let edited_tail = "import pytest\n\n\n@pytest.fixture\ndef installed2():\n    return 2\n";
        write_file(&conftest, edited_conftest);
        write_file(&tail, edited_tail);
        let cached = scope.layers_at(&project, &syntax, &path, own.clone(), now + Duration::from_millis(1));
        assert!(Arc::ptr_eq(&first[2].1, &cached[2].1));
        assert_eq!(fixture_names(&cached[1].1), ["db2"]);
        assert_eq!(fixture_names(&cached[2].1), ["installed"]);

        let refreshed = scope.layers_at(&project, &syntax, &path, own, now + TAIL_STAMP_TTL);
        let paths: Vec<&Path> = refreshed.iter().map(|(p, _)| p.as_path()).collect();
        assert_eq!(paths, [path.as_path(), conftest.as_path(), tail.as_path()]);
        assert!(!Arc::ptr_eq(&first[1].1, &refreshed[1].1));
        assert!(!Arc::ptr_eq(&first[2].1, &refreshed[2].1));
        assert_eq!(fixture_names(&refreshed[1].1), ["db2"]);
        assert_eq!(fixture_names(&refreshed[2].1), ["installed2"]);
        crate::ops::project::close_project(&host, "main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_changed_tail_generation_drops_cached_layers() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let syntax = host.syntax();
        let tail = base.join("site/plugin.py");
        write_file(&tail, "import pytest\n\n\n@pytest.fixture\ndef one():\n    return 1\n");
        let path = project.root.join("test_mod.py");
        let own = Arc::new(syntax.pytest_module(&python(), "def test_it(one):\n    pass\n"));
        let now = Instant::now();
        let first_scope = Scope { search: vec![project.root.clone()], tail: Arc::new(vec![tail.clone()]) };
        let first = first_scope.layers_at(&project, &syntax, &path, own.clone(), now);
        assert_eq!(fixture_names(&first[1].1), ["one"]);

        let cached = first_scope.layers_at(&project, &syntax, &path, own.clone(), now);
        assert!(Arc::ptr_eq(&first[1].1, &cached[1].1));

        let extra = base.join("site/other.py");
        write_file(&extra, "import pytest\n\n\n@pytest.fixture\ndef two():\n    return 2\n");
        let edited_tail = "import pytest\n\n\n@pytest.fixture\ndef one_b():\n    return 3\n";
        write_file(&tail, edited_tail);
        let rebuilt_scope =
            Scope { search: vec![project.root.clone()], tail: Arc::new(vec![tail.clone(), extra.clone()]) };
        let rebuilt = rebuilt_scope.layers_at(&project, &syntax, &path, own, now);
        let paths: Vec<&Path> = rebuilt.iter().map(|(p, _)| p.as_path()).collect();
        assert_eq!(paths, [path.as_path(), tail.as_path(), extra.as_path()]);
        assert!(!Arc::ptr_eq(&first[1].1, &rebuilt[1].1));
        assert_eq!(fixture_names(&rebuilt[1].1), ["one_b"]);
        assert_eq!(fixture_names(&rebuilt[2].1), ["two"]);
        crate::ops::project::close_project(&host, "main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn editing_an_open_conftest_is_seen_immediately() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let syntax = host.syntax();
        let conftest = project.root.join("conftest.py");
        write_file(&conftest, "import pytest\n\n\n@pytest.fixture\ndef base():\n    return 1\n");
        let path = project.root.join("test_mod.py");
        write_file(&path, "def test_it(base):\n    pass\n");
        project.documents.open(&path).unwrap();
        let scope = Scope::new(&project);
        let own = Arc::new(syntax.pytest_module(&python(), "def test_it(base):\n    pass\n"));
        let now = Instant::now();

        // The first request caches the closed conftest.py.
        let first = scope.layers_at(&project, &syntax, &path, own.clone(), now);
        assert_eq!(fixture_names(&first[1].1), ["base"]);

        // Opening and editing conftest.py is seen at once, before the closed-file TTL expires.
        let conftest_info = project.documents.open(&conftest).unwrap();
        let end = conftest_info.text.encode_utf16().count() as u32;
        let insert = "\n\n@pytest.fixture\ndef extra():\n    return 2\n";
        let edit = ChangeSet { changes: vec![TextChange { from: end, to: end, insert: insert.into() }] };
        project.documents.edit(conftest_info.id, conftest_info.version, edit).unwrap();
        let second = scope.layers_at(&project, &syntax, &path, own, now + Duration::from_millis(1));
        assert_eq!(fixture_names(&second[1].1), ["base", "extra"]);
        crate::ops::project::close_project(&host, "main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn relative_imports_with_different_dot_counts_resolve_separately() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let syntax = host.syntax();
        let near = project.root.join("dir/foo.py");
        let far = project.root.join("foo.py");
        write_file(&near, "import pytest\n\n\n@pytest.fixture\ndef near():\n    return 1\n");
        write_file(&far, "import pytest\n\n\n@pytest.fixture\ndef far():\n    return 2\n");
        let path = project.root.join("dir/test_mod.py");
        let text = "from .foo import near\nfrom ..foo import far\n\ndef test_it(near, far):\n    pass\n";
        write_file(&path, text);
        let own = Arc::new(syntax.pytest_module(&python(), text));
        let scope = Scope { search: vec![project.root.clone()], tail: Arc::new(Vec::new()) };
        let now = Instant::now();

        // `.foo` resolves in the file's folder, `..foo` one folder up: one import memo entry
        // per module as written, never colliding on the trimmed name `foo`.
        let layers = scope.layers_at(&project, &syntax, &path, own, now);
        let paths: Vec<&Path> = layers.iter().map(|(p, _)| p.as_path()).collect();
        assert_eq!(paths, [path.as_path(), near.as_path(), far.as_path()]);
        assert_eq!(fixture_names(&layers[1].1), ["near"]);
        assert_eq!(fixture_names(&layers[2].1), ["far"]);
        crate::ops::project::close_project(&host, "main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_module_imported_by_several_names_is_one_layer_and_reread_after_an_edit() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let syntax = host.syntax();
        let shared = project.root.join("tests/shared.py");
        let shared_text = concat!(
            "import pytest\n\n\n",
            "@pytest.fixture\ndef a():\n    return 1\n\n\n",
            "@pytest.fixture\ndef b():\n    return 2\n",
        );
        write_file(&shared, shared_text);
        let path = project.root.join("tests/test_mod.py");
        let text = "from tests.shared import a, b\n\ndef test_it(a, b):\n    pass\n";
        write_file(&path, text);
        let own = Arc::new(syntax.pytest_module(&python(), text));
        let scope = Scope { search: vec![project.root.clone()], tail: Arc::new(Vec::new()) };
        let now = Instant::now();

        // Both imported names resolve to one layer of the shared module, with both fixtures.
        let first = scope.layers_at(&project, &syntax, &path, own.clone(), now);
        let paths: Vec<&Path> = first.iter().map(|(p, _)| p.as_path()).collect();
        assert_eq!(paths, [path.as_path(), shared.as_path()]);
        assert_eq!(fixture_names(&first[1].1), ["a", "b"]);

        // The module memo lives only for one call: an on-disk edit is seen within the TTL.
        let edited_text = concat!(
            "import pytest\n\n\n",
            "@pytest.fixture\ndef a():\n    return 10\n\n\n",
            "@pytest.fixture(name=\"renamed\")\ndef b():\n    return 2\n",
        );
        write_file(&shared, edited_text);
        let second = scope.layers_at(&project, &syntax, &path, own, now + Duration::from_millis(1));
        let paths: Vec<&Path> = second.iter().map(|(p, _)| p.as_path()).collect();
        assert_eq!(paths, [path.as_path(), shared.as_path()]);
        assert_eq!(fixture_names(&second[1].1), ["a", "renamed"]);
        crate::ops::project::close_project(&host, "main");
    }
}
