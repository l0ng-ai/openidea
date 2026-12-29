//! `.py` ↔ `.pyi` pairing for the stub gutter markers and Navigate › Stub / Implementation:
//! which file holds a module's stub (or implementation), and which declarations match.

use ide_core::{DocId, LanguageId, OutlineItem, Range, SymbolKind};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::hash::Hash;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

/// A declaration of the document and its counterpart in the other file.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StubLink {
    /// Qualified name, `Class.method`.
    pub name: String,
    /// The declaration's identifier in the document.
    pub range: Range,
    /// The declaration's whole extent in the document.
    pub extent: Range,
    /// The counterpart's identifier in `PythonStubLinks::counterpart`.
    pub target: Range,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonStubLinks {
    /// The stub of a `.py` document, the implementation of a `.pyi` one.
    pub counterpart: Option<ide_core::IpcPath>,
    pub links: Vec<StubLink>,
    /// Every place the counterpart was looked for: a change to one of them may change the answer.
    pub candidates: Vec<ide_core::IpcPath>,
}

/// Stub folders resolved per project root, reused while the pyright settings are unchanged.
const MAX_CACHED_STUB_PATHS: usize = 64;

/// Modification time and length of `pyrightconfig.json` and `pyproject.toml`, in that order.
type StubStamp = [Option<(std::time::SystemTime, u64)>; 2];

static STUB_PATHS: LazyLock<Mutex<HashMap<PathBuf, (StubStamp, PathBuf)>>> = LazyLock::new(Default::default);

/// Modification time and length of `pyrightconfig.json` and `pyproject.toml`; `None` when a
/// file is missing or unreadable, which is normal.
fn stub_stamp(root: &Path) -> StubStamp {
    ["pyrightconfig.json", "pyproject.toml"].map(|name| {
        let meta = std::fs::metadata(root.join(name)).ok()?;
        Some((meta.modified().ok()?, meta.len()))
    })
}

/// The stub folder basedpyright reads: `stubPath` from `pyrightconfig.json` or the
/// `[tool.basedpyright]` / `[tool.pyright]` table of `pyproject.toml`, else `typings`.
/// The answer is reused while `pyrightconfig.json` and `pyproject.toml` are unchanged
/// (modification time and length); the gutter's per-edit request calls this for every
/// open Python file.
pub(crate) fn stub_path(root: &Path) -> PathBuf {
    let stamp = stub_stamp(root);
    if let Some((cached_stamp, path)) = STUB_PATHS.lock().unwrap_or_else(|e| e.into_inner()).get(root)
        && *cached_stamp == stamp
    {
        return path.clone();
    }
    let json = || {
        let text = std::fs::read_to_string(root.join("pyrightconfig.json")).ok()?;
        serde_json::from_str::<serde_json::Value>(&text).ok()?.get("stubPath")?.as_str().map(str::to_owned)
    };
    let toml = || {
        let text = std::fs::read_to_string(root.join("pyproject.toml")).ok()?;
        let tool = text.parse::<toml::Table>().ok()?.remove("tool")?;
        ["basedpyright", "pyright"].iter().find_map(|t| tool.get(t)?.get("stubPath")?.as_str().map(str::to_owned))
    };
    let path = root.join(json().or_else(toml).unwrap_or_else(|| "typings".to_owned()));
    let mut cache = STUB_PATHS.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= MAX_CACHED_STUB_PATHS && !cache.contains_key(root) {
        cache.clear();
    }
    cache.insert(root.to_path_buf(), (stamp, path.clone()));
    path
}

/// The `site-packages` folders of a virtualenv (`lib/python3.x/site-packages`, `Lib/site-packages`).
pub(crate) fn site_packages(venv: &Path) -> Vec<PathBuf> {
    let mut out = vec![venv.join("Lib").join("site-packages")];
    if let Ok(entries) = std::fs::read_dir(venv.join("lib")) {
        out.extend(entries.flatten().map(|e| e.path().join("site-packages")));
    }
    out.retain(|p| p.is_dir());
    out
}

/// The `site-packages` of the interpreter `python`, found on disk without running it: in the
/// environment holding its `bin` / `Scripts` folder (a virtualenv, a conda environment, an install
/// prefix), else in its own folder (a conda environment on Windows keeps `python.exe` at its root).
pub(crate) fn interpreter_site_packages(python: &Path) -> Vec<PathBuf> {
    let home = python.parent();
    [home.and_then(Path::parent), home]
        .into_iter()
        .flatten()
        .map(site_packages)
        .find(|p| !p.is_empty())
        .unwrap_or_default()
}

/// The dotted module of a Python file, from the innermost `search` folder holding it
/// (`src/a/b.py` → `a.b`, `site-packages/a/__init__.py` → `a`).
pub(crate) fn module_name(path: &Path, search: &[PathBuf]) -> Option<String> {
    let base = search.iter().filter(|b| path.starts_with(b)).max_by_key(|b| b.components().count())?;
    let rel = path.strip_prefix(base).ok()?.with_extension("");
    let rel = if rel.file_name()? == "__init__" { rel.parent()?.to_path_buf() } else { rel };
    let parts: Vec<&str> = rel.iter().map(|c| c.to_str()).collect::<Option<_>>()?;
    let valid = |s: &str| {
        s.chars().next().is_some_and(|c| !c.is_ascii_digit()) && s.chars().all(|c| c == '_' || c.is_alphanumeric())
    };
    (!parts.is_empty() && parts.iter().all(|p| valid(p))).then(|| parts.join("."))
}

/// Where the counterpart of `path` may be, nearest first: beside it, in a PEP 561
/// `<package>-stubs` folder beside its package (or `<module>-stubs/__init__.pyi` for a
/// single module), and in the `stubs` folder, which mirrors module paths (`module` names a
/// `.py` file's module, `search` lists the folders modules are found in).
pub(crate) fn counterpart_candidates(
    path: &Path,
    stubs: &Path,
    module: Option<&str>,
    search: &[PathBuf],
) -> Vec<PathBuf> {
    let stub = match path.extension().and_then(|e| e.to_str()) {
        Some("pyi") => true,
        Some("py") => false,
        _ => return Vec::new(),
    };
    let other = if stub { "py" } else { "pyi" };
    let mut out = vec![path.with_extension(other)];
    // `a/pkg-stubs/m.pyi` ↔ `a/pkg/m.py`.
    for dir in path.ancestors().skip(1) {
        let (Some(parent), Some(name)) = (dir.parent(), dir.file_name().and_then(|n| n.to_str())) else { break };
        let renamed = match (stub, name.strip_suffix("-stubs")) {
            (true, Some(package)) => package.to_owned(),
            (false, None) => format!("{name}-stubs"),
            _ => continue,
        };
        if let Ok(rest) = path.strip_prefix(dir) {
            out.push(parent.join(renamed).join(rest).with_extension(other));
        }
    }
    // `a/six.py` ↔ `a/six-stubs/__init__.pyi`.
    if let (Some(dir), Some(name)) = (path.parent(), path.file_stem().and_then(|n| n.to_str())) {
        if !stub {
            out.push(dir.join(format!("{name}-stubs")).join("__init__.pyi"));
        } else if let (true, Some(package), Some(parent)) = (
            name == "__init__",
            dir.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix("-stubs")),
            dir.parent(),
        ) {
            out.push(parent.join(package).with_extension("py"));
        }
    }
    // `typings/a/b.pyi` ↔ the module `a.b`: `a/b.py` or `a/b/__init__.py` in a search folder.
    let modules = |rel: &Path, base: &Path, ext: &str| {
        [base.join(rel).with_extension(ext), base.join(rel).join("__init__").with_extension(ext)]
    };
    let module = if stub { module_name(path, &[stubs.to_path_buf()]) } else { module.map(str::to_owned) };
    if let Some(module) = module {
        let rel: PathBuf = module.split('.').collect();
        if stub {
            out.extend(search.iter().flat_map(|base| modules(&rel, base, "py")));
        } else {
            out.extend(modules(&rel, stubs, "pyi"));
        }
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|p| p != path && seen.insert(p.clone()));
    out
}

/// Qualified declaration name → the counterpart's first declaration selection range.
pub(crate) type Targets = Arc<HashMap<String, Range>>;

/// The qualified declaration targets of an outline: functions, methods, constructors
/// and classes (recursing into classes), an overloaded name keeping its first declaration.
pub(crate) fn declaration_targets(items: &[OutlineItem]) -> Targets {
    let mut targets: HashMap<String, Range> = HashMap::new();
    walk(items, "", &mut |name, item| {
        targets.entry(name).or_insert(item.selection_range);
    });
    Arc::new(targets)
}

/// The declarations of `doc` whose qualified name is in `targets`.
pub(crate) fn match_targets(doc: &[OutlineItem], targets: &HashMap<String, Range>) -> Vec<StubLink> {
    let mut links = Vec::new();
    walk(doc, "", &mut |name, item| {
        if let Some(target) = targets.get(&name) {
            links.push(StubLink { name, range: item.selection_range, extent: item.range, target: *target });
        }
    });
    links
}

fn walk(items: &[OutlineItem], prefix: &str, f: &mut impl FnMut(String, &OutlineItem)) {
    for item in items {
        let class = item.kind == SymbolKind::Class;
        if !class && !matches!(item.kind, SymbolKind::Function | SymbolKind::Method | SymbolKind::Constructor) {
            continue;
        }
        let name = if prefix.is_empty() { item.name.clone() } else { format!("{prefix}.{}", item.name) };
        f(name.clone(), item);
        if class {
            walk(&item.children, &name, f);
        }
    }
}

/// Counterpart declaration targets kept for the stub gutter: closed files by path and
/// file stamp, open documents by id and version.
const MAX_CACHED_TARGETS: usize = 32;

type FileKey = (LanguageId, PathBuf, SystemTime, u64);
type OpenKey = (LanguageId, DocId, u32);

static FILE_TARGETS: LazyLock<Mutex<HashMap<FileKey, Targets>>> = LazyLock::new(Default::default);
static OPEN_TARGETS: LazyLock<Mutex<HashMap<OpenKey, Targets>>> = LazyLock::new(Default::default);

/// Length and modification time of a closed counterpart file (`None` when the filesystem
/// cannot report the modification time reliably).
pub(crate) struct FileMeta {
    pub(crate) len: u64,
    pub(crate) modified: Option<SystemTime>,
}

fn lookup_target<K: Eq + Hash>(cache: &Mutex<HashMap<K, Targets>>, key: &K) -> Option<Targets> {
    cache.lock().unwrap_or_else(|e| e.into_inner()).get(key).map(Arc::clone)
}

/// `build` once per key; the targets are reused while the key is in the cache. The cache
/// is bounded: past the limit it is cleared rather than grown.
fn cached_target<K: Eq + Hash>(cache: &Mutex<HashMap<K, Targets>>, key: K, build: impl FnOnce() -> Targets) -> Targets {
    if let Some(targets) = lookup_target(cache, &key) {
        return targets;
    }
    let targets = build();
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= MAX_CACHED_TARGETS && !cache.contains_key(&key) {
        cache.clear();
    }
    cache.insert(key, Arc::clone(&targets));
    targets
}

/// Targets of a closed counterpart file, cached by language, path, modification time and
/// length. `meta` returns the file's length and modification time; `read` returns its text;
/// `parse` returns its outline. A missing or unreadable file, or one over `limit`, yields
/// no targets and is not cached; without a reliable modification time the file is parsed
/// without caching.
pub(crate) fn file_targets_cached(
    language: &LanguageId,
    path: &Path,
    limit: u64,
    meta: impl FnOnce() -> Option<FileMeta>,
    read: impl FnOnce() -> Option<String>,
    parse: impl FnOnce(&str) -> Vec<OutlineItem>,
) -> Option<Targets> {
    let meta = meta()?;
    if meta.len > limit {
        return None;
    }
    let key = meta.modified.map(|modified| (language.clone(), path.to_path_buf(), modified, meta.len));
    if let Some(key) = &key
        && let Some(targets) = lookup_target(&FILE_TARGETS, key)
    {
        return Some(targets);
    }
    let text = read()?;
    Some(match key {
        Some(key) => cached_target(&FILE_TARGETS, key, || declaration_targets(&parse(&text))),
        None => declaration_targets(&parse(&text)),
    })
}

/// Targets of a counterpart open in the backend documents, cached by language, document
/// id and version. `version` returns the document's current version without copying its
/// text; `snapshot` returns its `(version, text)` and is only called on a miss; `parse`
/// returns the outline of the snapshot text. Texts over `limit` yield no targets and are
/// not cached.
pub(crate) fn open_targets_cached(
    language: &LanguageId,
    id: DocId,
    limit: u64,
    version: impl FnOnce() -> Option<u32>,
    snapshot: impl FnOnce() -> Option<(u32, String)>,
    parse: impl FnOnce(&str) -> Vec<OutlineItem>,
) -> Option<Targets> {
    let current = version();
    if let Some(version) = current
        && let Some(targets) = lookup_target(&OPEN_TARGETS, &(language.clone(), id, version))
    {
        return Some(targets);
    }
    let (version, text) = snapshot()?;
    if text.len() as u64 > limit {
        return None;
    }
    Some(cached_target(&OPEN_TARGETS, (language.clone(), id, version), || declaration_targets(&parse(&text))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::LanguageId;
    use ide_language::Syntax;

    fn outline(text: &str) -> Vec<OutlineItem> {
        Syntax::new().outline(&LanguageId::new("python"), text)
    }

    /// Cache tests share the process-wide target caches; run them one at a time.
    static CACHE_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn candidates_cover_siblings_stub_packages_and_typings() {
        let typings = Path::new("/p/typings");
        let site = PathBuf::from("/p/.venv/lib/python3.12/site-packages");
        let search = [PathBuf::from("/p"), PathBuf::from("/p/src"), site.clone()];
        let module = |p: &str| module_name(Path::new(p), &search);
        assert_eq!(module("/p/src/pkg/m.py").as_deref(), Some("pkg.m"));
        assert_eq!(module("/p/.venv/lib/python3.12/site-packages/requests/__init__.py").as_deref(), Some("requests"));
        assert_eq!(module("/elsewhere/x.py"), None);

        let py = counterpart_candidates(Path::new("/p/src/pkg/m.py"), typings, Some("pkg.m"), &search);
        assert_eq!(py[0], Path::new("/p/src/pkg/m.pyi"));
        assert!(py.contains(&PathBuf::from("/p/src/pkg-stubs/m.pyi")));
        assert!(py.contains(&PathBuf::from("/p/src/pkg/m-stubs/__init__.pyi")));
        assert!(py.contains(&PathBuf::from("/p/typings/pkg/m.pyi")));
        assert!(py.contains(&PathBuf::from("/p/typings/pkg/m/__init__.pyi")));

        let stub = counterpart_candidates(Path::new("/lib/pkg-stubs/sub/m.pyi"), typings, None, &search);
        assert_eq!(stub[0], Path::new("/lib/pkg-stubs/sub/m.py"));
        assert!(stub.contains(&PathBuf::from("/lib/pkg/sub/m.py")));
        assert!(!stub.iter().any(|p| p.to_string_lossy().contains("-stubs-stubs")));

        // PEP 561 stubs of a single module: `six-stubs/__init__.pyi` ↔ `six.py`.
        let six = counterpart_candidates(&site.join("six-stubs/__init__.pyi"), typings, None, &search);
        assert!(six.contains(&site.join("six.py")));

        // `typings/` stubs of an installed package resolve into site-packages.
        let typed = counterpart_candidates(Path::new("/p/typings/requests/api.pyi"), typings, None, &search);
        assert!(typed.contains(&site.join("requests/api.py")));
        let installed = site.join("requests/api.py");
        let back = counterpart_candidates(&installed, typings, module_name(&installed, &search).as_deref(), &search);
        assert!(back.contains(&PathBuf::from("/p/typings/requests/api.pyi")));

        let package = counterpart_candidates(Path::new("/p/typings/pkg/__init__.pyi"), typings, None, &search);
        assert!(package.contains(&PathBuf::from("/p/src/pkg.py")));
        assert!(package.contains(&PathBuf::from("/p/src/pkg/__init__.py")));

        assert!(counterpart_candidates(Path::new("/p/a.txt"), typings, None, &search).is_empty());
    }

    #[test]
    fn stub_path_follows_the_pyright_settings() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(stub_path(dir.path()), dir.path().join("typings"));
        std::fs::write(dir.path().join("pyproject.toml"), "[tool.basedpyright]\nstubPath = \"stubs\"\n").unwrap();
        assert_eq!(stub_path(dir.path()), dir.path().join("stubs"));
        std::fs::write(dir.path().join("pyrightconfig.json"), r#"{"stubPath": "types"}"#).unwrap();
        assert_eq!(stub_path(dir.path()), dir.path().join("types"));
    }

    #[test]
    fn stub_path_is_reused_until_the_pyright_settings_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let pyproject = root.join("pyproject.toml");
        let pyright = root.join("pyrightconfig.json");
        std::fs::write(&pyproject, "[tool.basedpyright]\nstubPath = \"stubs\"\n").unwrap();
        assert_eq!(stub_path(root), root.join("stubs"));
        assert_eq!(stub_path(root), root.join("stubs"), "unchanged files reuse the cached path");
        // Different lengths change the stamp even when the timestamp is too coarse to notice.
        std::fs::write(&pyproject, "[tool.basedpyright]\nstubPath = \"stubs-v2\"\n").unwrap();
        assert_eq!(stub_path(root), root.join("stubs-v2"));
        std::fs::write(&pyright, r#"{"stubPath": "types"}"#).unwrap();
        assert_eq!(stub_path(root), root.join("types"));
        std::fs::write(&pyright, r#"{"stubPath": "types-v2"}"#).unwrap();
        assert_eq!(stub_path(root), root.join("types-v2"));
        std::fs::remove_file(&pyright).unwrap();
        assert_eq!(stub_path(root), root.join("stubs-v2"));
    }

    #[test]
    fn declarations_match_by_qualified_name() {
        let py = "def f(a):\n    def inner(): pass\n    return a\n\nclass C:\n    def __init__(self): pass\n    def m(self): pass\n    def extra(self): pass\n\ndef g(): pass\nX = 1\n";
        let pyi = "from typing import overload\n@overload\ndef f(a: int) -> int: ...\n@overload\ndef f(a: str) -> str: ...\nclass C:\n    def __init__(self) -> None: ...\n    def m(self) -> None: ...\ndef inner() -> None: ...\nX: int\n";
        let links = match_targets(&outline(py), &declaration_targets(&outline(pyi)));
        let names: Vec<(&str, u32, u32)> =
            links.iter().map(|l| (l.name.as_str(), l.range.start.line, l.target.start.line)).collect();
        assert_eq!(names, [("f", 0, 2), ("C", 4, 5), ("C.__init__", 5, 6), ("C.m", 6, 7)]);
    }

    #[test]
    fn closed_file_targets_are_cached_by_stamp() {
        let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let lang = LanguageId::new("python");
        let syntax = Syntax::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.pyi");
        let pyi = "def f(a: int) -> int: ...\n";
        std::fs::write(&path, pyi).unwrap();
        let reads = std::cell::Cell::new(0);
        let parses = std::cell::Cell::new(0);
        let load = |limit: u64| {
            file_targets_cached(
                &lang,
                &path,
                limit,
                || std::fs::metadata(&path).ok().map(|m| FileMeta { len: m.len(), modified: m.modified().ok() }),
                || {
                    reads.set(reads.get() + 1);
                    std::fs::read_to_string(&path).ok()
                },
                |text| {
                    parses.set(parses.get() + 1);
                    syntax.outline(&lang, text)
                },
            )
        };
        let first = load(1024).unwrap();
        assert_eq!(*first, *declaration_targets(&outline(pyi)));
        assert_eq!((reads.get(), parses.get()), (1, 1), "the first call reads and parses");
        let second = load(1024).unwrap();
        assert!(Arc::ptr_eq(&first, &second), "the unchanged file reuses the cached targets");
        assert_eq!((reads.get(), parses.get()), (1, 1), "a stamp hit does not read or parse");

        let changed = "def g(a: str) -> str: ...\ndef h() -> None: ...\n";
        std::fs::write(&path, changed).unwrap();
        let third = load(1024).unwrap();
        assert_eq!(*third, *declaration_targets(&outline(changed)));
        assert_eq!((reads.get(), parses.get()), (2, 2), "a changed stamp reads and parses again");

        std::fs::remove_file(&path).unwrap();
        assert!(load(1024).is_none(), "a removed file has no targets");
        assert_eq!((reads.get(), parses.get()), (2, 2), "a missing file is not read");
    }

    #[test]
    fn closed_file_over_limit_has_no_targets_and_is_not_cached() {
        let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let lang = LanguageId::new("python");
        let syntax = Syntax::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.pyi");
        let pyi = "def f(a: int) -> int: ...\n";
        std::fs::write(&path, pyi).unwrap();
        let reads = std::cell::Cell::new(0);
        let parses = std::cell::Cell::new(0);
        let load = |limit: u64| {
            file_targets_cached(
                &lang,
                &path,
                limit,
                || std::fs::metadata(&path).ok().map(|m| FileMeta { len: m.len(), modified: m.modified().ok() }),
                || {
                    reads.set(reads.get() + 1);
                    std::fs::read_to_string(&path).ok()
                },
                |text| {
                    parses.set(parses.get() + 1);
                    syntax.outline(&lang, text)
                },
            )
        };
        assert!(load(10).is_none(), "a file over the limit has no targets");
        assert_eq!((reads.get(), parses.get()), (0, 0), "an oversized file is not read or parsed");
        assert!(load(1024).is_some(), "a later call under the limit reads the file");
        assert_eq!((reads.get(), parses.get()), (1, 1), "the oversized file was not cached");
    }

    #[test]
    fn closed_file_without_a_reliable_stamp_parses_without_caching() {
        let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let lang = LanguageId::new("python");
        let syntax = Syntax::new();
        let path = Path::new("unstamped.pyi");
        let pyi = "def f() -> None: ...\n";
        let reads = std::cell::Cell::new(0);
        let parses = std::cell::Cell::new(0);
        let load = || {
            file_targets_cached(
                &lang,
                path,
                1024,
                || Some(FileMeta { len: pyi.len() as u64, modified: None }),
                || {
                    reads.set(reads.get() + 1);
                    Some(pyi.to_owned())
                },
                |text| {
                    parses.set(parses.get() + 1);
                    syntax.outline(&lang, text)
                },
            )
        };
        let first = load().unwrap();
        let second = load().unwrap();
        assert_eq!(*first, *second);
        assert_eq!((reads.get(), parses.get()), (2, 2), "without a stamp every call reads and parses");
    }

    #[test]
    fn open_document_targets_are_cached_by_version() {
        let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let lang = LanguageId::new("python");
        let syntax = Syntax::new();
        let id = DocId::next();
        let pyi = "def f(a: int) -> int: ...\n";
        let reads = std::cell::Cell::new(0);
        let parses = std::cell::Cell::new(0);
        let load = |version: u32, text: &str| {
            open_targets_cached(
                &lang,
                id,
                1024,
                || Some(version),
                || {
                    reads.set(reads.get() + 1);
                    Some((version, text.to_owned()))
                },
                |text| {
                    parses.set(parses.get() + 1);
                    syntax.outline(&lang, text)
                },
            )
        };
        let first = load(1, pyi).unwrap();
        assert_eq!(*first, *declaration_targets(&outline(pyi)));
        assert_eq!((reads.get(), parses.get()), (1, 1), "the first call reads and parses");
        let second = load(1, pyi).unwrap();
        assert!(Arc::ptr_eq(&first, &second), "the same version reuses the cached targets");
        assert_eq!((reads.get(), parses.get()), (1, 1), "a version hit does not copy the snapshot text");

        let changed = "def g() -> None: ...\n";
        let third = load(2, changed).unwrap();
        assert_eq!(*third, *declaration_targets(&outline(changed)));
        assert_eq!((reads.get(), parses.get()), (2, 2), "a new version parses again");

        // A snapshot whose version advanced since the version check is stored under its own version.
        let raced_id = DocId::next();
        let raced = open_targets_cached(
            &lang,
            raced_id,
            1024,
            || Some(5),
            || {
                reads.set(reads.get() + 1);
                Some((6, "def h() -> None: ...\n".to_owned()))
            },
            |text| {
                parses.set(parses.get() + 1);
                syntax.outline(&lang, text)
            },
        )
        .unwrap();
        let hit = open_targets_cached(
            &lang,
            raced_id,
            1024,
            || Some(6),
            || -> Option<(u32, String)> { panic!("the snapshot is not read on a hit") },
            |_: &str| -> Vec<OutlineItem> { panic!("the outline is not parsed on a hit") },
        )
        .unwrap();
        assert!(Arc::ptr_eq(&raced, &hit), "the entry is stored under the snapshot's version");
    }

    #[test]
    fn open_document_over_limit_has_no_targets_and_is_not_cached() {
        let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let lang = LanguageId::new("python");
        let syntax = Syntax::new();
        let id = DocId::next();
        let pyi = "def f(a: int) -> int: ...\n";
        let reads = std::cell::Cell::new(0);
        let parses = std::cell::Cell::new(0);
        let load = |limit: u64| {
            open_targets_cached(
                &lang,
                id,
                limit,
                || Some(1),
                || {
                    reads.set(reads.get() + 1);
                    Some((1, pyi.to_owned()))
                },
                |text| {
                    parses.set(parses.get() + 1);
                    syntax.outline(&lang, text)
                },
            )
        };
        assert!(load(10).is_none(), "an open document over the limit has no targets");
        assert_eq!((reads.get(), parses.get()), (1, 0), "the snapshot is checked but not parsed");
        assert!(load(1024).is_some(), "the same version under the limit parses");
        assert_eq!((reads.get(), parses.get()), (2, 1), "the oversized snapshot was not cached");
    }

    #[test]
    fn target_caches_are_bounded() {
        let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let lang = LanguageId::new("python");
        let syntax = Syntax::new();
        let text = "def g() -> None: ...\n";
        let dir = tempfile::tempdir().unwrap();
        for i in 0..=MAX_CACHED_TARGETS {
            let path = dir.path().join(format!("{i}.pyi"));
            let modified = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(i as u64);
            file_targets_cached(
                &lang,
                &path,
                1024,
                || Some(FileMeta { len: text.len() as u64, modified: Some(modified) }),
                || Some(text.to_owned()),
                |text| syntax.outline(&lang, text),
            )
            .unwrap();
        }
        assert!(FILE_TARGETS.lock().unwrap_or_else(|e| e.into_inner()).len() <= MAX_CACHED_TARGETS);
        for _ in 0..=MAX_CACHED_TARGETS {
            let id = DocId::next();
            open_targets_cached(
                &lang,
                id,
                1024,
                || Some(1),
                || Some((1, text.to_owned())),
                |text| syntax.outline(&lang, text),
            )
            .unwrap();
        }
        assert!(OPEN_TARGETS.lock().unwrap_or_else(|e| e.into_inner()).len() <= MAX_CACHED_TARGETS);
    }

    #[test]
    fn interpreter_site_packages_of_venvs_and_conda_environments() {
        let dir = tempfile::tempdir().unwrap();
        let unix = dir.path().join("envs/langchain");
        std::fs::create_dir_all(unix.join("lib/python3.13/site-packages")).unwrap();
        assert_eq!(interpreter_site_packages(&unix.join("bin/python")), [unix.join("lib/python3.13/site-packages")]);
        // Windows: `.venv\Scripts\python.exe`, and conda's `<env>\python.exe`.
        let venv = dir.path().join(".venv");
        std::fs::create_dir_all(venv.join("Lib/site-packages")).unwrap();
        assert_eq!(interpreter_site_packages(&venv.join("Scripts/python.exe")), [venv.join("Lib/site-packages")]);
        let conda = dir.path().join("miniconda/envs/data");
        std::fs::create_dir_all(conda.join("Lib/site-packages")).unwrap();
        assert_eq!(interpreter_site_packages(&conda.join("python.exe")), [conda.join("Lib/site-packages")]);
        assert!(interpreter_site_packages(&dir.path().join("nowhere/bin/python")).is_empty());
    }
}
