use super::blocking;
use super::pytest_fixtures::{
    PytestFixtureAt, PytestFixtureRename, PytestFixtureTarget, PytestFixtureUsages, fixture_at, fixture_target,
    fixture_usages, rename_fixture,
};
use super::python_stubs::{
    PythonStubLinks, counterpart_candidates, interpreter_site_packages, match_declarations, module_name, site_packages,
    stub_path,
};
use crate::Host;
use crate::Project;
use ide_command::command;
use ide_core::{DocId, IdeResult, IpcPath, LanguageId, Location, Pos, RequestId};
use ide_index::python_library::{PythonImportCandidate, PythonLibraries};
use ide_index::{ExtensionCount, FileMatch, IndexStatus, SymbolFilter, SymbolMatch};
use ide_language::{CSS_VARIABLE, FileReference, WebReference};
use ide_workspace::file_refs::{self, PathCompletion};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// A web reference no language server resolves and where it points: `class="card"` →
/// `.card` selectors, `id` → `#id` selectors, `href="#top"` → the element, `var(--x)` →
/// `--x:` declarations.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WebGoto {
    pub reference: WebReference,
    pub targets: Vec<Location>,
}

const MAX_WEB_TARGETS: usize = 200;

/// A custom property declaration (`--accent: #3b82f6`), for `var(--…)` completion and hover.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CssVariable {
    pub name: String,
    /// The declared value, whitespace collapsed.
    pub value: Option<String>,
    pub location: Location,
}

const MAX_CSS_VARIABLES: usize = 5000;

/// A Python class definition and the base names written in its source. The UI builds a
/// name → locations index from every class in the project (attached dependency roots
/// included) to compute ↑ overrides / ↓ overridden gutter markers without a language
/// server's type-hierarchy provider.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ClassInheritance {
    /// Start of the class definition's selection range (0-based line, UTF-16 column).
    pub path: IpcPath,
    pub line: u32,
    pub col: u32,
    pub name: String,
    /// Base names as written in source (bare name, e.g. `AllToAllTokenDispatcher`; a
    /// qualified name keeps only its last segment).
    pub bases: Vec<String>,
}

/// The project root and its resource roots (served at `/`), for file references.
fn reference_roots(project: &Project) -> (PathBuf, Vec<PathBuf>) {
    let resources = project.roots().resource_dirs().iter().map(|d| project.root.join(d)).collect();
    (project.root.clone(), resources)
}

/// The folders a web server answers `/` with: the Web facets' content folders, else the one
/// Eclipse's deployment assembly or a `WEB-INF/web.xml` marks.
fn web_content_roots(project: &Project) -> Vec<PathBuf> {
    let configured: Vec<String> = project.settings.read_effective(|s| {
        s.project_structure
            .facets
            .iter()
            .filter(|f| f.kind == "web")
            .map(ide_core::settings::FacetConfig::web_dir)
            .filter(|d| !d.trim().is_empty())
            .collect()
    });
    if configured.is_empty() {
        return ide_workspace::roots::eclipse::web_root(&project.root)
            .map(|web| vec![project.root.join(web)])
            .unwrap_or_default();
    }
    configured.iter().map(|d| project.root.join(d)).collect()
}

#[command(trust = always)]
pub fn index_status(host: &Host, window: &str) -> IdeResult<IndexStatus> {
    Ok(host.project(window)?.index.status())
}

#[command(trust = always)]
pub fn index_set_paused(host: &Host, window: &str, id: ide_core::TaskId, paused: bool) -> IdeResult<()> {
    host.project(window)?.index.set_scan_paused(id, paused);
    Ok(())
}

#[command(trust = always)]
pub fn index_file_extensions(host: &Host, window: &str) -> IdeResult<Vec<ExtensionCount>> {
    // Most common first.
    Ok(host.project(window)?.index.file_extensions())
}

#[command(trust = always)]
pub async fn find_files(host: &Host, window: &str, query: String, limit: u32) -> IdeResult<Vec<FileMatch>> {
    let project = host.project(window)?;
    blocking(move || Ok(project.index.find_files(&query, limit as usize))).await
}

#[command(trust = always)]
pub async fn find_files_named(host: &Host, window: &str, name: String) -> IdeResult<Vec<IpcPath>> {
    let project = host.project(window)?;
    blocking(move || Ok(project.index.files_named(&name).into_iter().map(Into::into).collect())).await
}

/// The files of a custom scope (`file:src//*.ts`), for the Project view's scope panes.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ScopeFiles {
    pub paths: Vec<IpcPath>,
    /// More files than `limit` matched; `paths` holds the first ones.
    pub truncated: bool,
}

#[command(trust = always)]
pub async fn scope_files(host: &Host, window: &str, pattern: String, limit: u32) -> IdeResult<ScopeFiles> {
    let project = host.project(window)?;
    blocking(move || {
        let mask = ide_search::FileMask::new(&[], &project.search_excludes())?;
        let scope = ide_search::SearchScope::Pattern { pattern };
        let mut files =
            ide_search::scope_files(&project.root, &scope, &mask, None, &ide_core::CancellationToken::new())?;
        files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        let truncated = files.len() > limit as usize;
        files.truncate(limit as usize);
        Ok(ScopeFiles { paths: files.into_iter().map(|f| f.path.into()).collect(), truncated })
    })
    .await
}

/// Folders holding indexed files, for `@` references.
#[command(trust = always)]
pub async fn find_dirs(host: &Host, window: &str, query: String, limit: u32) -> IdeResult<Vec<FileMatch>> {
    let project = host.project(window)?;
    blocking(move || Ok(project.index.find_dirs(&query, limit as usize))).await
}

#[command(trust = always)]
pub async fn find_symbols(
    host: &Host,
    window: &str,
    query: String,
    filter: SymbolFilter,
    limit: u32,
) -> IdeResult<Vec<SymbolMatch>> {
    let project = host.project(window)?;
    blocking(move || Ok(project.index.find_symbols(&query, filter, limit as usize))).await
}

/// Index symbols named exactly one of `names` inside `within` (an agent task's folder).
#[command(trust = always)]
pub async fn find_symbols_named(
    host: &Host,
    window: &str,
    names: Vec<String>,
    within: IpcPath,
) -> IdeResult<Vec<SymbolMatch>> {
    // At most `SYMBOLS_PER_NAME` each: every name an agent reply shows, in one lookup.
    const SYMBOLS_PER_NAME: usize = 50;
    let project = host.project(window)?;
    blocking(move || Ok(project.index.symbols_named_any(&names, &PathBuf::from(within), SYMBOLS_PER_NAME))).await
}

#[command(trust = always)]
pub fn mark_recent(host: &Host, window: &str, path: PathBuf) -> IdeResult<()> {
    host.project(window)?.index.mark_recent(&path);
    Ok(())
}

#[command(trust = always)]
pub fn remove_recent(host: &Host, window: &str, path: PathBuf) -> IdeResult<()> {
    host.project(window)?.index.remove_recent(&path);
    Ok(())
}

/// Recently opened files, most recent first (⌘E).
#[command(trust = always)]
pub fn recent_files(host: &Host, window: &str) -> IdeResult<Vec<ide_core::IpcPath>> {
    Ok(host.project(window)?.index.recent_files().into_iter().map(Into::into).collect())
}

/// The web reference at `pos` of `doc` and its targets; `None` when there is no reference.
#[command(trust = always)]
pub async fn web_goto(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<Option<WebGoto>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        let snap = project.documents.snapshot(doc)?;
        if snap.large {
            return Ok(None);
        }
        let Some(reference) = syntax.web_reference_at(&snap.language, &snap.text, pos) else { return Ok(None) };
        let here = |range| Location { path: snap.path.clone(), range, uri: None };
        let targets = match reference.symbol() {
            None => syntax.web_anchors(&snap.language, &snap.text, &reference.name).into_iter().map(here).collect(),
            Some((name, kind)) => {
                // The open document from its (possibly unsaved) text, other files from the index.
                let mut targets: Vec<Location> = syntax
                    .web_definitions(&snap.language, &snap.text)
                    .into_iter()
                    .filter(|t| t.name == name && t.kind == kind)
                    .map(|t| here(t.range))
                    .collect();
                targets.extend(
                    project
                        .index
                        .symbols_named(&name, Some(kind), MAX_WEB_TARGETS)
                        .into_iter()
                        .filter(|m| *m.path != *snap.path)
                        .map(|m| Location { path: m.path, range: m.range, uri: None }),
                );
                targets
            }
        };
        Ok(Some(WebGoto { reference, targets }))
    })
    .await
}

/// Custom properties declared in `doc` (from its current text, first) and in the project's
/// other stylesheets (from the index, so kept up to date as files change).
#[command(trust = always)]
pub async fn web_css_variables(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<CssVariable>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        let snap = project.documents.snapshot(doc)?;
        let own = if snap.large { Vec::new() } else { syntax.web_definitions(&snap.language, &snap.text) };
        let mut out: Vec<CssVariable> = own
            .into_iter()
            .filter(|t| t.kind == CSS_VARIABLE)
            .map(|t| CssVariable {
                name: t.name,
                value: t.container,
                location: Location { path: snap.path.clone(), range: t.range, uri: None },
            })
            .collect();
        out.extend(
            project
                .index
                .symbols_prefixed("--", CSS_VARIABLE, MAX_CSS_VARIABLES)
                .into_iter()
                .filter(|m| *m.path != *snap.path)
                .map(|m| CssVariable {
                    name: m.name,
                    value: m.container,
                    location: Location { path: m.path, range: m.range, uri: None },
                }),
        );
        Ok(out)
    })
    .await
}

/// The file a Python import path (`a.b.c`, or `.x` relative to `from`) names; `None` when
/// no project or content root has it.
#[command(trust = always)]
pub async fn nav_resolve_module(host: &Host, window: &str, name: String, from: IpcPath) -> IdeResult<Option<IpcPath>> {
    // `a.b.c` is `a/b/c.py(i)` or `a/b/c/__init__.py(i)` in the project or one of its content roots
    // (an attached dependency project included). Neither the language server (it analyses a single
    // root) nor the definition index resolves a package segment, so ⌘B on the `a.b` of
    // `from a.b import x` needs this.
    let project = host.project(window)?;
    let config_dir = host.config_dir.clone();
    let local_data_dir = host.local_data_dir.clone();
    blocking(move || {
        let from = PathBuf::from(from);
        let mut roots = crate::project::navigation_roots(&project, &from);
        roots = super::python::with_user_paths(roots, &config_dir, &project, None, Some(&from));
        let settings = project.settings.effective();
        if let Some(interpreter) = ide_sdk::apply::python_interpreter_near(&project.root, Some(&from), &settings) {
            roots.extend(python_interpreter_paths(&interpreter));
        }
        if let Some(paths) = std::env::var_os("PYTHONPATH") {
            roots.extend(std::env::split_paths(&paths));
        }
        if let Some(path) = resolve_python_module(&name, &from, &roots) {
            return Ok(Some(IpcPath::from(path)));
        }
        Ok(python_builtin_stub(&name, &local_data_dir).map(IpcPath::from))
    })
    .await
}

static PYTHON_PATH_CACHE: LazyLock<Mutex<HashMap<PathBuf, (Instant, Vec<PathBuf>)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn python_interpreter_paths(interpreter: &Path) -> Vec<PathBuf> {
    const TTL: Duration = Duration::from_secs(60);
    if let Ok(cache) = PYTHON_PATH_CACHE.lock() {
        if let Some((at, paths)) = cache.get(interpreter)
            && at.elapsed() < TTL
        {
            return paths.clone();
        }
    }
    let paths =
        ide_sdk::libraries::python_sys_path(interpreter, &ide_core::CancellationToken::new()).unwrap_or_default();
    if let Ok(mut cache) = PYTHON_PATH_CACHE.lock() {
        cache.retain(|_, (at, _)| at.elapsed() < TTL);
        cache.insert(interpreter.to_path_buf(), (Instant::now(), paths.clone()));
    }
    paths
}

fn python_builtin_stub(name: &str, local_data_dir: &Path) -> Option<PathBuf> {
    let module = name.strip_prefix("__builtin__.").unwrap_or(name);
    let source = match module {
        "time" => {
            r#"# Compatibility declarations for the Python 2.3 built-in time module.

def time():
    pass

def clock():
    pass

def sleep(seconds):
    pass

def strftime(format, tuple=None):
    pass

def strptime(string, format):
    pass

def localtime(seconds=None):
    pass

def gmtime(seconds=None):
    pass

def mktime(tuple):
    pass

def asctime(tuple=None):
    pass

def ctime(seconds=None):
    pass

def tzset():
    pass
"#
        }
        _ => return None,
    };
    let path = local_data_dir.join("python-stubs").join("2.3").join(format!("{module}.py"));
    if !path.is_file() {
        std::fs::create_dir_all(path.parent()?).ok()?;
        std::fs::write(&path, source).ok()?;
    }
    Some(path)
}

fn resolve_python_module(name: &str, from: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    let dots = name.len() - name.trim_start_matches('.').len();
    let parts: Vec<&str> = name.split('.').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }
    let relative = parts.iter().collect::<PathBuf>();
    let bases: Vec<PathBuf> = if dots > 0 {
        let dir = from.parent().map(Path::to_path_buf).unwrap_or_else(|| from.to_path_buf());
        let base = (0..dots.saturating_sub(1)).fold(dir, |p, _| p.parent().map(Path::to_path_buf).unwrap_or(p));
        vec![base]
    } else {
        roots.to_vec()
    };
    bases.into_iter().find_map(|base| {
        let dir = base.join(&relative);
        [dir.with_extension("py"), dir.with_extension("pyi"), dir.join("__init__.py"), dir.join("__init__.pyi")]
            .into_iter()
            .find(|candidate| candidate.is_file())
    })
}

#[cfg(test)]
mod python_module_resolution_tests {
    use super::{python_builtin_stub, resolve_python_module};

    #[test]
    fn resolves_modules_from_interpreter_and_pythonpath_roots() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        let interpreter_path = temp.path().join("interpreter-path");
        let pythonpath = temp.path().join("pythonpath");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&interpreter_path).unwrap();
        std::fs::create_dir_all(&pythonpath).unwrap();
        let imported = pythonpath.join("KcsCursorType.py");
        std::fs::write(&imported, "class CursorType: pass\n").unwrap();

        assert_eq!(
            resolve_python_module("KcsCursorType", &project.join("main.py"), &[project, interpreter_path, pythonpath],),
            Some(imported),
        );
    }

    #[test]
    fn resolves_relative_imports_from_the_importing_module() {
        let temp = tempfile::tempdir().unwrap();
        let package = temp.path().join("package");
        std::fs::create_dir_all(&package).unwrap();
        let imported = package.join("types.py");
        std::fs::write(&imported, "").unwrap();

        assert_eq!(resolve_python_module(".types", &package.join("main.py"), &[]), Some(imported),);
    }

    #[test]
    fn built_in_time_module_has_a_navigable_stub() {
        let temp = tempfile::tempdir().unwrap();
        let stub = python_builtin_stub("time", temp.path()).unwrap();
        assert_eq!(stub, temp.path().join("python-stubs/2.3/time.py"));
        let source = std::fs::read_to_string(stub).unwrap();
        assert!(source.contains("def sleep(seconds):"));
        assert!(source.contains("def strftime(format, tuple=None):"));
    }
}

/// Index definitions named `name` within the roots `from` may navigate into (its own root
/// plus its configured dependencies).
#[command(trust = always)]
pub async fn nav_index_definitions(
    host: &Host,
    window: &str,
    name: String,
    from: IpcPath,
) -> IdeResult<Vec<SymbolMatch>> {
    // The cross-root answer when the language server cannot resolve an import into an attached
    // dependency project. `from`'s own root is left out: the server sees it, so a name it could
    // not resolve there is not answered by every declaration that happens to share it (any `save`
    // for `repo.save()`).
    let project = host.project(window)?;
    blocking(move || {
        let roots = crate::project::navigation_roots(&project, &from);
        let Some((_own, roots)) = roots.split_first() else { return Ok(Vec::new()) };
        if roots.is_empty() {
            return Ok(Vec::new());
        }
        // Filter inside the index: a cap applied before the root filter can fill with
        // own-root matches and evict the dependency roots entirely.
        Ok(project.index.symbols_named_within(&name, None, roots, 500))
    })
    .await
}

/// Every Python class in the project (attached dependency roots included) and its base names,
/// for native inheritance gutter markers.
#[command(trust = always)]
pub async fn nav_inheritance(host: &Host, window: &str) -> IdeResult<Vec<ClassInheritance>> {
    // The index covers content roots, so this is the whole-project answer when no type-hierarchy
    // provider exists.
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        // Disk-backed classes come from the index: it already parsed every file once for
        // symbols, so no second parse of the project is needed here.
        let mut out = indexed_classes(&project, |path| {
            matches!(path.extension().and_then(std::ffi::OsStr::to_str), Some("py" | "pyi"))
        });
        // Open buffers may be unsaved, so their classes are parsed live (and cached per
        // text/stamp) and replace the index's view of that file. This keeps #3359's
        // "open buffer by its text" behaviour while the disk path is index-backed.
        let open_files: Vec<PathBuf> = project
            .index
            .files_with_extensions(&["py".into(), "pyi".into()], 20_000)
            .into_iter()
            .filter(|path| project.documents.text_of(path).is_some())
            .collect();
        for path in open_files {
            if let Some(classes) = live_classes(&project, &syntax, &path) {
                out.retain(|c| c.path.0 != path);
                out.extend(classes);
            }
        }
        Ok(out)
    })
    .await
}

/// The classes of `paths` only, as [`nav_inheritance`] reports them: an open buffer by its live
/// text, any other file from the index. Lets a save of open files update their entries in a
/// cached whole-project graph without fetching the whole project again.
#[command(trust = always)]
pub async fn nav_inheritance_of(host: &Host, window: &str, paths: Vec<PathBuf>) -> IdeResult<Vec<ClassInheritance>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        let python: Vec<PathBuf> = paths
            .into_iter()
            .filter(|p| matches!(p.extension().and_then(std::ffi::OsStr::to_str), Some("py" | "pyi")))
            .collect();
        if python.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        let mut indexed = Vec::new();
        for path in &python {
            match live_classes(&project, &syntax, path) {
                Some(classes) => out.extend(classes),
                None => indexed.push(path.clone()),
            }
        }
        if !indexed.is_empty() {
            out.extend(indexed_classes(&project, |path| indexed.iter().any(|p| p == path)));
        }
        Ok(out)
    })
    .await
}

/// The index's classes of the files `keep` accepts.
fn indexed_classes(project: &Project, keep: impl Fn(&Path) -> bool) -> Vec<ClassInheritance> {
    project
        .index
        .inheritance()
        .into_iter()
        .filter(|c| keep(&c.path))
        .map(|c| ClassInheritance {
            path: IpcPath::from(c.path.clone()),
            line: c.range.start.line,
            col: c.range.start.col,
            name: c.name.clone(),
            bases: c.bases.clone(),
        })
        .collect()
}

/// The classes of an open Python buffer, parsed from its live text (cached per text); `None` when
/// no editor holds `path`.
fn live_classes(project: &Project, syntax: &ide_language::Syntax, path: &Path) -> Option<Vec<ClassInheritance>> {
    let text = project.documents.text_of(path)?;
    let python = LanguageId::new("python");
    let stamp = Stamp(text_hash(&text));
    let mut cache = CLASS_BASES.lock();
    let classes = match cache.get(path) {
        Some((cached, classes)) if *cached == stamp => classes,
        _ => &cache.entry(path.to_path_buf()).insert_entry((stamp, syntax.class_bases(&python, &text))).into_mut().1,
    };
    Some(
        classes
            .iter()
            .map(|class| ClassInheritance {
                path: IpcPath::from(path.to_path_buf()),
                line: class.line,
                col: class.col,
                name: class.name.clone(),
                bases: class.bases.clone(),
            })
            .collect(),
    )
}

#[derive(Clone, PartialEq, Eq)]
struct Stamp(u64);

fn text_hash(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

type ClassBasesCache = std::collections::HashMap<PathBuf, (Stamp, Vec<ide_language::ClassBases>)>;

/// Class bases per Python file, reused while the file is unchanged.
static CLASS_BASES: std::sync::LazyLock<parking_lot::Mutex<ClassBasesCache>> =
    std::sync::LazyLock::new(Default::default);

/// The existing file or directory a path written in `from` names (`href`, `url()`, a string literal).
#[command(trust = always)]
pub async fn fs_resolve_reference(
    host: &Host,
    window: &str,
    from: IpcPath,
    value: String,
) -> IdeResult<Option<IpcPath>> {
    let project = host.project(window).ok();
    blocking(move || {
        // A `/`-rooted path is what the server serves: in a web project that is the web content
        // folder, before the project root and the resource folders (#8975: a JSP
        // `<jsp:include page="/jsp/a.jsp"/>` names a file under `WebRoot/`).
        if value.starts_with('/')
            && let Some(project) = project.as_deref()
            && let Some(path) =
                web_content_roots(project).iter().find_map(|web| file_refs::resolve_served(&value, web, &from))
        {
            return Ok(Some(path.into()));
        }
        let (root, resources) = project.as_deref().map(reference_roots).unzip();
        let resources = resources.unwrap_or_default();
        Ok(file_refs::resolve(&value, &from, root.as_deref(), &resources).map(Into::into))
    })
    .await
}

/// The file `path` names elsewhere in the project when it reaches it through a symlink: a
/// workspace package a language server links through `node_modules`. `None` for other paths.
#[command(trust = always)]
pub async fn fs_real_project_path(host: &Host, window: &str, path: IpcPath) -> IdeResult<Option<IpcPath>> {
    let Ok(project) = host.project(window) else { return Ok(None) };
    let root = project.root.clone();
    blocking(move || Ok(real_project_path(&path, &root).map(Into::into))).await
}

/// Only for paths spelled under the (canonical) project `root`: shares and other paths are not probed.
fn real_project_path(path: &Path, root: &Path) -> Option<PathBuf> {
    if !path.starts_with(root) || ide_core::network_path::is_network_path(path) {
        return None;
    }
    let real = dunce::canonicalize(path).ok()?;
    (real != path && real.starts_with(root)).then_some(real)
}

/// The file whose folder a path typed in `doc` resolves against.
///
/// A notebook's cell is a document of the language servers only, and its own uri names no file:
/// a relative path typed there has to resolve from the notebook, as it does from a text file.
#[command(trust = always)]
pub async fn nav_document_file(host: &Host, window: &str, doc: DocId) -> IdeResult<Option<IpcPath>> {
    let project = host.project(window)?;
    blocking(move || {
        if let Ok(snap) = project.documents.snapshot(doc) {
            return Ok(Some(snap.path));
        }
        Ok(project.lsp.cell_text(doc).map(|cell| IpcPath::from(cell.path)))
    })
    .await
}

/// Files and folders that continue `prefix`, a path being typed in `from`.
#[command(trust = always)]
pub async fn path_completions(
    host: &Host,
    window: &str,
    from: IpcPath,
    prefix: String,
) -> IdeResult<Vec<PathCompletion>> {
    let project = host.project(window).ok();
    blocking(move || {
        let (root, resources) = project.as_deref().map(reference_roots).unzip();
        let resources = resources.unwrap_or_default();
        Ok(file_refs::complete(&prefix, &from, root.as_deref(), &resources))
    })
    .await
}

/// Paths in an HTML document or stylesheet that name no existing file.
#[command(trust = always)]
pub async fn web_unresolved_references(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<FileReference>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        let snap = project.documents.snapshot(doc)?;
        if snap.large {
            return Ok(Vec::new());
        }
        let (root, resources) = reference_roots(&project);
        Ok(syntax
            .web_file_references(&snap.language, &snap.text)
            .into_iter()
            .filter(|r| {
                file_refs::is_file_reference(&r.value)
                    && !file_refs::path_part(&r.value).is_empty()
                    && file_refs::resolve(&r.value, &snap.path, Some(&root), &resources).is_none()
            })
            .collect())
    })
    .await
}

/// The stub (`.pyi`) of a Python document, or the implementation of a stub, and the
/// functions and classes declared in both: PyCharm's stub gutter markers.
#[command(trust = always)]
pub async fn nav_python_stubs(host: &Host, window: &str, doc: DocId) -> IdeResult<PythonStubLinks> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        let snap = project.documents.snapshot(doc)?;
        if snap.large {
            return Ok(PythonStubLinks::default());
        }
        let path = PathBuf::from(snap.path.clone());
        // Modules are found in the project's Python roots and its virtualenv's site-packages.
        let mut search = super::python::paths(&project);
        let settings = project.settings.effective();
        if let Some(venv) =
            ide_sdk::apply::python_interpreter(&project.root, &settings).and_then(|p| ide_sdk::venv_of(&p))
        {
            search.extend(site_packages(&venv));
        }
        let module = module_name(&path, &search);
        let candidates = counterpart_candidates(&path, &stub_path(&project.root), module.as_deref(), &search);
        let watched = candidates.iter().cloned().map(IpcPath::from).collect();
        let Some(counterpart) = candidates.into_iter().find(|p| project.documents.text_of(p).is_some() || p.is_file())
        else {
            return Ok(PythonStubLinks { candidates: watched, ..Default::default() });
        };
        // A counterpart too large to parse still opens; it just gets no markers.
        let limit = project.documents.max_code_insight_bytes();
        let other = match project.documents.text_of(&counterpart) {
            Some(text) => Some(text).filter(|t| t.len() as u64 <= limit),
            None => std::fs::metadata(&counterpart)
                .is_ok_and(|m| m.len() <= limit)
                .then(|| project.text_of(&counterpart))
                .transpose()?,
        };
        let links = other
            .map(|other| {
                match_declarations(&syntax.outline(&snap.language, &snap.text), &syntax.outline(&snap.language, &other))
            })
            .unwrap_or_default();
        Ok(PythonStubLinks { counterpart: Some(IpcPath::from(counterpart)), links, candidates: watched })
    })
    .await
}

/// pytest fixtures at `pos` of a Python document: the definition pytest uses for the fixture
/// named there (a test's parameter, a `usefixtures` / `getfixturevalue` string), and the
/// fixtures visible where a fixture name goes, for completion.
#[command(trust = always)]
pub async fn nav_pytest_fixtures(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<PytestFixtureAt> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        let snap = project.documents.snapshot(doc)?;
        if snap.large || snap.language.as_str() != "python" {
            return Ok(Default::default());
        }
        Ok(fixture_at(&project, &syntax, &snap.path, &snap.text, pos))
    })
    .await
}

static PYTHON_LIBRARIES: std::sync::LazyLock<PythonLibraries> = std::sync::LazyLock::new(Default::default);

/// Imports that bind `name` from the packages installed in the interpreter of the Python document
/// `doc` (its workspace member's, else the project's): PyCharm's "Import this name" for library
/// symbols, which basedpyright offers for the project and the standard library only. The first
/// request indexes the interpreter's `site-packages` in the background, and a change there
/// re-indexes it; a request waits for the index until cancelled.
#[command(trust = always)]
pub async fn nav_python_library_imports(
    host: &Host,
    window: &str,
    doc: DocId,
    name: String,
    request: RequestId,
) -> IdeResult<Vec<PythonImportCandidate>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    let config_dir = host.config_dir.clone();
    let token = host.begin_request(request);
    let result = blocking(move || {
        // A notebook cell is a document of the language servers only: `documents` holds what the
        // editor opened, so ⌥↵ on a cell's unresolved name used to answer nothing.
        let (language, path) = match project.documents.snapshot(doc) {
            Ok(snap) => (snap.language, snap.path.0),
            Err(e) => match project.lsp.cell_text(doc) {
                Some(cell) => (cell.language, cell.path),
                None => return Err(e),
            },
        };
        if language.as_str() != "python" {
            return Ok(Vec::new());
        }
        let Some(python) = super::sdk::effective_python(&config_dir, &project, Some(&path)) else {
            return Ok(Vec::new());
        };
        let roots = interpreter_site_packages(&python);
        Ok(PYTHON_LIBRARIES.index(&roots, &syntax, &token).map(|index| index.candidates(&name)).unwrap_or_default())
    })
    .await;
    host.end_request(request);
    result
}

/// Find Usages of the pytest fixture at `pos` (its definition, or a place asking for it): every
/// test and fixture parameter, `usefixtures` and `getfixturevalue` string that gets it.
/// None when `pos` names no fixture. Cancellable.
#[command(trust = always)]
pub async fn nav_pytest_fixture_usages(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    request: RequestId,
) -> IdeResult<Option<PytestFixtureUsages>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    let token = host.begin_request(request);
    let result = blocking(move || {
        let snap = project.documents.snapshot(doc)?;
        if snap.large || snap.language.as_str() != "python" {
            return Ok(None);
        }
        fixture_usages(&project, &syntax, &snap.path, &snap.text, pos, &|| token.is_cancelled())
    })
    .await;
    host.end_request(request);
    result
}

/// The pytest fixture at `pos` (its definition, a place asking for it, or a read of such a
/// parameter in a function body), without searching the project: what Rename renames.
#[command(trust = always)]
pub async fn nav_pytest_fixture_target(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<PytestFixtureTarget>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        let snap = project.documents.snapshot(doc)?;
        if snap.large || snap.language.as_str() != "python" {
            return Ok(None);
        }
        Ok(fixture_target(&project, &syntax, &snap.path, &snap.text, pos))
    })
    .await
}

/// Rename of the pytest fixture at `pos`: its definition, every place that gets it and the
/// reads of those parameters in their functions; or the parameter or fixture the new name
/// would clash with. Cancellable.
#[command(trust = always)]
pub async fn nav_pytest_fixture_rename(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    new_name: String,
    request: RequestId,
) -> IdeResult<PytestFixtureRename> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    let token = host.begin_request(request);
    let result = blocking(move || {
        let snap = project.documents.snapshot(doc)?;
        let mut renamed =
            rename_fixture(&project, &syntax, &snap.path, &snap.text, pos, &new_name, &|| token.is_cancelled())?;
        if token.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        project.documents.prepare_workspace_edit(&mut renamed.edit)?;
        Ok(renamed)
    })
    .await;
    host.end_request(request);
    result
}

ide_command::domain!(
    nav:
    find_dirs,
    find_files,
    find_files_named,
    find_symbols,
    find_symbols_named,
    fs_real_project_path,
    fs_resolve_reference,
    index_file_extensions,
    index_status,
    index_set_paused,
    mark_recent,
    nav_document_file,
    nav_index_definitions,
    nav_inheritance,
    nav_inheritance_of,
    nav_pytest_fixture_rename,
    nav_pytest_fixture_target,
    nav_pytest_fixture_usages,
    nav_pytest_fixtures,
    nav_python_library_imports,
    nav_python_stubs,
    nav_resolve_module,
    path_completions,
    recent_files,
    remove_recent,
    scope_files,
    web_css_variables,
    web_goto,
    web_unresolved_references,
);

#[cfg(all(test, unix))]
mod real_project_path_tests {
    use super::*;

    #[test]
    fn links_through_symlinks_resolve_to_the_file_in_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap().join("repo");
        let core = root.join("packages/core");
        std::fs::create_dir_all(&core).unwrap();
        std::fs::write(core.join("_colors.scss"), "").unwrap();
        std::fs::create_dir_all(root.join("node_modules/@scope")).unwrap();
        std::os::unix::fs::symlink(&core, root.join("node_modules/@scope/core")).unwrap();
        std::os::unix::fs::symlink(root.join("node_modules/@scope/core"), root.join("node_modules/again")).unwrap();
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("a.scss"), "").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("node_modules/ext")).unwrap();

        let real = |p: &Path| real_project_path(p, &root);
        let colors = Some(core.join("_colors.scss"));
        assert_eq!(real(&root.join("node_modules/@scope/core/_colors.scss")), colors);
        assert_eq!(real(&root.join("node_modules/again/_colors.scss")), colors, "nested links");
        assert_eq!(real(&core.join("_colors.scss")), None, "already the file itself");
        assert_eq!(real(&root.join("node_modules/ext/a.scss")), None, "resolves outside the project");
        assert_eq!(real(&root.join("node_modules/@scope/core/missing.scss")), None);
        assert_eq!(real(&outside.join("a.scss")), None, "outside the project");
    }
}
