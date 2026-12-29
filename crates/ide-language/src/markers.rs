//! Root markers: files whose presence in a directory marks a tool's or a
//! framework's project there (`Cargo.toml`, `angular.json`). Language server
//! roots (`root-markers`) and framework modes (`framework-ui-modes`) share them.

use parking_lot::Mutex;
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::SystemTime;

/// `path` as the project's roots spell it, `inside` telling whether a path is
/// under one. Roots are canonical, while a file can arrive under another
/// spelling (other letter case on macOS, a symlinked folder) and would look
/// outside the project, missing its frameworks' markers.
pub fn project_spelling<'a>(path: &'a Path, inside: impl Fn(&Path) -> bool) -> Cow<'a, Path> {
    if inside(path) {
        return path.into();
    }
    match ide_core::canonicalize(path) {
        Ok(canonical) if inside(&canonical) => canonical.into(),
        _ => path.into(),
    }
}

/// The outermost ancestor of `file` containing a root marker, within
/// `project_root` (any ancestor without one: loose files). A directory counts
/// as its own ancestor: a module folder is served like the files in it.
pub fn marked_root(project_root: Option<&Path>, file: &Path, markers: &[String]) -> Option<PathBuf> {
    let mut best = None;
    for dir in file.ancestors().skip(usize::from(!file.is_dir())) {
        if project_root.is_some_and(|root| !dir.starts_with(root)) {
            break;
        }
        if markers.iter().any(|m| has_marker(dir, m)) {
            best = Some(dir.to_path_buf());
        }
    }
    best
}

/// `dir` contains at least one `.ino` regular file.
pub fn is_arduino_sketch_dir(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|entries| {
        entries.flatten().any(|entry| {
            entry.path().extension().is_some_and(|ext| ext.eq_ignore_ascii_case("ino"))
                && entry.file_type().is_ok_and(|kind| kind.is_file())
        })
    })
}

/// Nearest enclosing directory of `path` (including `path` when it is already a
/// directory) within `project` that contains a `.ino` file.
pub fn arduino_sketch_root(project: &Path, path: &Path) -> Option<PathBuf> {
    let start = usize::from(!path.is_dir());
    path.ancestors()
        .skip(start)
        .take_while(|dir| dir.starts_with(project))
        .find(|dir| is_arduino_sketch_dir(dir))
        .map(Path::to_path_buf)
}

/// At most this many marker file probes (parsed TOML / JSON, decoded dependency text) are kept;
/// the cache is cleared when it fills.
const MAX_CACHED_MARKER_FILES: usize = 256;

/// Modification time and length of a marker file.
type FileStamp = (SystemTime, u64);

type TomlCache = Mutex<HashMap<PathBuf, (FileStamp, Option<Arc<toml::Value>>)>>;
type JsonCache = Mutex<HashMap<PathBuf, (FileStamp, Option<Arc<serde_json::Value>>)>>;
type TextCache = Mutex<HashMap<PathBuf, (FileStamp, Arc<str>)>>;

/// `pyproject.toml` / `Pipfile` parsed as TOML (`#table` and `::package` markers).
static MARKER_TOML: LazyLock<TomlCache> = LazyLock::new(Default::default);
/// `package.json` / `tsconfig.json` parsed as JSON with comments (`#key` markers).
static MARKER_JSON: LazyLock<JsonCache> = LazyLock::new(Default::default);
/// `requirements*.txt` / `setup.cfg` / `setup.py` decoded (`::package` markers).
static MARKER_TEXT: LazyLock<TextCache> = LazyLock::new(Default::default);

/// Modification time and length of `path`; `None` when it is missing or unreadable,
/// in which case the file is not cached.
fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// `path`'s cached value in `cache`, loaded by `load` when absent or when the file's stamp
/// changed. The lock is not held while loading.
fn cached<T: Clone>(
    cache: &Mutex<HashMap<PathBuf, (FileStamp, T)>>,
    path: &Path,
    load: impl FnOnce(&Path) -> T,
) -> Option<T> {
    let stamp = file_stamp(path)?;
    {
        let cache = cache.lock();
        if let Some((cached_stamp, value)) = cache.get(path)
            && *cached_stamp == stamp
        {
            return Some(value.clone());
        }
    }
    let value = load(path);
    let mut cache = cache.lock();
    if cache.len() >= MAX_CACHED_MARKER_FILES && !cache.contains_key(path) {
        cache.clear();
    }
    cache.insert(path.to_path_buf(), (stamp, value.clone()));
    Some(value)
}

/// `path` parsed as TOML; `None` when unreadable or invalid.
fn cached_toml(path: &Path) -> Option<Arc<toml::Value>> {
    cached(&MARKER_TOML, path, |path| {
        // `decode` strips a BOM and reads UTF-16, as the `::package` markers always did.
        let text = decode(&std::fs::read(path).ok()?);
        match toml::from_str::<toml::Value>(&text) {
            Ok(value) => Some(Arc::new(value)),
            Err(e) => {
                tracing::debug!("root marker {}: {e}", path.display());
                None
            }
        }
    })
    .flatten()
}

/// `path` parsed as JSON with comments; `None` when unreadable or invalid.
fn cached_json(path: &Path) -> Option<Arc<serde_json::Value>> {
    cached(&MARKER_JSON, path, |path| {
        let text = std::fs::read_to_string(path).ok()?;
        serde_json::from_str::<serde_json::Value>(&ide_core::jsonc::strip(&text)).ok().map(Arc::new)
    })
    .flatten()
}

/// `path`'s decoded dependency text; empty when unreadable.
fn cached_text(path: &Path) -> Option<Arc<str>> {
    cached(&MARKER_TEXT, path, |path| {
        let text = std::fs::read(path).map(|bytes| decode(&bytes)).unwrap_or_default();
        Arc::<str>::from(text)
    })
}

/// `dir` contains `marker`: a relative path, a file name pattern with one
/// `*` (`*.csproj`), or a TOML or JSON file name (no pattern) and a dotted table
/// or JSON key it must contain (`pyproject.toml#tool.ruff`, `package.json#eslintConfig`,
/// `package.json#devDependencies.tailwindcss`), or a Python dependency file (a name or
/// pattern) and the packages of which it must declare one (`requirements*.txt::flask,jinja2`).
pub(crate) fn has_marker(dir: &Path, marker: &str) -> bool {
    if let Some((file, packages)) = marker.split_once("::") {
        return marker_files(dir, file).any(|file| {
            let name = file.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            if matches!(name, "pyproject.toml" | "Pipfile") {
                let Some(value) = cached_toml(&file) else { return false };
                packages.split(',').any(|p| toml_declares(&value, p))
            } else {
                let Some(text) = cached_text(&file) else { return false };
                packages.split(',').any(|p| declares(name, &text, p))
            }
        });
    }
    if let Some((file, table)) = marker.split_once('#') {
        return if file.ends_with(".json") {
            has_json_key(&dir.join(file), table)
        } else {
            has_toml_table(&dir.join(file), table)
        };
    }
    marker_files(dir, marker).next().is_some()
}

/// The paths in `dir` that `marker` (a relative path or a pattern with one `*`) names.
fn marker_files<'a>(dir: &Path, marker: &'a str) -> Box<dyn Iterator<Item = PathBuf> + 'a> {
    let Some((prefix, suffix)) = marker.split_once('*') else {
        return Box::new(Some(dir.join(marker)).filter(|p| p.exists()).into_iter());
    };
    let entries = std::fs::read_dir(dir).into_iter().flatten().flatten();
    Box::new(
        entries.filter(move |e| matches_pattern(&e.file_name().to_string_lossy(), prefix, suffix)).map(|e| e.path()),
    )
}

/// A dependency file's text: UTF-16 by its byte order mark (PowerShell's `pip freeze >`),
/// otherwise UTF-8, where bytes of another encoding (a comment in one) only spoil themselves.
fn decode(bytes: &[u8]) -> String {
    let utf16 = |rest: &[u8], unit: fn([u8; 2]) -> u16| {
        String::from_utf16_lossy(&rest.as_chunks::<2>().0.iter().map(|c| unit(*c)).collect::<Vec<_>>())
    };
    match bytes {
        [0xFF, 0xFE, rest @ ..] => utf16(rest, u16::from_le_bytes),
        [0xFE, 0xFF, rest @ ..] => utf16(rest, u16::from_be_bytes),
        [0xEF, 0xBB, 0xBF, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        _ => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// The dependency file `name` declares `package` (lower case, no separators).
/// `pyproject.toml` and `Pipfile` are read as TOML, from their dependency tables only;
/// `requirements*.txt`, `setup.cfg` and `setup.py` line by line.
fn declares(name: &str, text: &str, package: &str) -> bool {
    match name {
        "pyproject.toml" | "Pipfile" => toml::from_str::<toml::Value>(text).is_ok_and(|v| toml_declares(&v, package)),
        _ => text.lines().any(|line| line_declares(line, package)),
    }
}

/// `requirement` (`Flask[async]>=3`) is for `package`, not for `flask-cors`.
fn is_requirement(requirement: &str, package: &str) -> bool {
    let requirement = requirement.trim().to_ascii_lowercase();
    requirement.strip_prefix(package).is_some_and(|rest| {
        let spaced = rest.starts_with(char::is_whitespace);
        let rest = rest.trim_start();
        rest.is_empty()
            || rest.starts_with(['[', '<', '>', '=', '!', '~', ';', '@', '(', ',', '\\'])
            || (spaced && rest.starts_with("--"))
    })
}

fn toml_declares(value: &toml::Value, package: &str) -> bool {
    let get = |path: &str| path.split('.').try_fold(value, |v, key| v.get(key));
    // PEP 621 / 735 arrays of requirements, alone or grouped.
    let listed = |v: Option<&toml::Value>| {
        v.and_then(toml::Value::as_array)
            .is_some_and(|a| a.iter().any(|r| r.as_str().is_some_and(|r| is_requirement(r, package))))
    };
    let grouped =
        |path: &str| get(path).and_then(toml::Value::as_table).is_some_and(|t| t.values().any(|v| listed(Some(v))));
    // Poetry's and Pipenv's tables keyed by package name.
    let keyed = |v: Option<&toml::Value>| {
        v.and_then(toml::Value::as_table).is_some_and(|t| t.keys().any(|k| k.eq_ignore_ascii_case(package)))
    };
    listed(get("project.dependencies"))
        || listed(get("tool.uv.dev-dependencies"))
        || ["project.optional-dependencies", "dependency-groups", "tool.pdm.dev-dependencies"].into_iter().any(grouped)
        || ["tool.poetry.dependencies", "tool.poetry.dev-dependencies", "packages", "dev-packages"]
            .into_iter()
            .any(|path| keyed(get(path)))
        || get("tool.poetry.group")
            .and_then(toml::Value::as_table)
            .is_some_and(|groups| groups.values().any(|g| keyed(g.get("dependencies"))))
}

/// A line of a requirements file or `setup.cfg`, or a quoted requirement in `setup.py`.
// ponytail: no parser for setup.py / setup.cfg; a quoted bare name anywhere but `name` / `keywords` counts.
fn line_declares(line: &str, package: &str) -> bool {
    let line = line.trim();
    if line.starts_with('#') || line.starts_with("name") || line.starts_with("keywords") {
        return false;
    }
    let line = line.split(" #").next().unwrap_or_default().split("\t#").next().unwrap_or_default();
    let line = line.strip_prefix("install_requires").and_then(|l| l.trim_start().strip_prefix('=')).unwrap_or(line);
    is_requirement(line, package) || line.split(['"', '\'']).skip(1).step_by(2).any(|q| is_requirement(q, package))
}

/// `file` parses as TOML and has the dotted `table` (`tool.ruff`).
fn has_toml_table(file: &Path, table: &str) -> bool {
    let Some(value) = cached_toml(file) else { return false };
    table.split('.').try_fold(&*value, |v, key| v.get(key)).is_some_and(toml::Value::is_table)
}

/// `file` parses as JSON (with comments: `tsconfig.json`) and has the dotted `key` with a value
/// other than `null` or `false`: an object (`eslintConfig`), a dependency's version
/// (`dependencies.tailwindcss`) or a switch that is on (`cmkOptions.enabled`).
fn has_json_key(file: &Path, key: &str) -> bool {
    json_key(file, key, 0).is_some_and(|v| !v.is_null() && v != serde_json::Value::Bool(false))
}

/// The dotted `key` of the JSON `file`. A tsconfig.json / jsconfig.json without it inherits it
/// through `extends` from a local file (`./base`, `../tsconfig.base.json`), the first one defining
/// it winning, as CSS Modules Kit reads `cmkOptions`.
fn json_key(file: &Path, key: &str, depth: usize) -> Option<serde_json::Value> {
    // ponytail: package `extends` (`@tsconfig/node20`) are not resolved; only local files.
    const MAX_DEPTH: usize = 8;
    let value = cached_json(file)?;
    if let Some(v) = key.split('.').try_fold(&*value, |v, key| v.get(key)) {
        return Some(v.clone());
    }
    let name = file.file_name()?.to_string_lossy();
    if depth >= MAX_DEPTH || !(name.starts_with("tsconfig") || name.starts_with("jsconfig")) {
        return None;
    }
    let extends = match value.get("extends")? {
        serde_json::Value::String(s) => vec![s.as_str()],
        serde_json::Value::Array(a) => a.iter().filter_map(serde_json::Value::as_str).collect(),
        _ => return None,
    };
    extends.into_iter().filter(|e| e.starts_with("./") || e.starts_with("../")).find_map(|e| {
        let base = file.parent()?.join(e);
        let base = if base.is_file() {
            base
        } else {
            base.with_file_name(format!("{}.json", base.file_name()?.to_string_lossy()))
        };
        json_key(&base, key, depth + 1)
    })
}

/// `path` is (or, after its creation or removal, was) a root marker of the
/// directory above it.
pub(crate) fn is_marker_path(path: &Path, marker: &str) -> bool {
    let marker = marker.split_once("::").or_else(|| marker.split_once('#')).map_or(marker, |(file, _)| file);
    match marker.split_once('*') {
        None => path.ends_with(marker),
        Some((prefix, suffix)) => {
            path.file_name().is_some_and(|name| matches_pattern(&name.to_string_lossy(), prefix, suffix))
        }
    }
}

fn matches_pattern(name: &str, prefix: &str, suffix: &str) -> bool {
    name.len() >= prefix.len() + suffix.len() && name.starts_with(prefix) && name.ends_with(suffix)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marked_root_needs_a_marker() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let file = root.join("apps/web/src/app.ts");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let markers = vec!["angular.json".to_string(), "node_modules/@angular/core".to_string()];
        assert_eq!(marked_root(Some(root), &file, &markers), None);
        std::fs::create_dir_all(root.join("apps/web/node_modules/@angular/core")).unwrap();
        assert_eq!(marked_root(Some(root), &file, &markers), Some(root.join("apps/web")));
        assert_eq!(marked_root(Some(root), &root.join("apps/api/main.ts"), &markers), None);
    }

    #[test]
    fn a_marked_directory_is_its_own_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("first");
        std::fs::create_dir_all(module.join("src")).unwrap();
        std::fs::write(module.join("pom.xml"), "").unwrap();
        let markers = vec!["pom.xml".to_string()];
        assert_eq!(marked_root(Some(root), &module.join("src/Main.java"), &markers), Some(module.clone()));
        assert_eq!(marked_root(Some(root), &module, &markers), Some(module.clone()));
        assert_eq!(marked_root(Some(root), &module.join("src"), &markers), Some(module));
        assert_eq!(marked_root(Some(root), &root.join("second"), &markers), None);
    }

    #[test]
    fn markers_above_the_project_root_only_count_without_one() {
        let tmp = tempfile::tempdir().unwrap();
        let (home, project) = (tmp.path(), tmp.path().join("work/site"));
        let file = project.join("src/index.html");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::create_dir_all(home.join("node_modules/@angular/core")).unwrap();
        let markers = vec!["node_modules/@angular/core".to_string()];
        assert_eq!(marked_root(Some(&project), &file, &markers), None);
        assert_eq!(marked_root(None, &file, &markers), Some(home.to_path_buf()));
    }

    #[test]
    fn toml_markers_need_their_table() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let file = root.join("svc/app/main.py");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let markers = vec!["ruff.toml".to_string(), "pyproject.toml#tool.ruff".to_string()];
        std::fs::write(root.join("pyproject.toml"), "[project]\nname = \"x\"\n[tool.black]\n").unwrap();
        assert_eq!(marked_root(Some(root), &file, &markers), None);
        std::fs::write(root.join("svc/pyproject.toml"), "[tool.ruff.lint]\nselect = [\"E\"]\n").unwrap();
        assert_eq!(marked_root(Some(root), &file, &markers), Some(root.join("svc")));
        // Outermost wins: an inline table counts; a value that is no table, or a
        // file that does not parse, does not.
        std::fs::write(root.join("pyproject.toml"), "tool = { ruff = { line-length = 100 } }\n").unwrap();
        assert_eq!(marked_root(Some(root), &file, &markers), Some(root.to_path_buf()));
        std::fs::write(root.join("pyproject.toml"), "tool = { ruff = 1 }\n").unwrap();
        assert_eq!(marked_root(Some(root), &file, &markers), Some(root.join("svc")));
        std::fs::write(root.join("pyproject.toml"), "[tool.ruff]\n[broken").unwrap();
        assert_eq!(marked_root(Some(root), &file, &markers), Some(root.join("svc")));
        assert!(is_marker_path(&root.join("svc/pyproject.toml"), "pyproject.toml#tool.ruff"));
        assert!(!is_marker_path(&root.join("svc/setup.cfg"), "pyproject.toml#tool.ruff"));
    }

    #[test]
    fn json_markers_need_their_key() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let marker = "package.json#devDependencies.tailwindcss";
        std::fs::write(dir.join("package.json"), r#"{"devDependencies": {"vite": "^7.0.0"}}"#).unwrap();
        assert!(!has_marker(dir, marker));
        std::fs::write(dir.join("package.json"), r#"{"devDependencies": {"tailwindcss": "^4.1.0"}}"#).unwrap();
        assert!(has_marker(dir, marker) && !has_marker(dir, "package.json#dependencies.tailwindcss"));
        std::fs::write(dir.join("package.json"), r#"{"eslintConfig": null}"#).unwrap();
        assert!(!has_marker(dir, "package.json#eslintConfig"));
        assert!(is_marker_path(&dir.join("package.json"), marker));
        // tsconfig.json is JSON with comments; a switch that is off is no marker.
        let cmk = "tsconfig.json#cmkOptions.enabled";
        let tsconfig =
            |enabled: &str| format!("{{\n  // CSS Modules Kit\n  \"cmkOptions\": {{ \"enabled\": {enabled} }},\n}}");
        std::fs::write(dir.join("tsconfig.json"), tsconfig("true")).unwrap();
        assert!(has_marker(dir, cmk));
        std::fs::write(dir.join("tsconfig.json"), tsconfig("false")).unwrap();
        assert!(!has_marker(dir, cmk));
        // Inherited through a local `extends`, which the file itself can turn off.
        std::fs::create_dir_all(dir.join("app")).unwrap();
        std::fs::write(dir.join("tsconfig.json"), tsconfig("true")).unwrap();
        std::fs::write(dir.join("app/tsconfig.json"), r#"{ "extends": ["@tsconfig/strictest", "../tsconfig"] }"#)
            .unwrap();
        assert!(has_marker(&dir.join("app"), cmk));
        std::fs::write(
            dir.join("app/tsconfig.json"),
            r#"{ "extends": "../tsconfig.json", "cmkOptions": { "enabled": false } }"#,
        )
        .unwrap();
        assert!(!has_marker(&dir.join("app"), cmk));
        std::fs::write(dir.join("app/tsconfig.json"), r#"{ "extends": "./tsconfig.json" }"#).unwrap();
        assert!(!has_marker(&dir.join("app"), cmk), "a cycle ends");
    }

    #[test]
    fn marker_file_probes_are_cached_by_stamp() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let pyproject = dir.join("pyproject.toml");
        std::fs::write(&pyproject, "[project]\ndependencies = [\"requests\"]\n").unwrap();
        let first = cached_toml(&pyproject).unwrap();
        let second = cached_toml(&pyproject).unwrap();
        assert!(Arc::ptr_eq(&first, &second), "an unchanged file is not parsed again");
        std::fs::write(&pyproject, "[project]\ndependencies = [\"requests\", \"flask\"]\n").unwrap();
        let third = cached_toml(&pyproject).unwrap();
        assert!(!Arc::ptr_eq(&first, &third), "a rewritten file is parsed again");
        assert!(has_marker(dir, "pyproject.toml::flask"));
        std::fs::write(&pyproject, "[project]\ndependencies = [\"django\"]\n").unwrap();
        assert!(!has_marker(dir, "pyproject.toml::flask"));
        assert!(has_marker(dir, "pyproject.toml::django"));
        let requirements = dir.join("requirements.txt");
        std::fs::write(&requirements, "requests\n").unwrap();
        let first = cached_text(&requirements).unwrap();
        let second = cached_text(&requirements).unwrap();
        assert!(Arc::ptr_eq(&first, &second), "an unchanged file is not decoded again");
        std::fs::write(&requirements, "flask\n").unwrap();
        assert!(has_marker(dir, "requirements*.txt::flask"));
    }

    #[test]
    fn marker_file_cache_is_bounded() {
        let cache: TomlCache = Mutex::new(HashMap::new());
        {
            let mut entries = cache.lock();
            for i in 0..MAX_CACHED_MARKER_FILES {
                entries.insert(PathBuf::from(format!("marker-{i}.toml")), ((SystemTime::UNIX_EPOCH, 0), None));
            }
        }
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("pyproject.toml");
        std::fs::write(&file, "[tool.ruff]\n").unwrap();
        assert!(cached(&cache, &file, |_| None).is_some());
        assert_eq!(cache.lock().len(), 1, "a full cache is cleared before the new entry is added");
    }

    #[test]
    fn dependency_markers_need_a_declared_package() {
        let declared = [
            ("requirements.txt", "flask"),
            ("requirements.txt", "Flask==3.1.0"),
            ("requirements.txt", "  flask>=3  # web"),
            ("requirements.txt", "flask[async] ; python_version >= '3.10'"),
            ("requirements.txt", "flask @ https://example.com/flask.whl"),
            ("requirements.txt", "flask==3.1.0 \\\n    --hash=sha256:0"),
            ("requirements.txt", "flask --hash=sha256:0"),
            ("requirements.txt", "a\r\nflask\r\n"),
            ("setup.py", "    'flask',"),
            ("setup.py", "setup(install_requires=['requests', 'Flask>=3'])"),
            ("setup.cfg", "[options]\ninstall_requires =\n    flask\n"),
            ("setup.cfg", "install_requires = flask"),
            ("pyproject.toml", "[project]\ndependencies = [\"requests\", \"Flask>=3\"]"),
            ("pyproject.toml", "[project.optional-dependencies]\nweb = [\"flask\"]"),
            ("pyproject.toml", "[dependency-groups]\ndev = [\"flask\"]"),
            ("pyproject.toml", "[tool.poetry.dependencies]\nFlask = \"^3\""),
            ("pyproject.toml", "[tool.poetry.dependencies.flask]\nversion = \"^3\""),
            ("pyproject.toml", "[tool.poetry.group.web.dependencies]\nflask = \"^3\""),
            ("Pipfile", "[packages]\nflask = \"*\""),
        ];
        for (file, text) in declared {
            assert!(declares(file, text, "flask"), "{file} {text:?}");
        }
        let other = [
            ("requirements.txt", ""),
            ("requirements.txt", "flask-cors==5"),
            ("requirements.txt", "flask_login"),
            ("requirements.txt", "flask.ext"),
            ("requirements.txt", "flaskr"),
            ("requirements.txt", "pytest-flask"),
            ("requirements.txt", "# flask"),
            ("requirements.txt", "-r flask.txt"),
            ("requirements.txt", "requests  # \"flask\""),
            ("setup.py", "    # \"flask\","),
            ("setup.py", "name = \"flask\","),
            ("setup.py", "keywords=['flask'],"),
            ("setup.py", "description='A flask app',"),
            ("pyproject.toml", "[project]\nname = \"flask\"\nkeywords = [\"flask\"]"),
            ("pyproject.toml", "[[tool.mypy.overrides]]\nmodule = [\"flask\"]"),
            ("pyproject.toml", "[project]\ndependencies = [\"requests\"] # \"flask\""),
            ("pyproject.toml", "[project\nflask"),
        ];
        for (file, text) in other {
            assert!(!declares(file, text, "flask"), "{file} {text:?}");
        }
        let utf16: Vec<u8> =
            [0xFF, 0xFE].into_iter().chain("flask\r\n".encode_utf16().flat_map(u16::to_le_bytes)).collect();
        for bytes in [&utf16[..], b"\xEF\xBB\xBFflask", b"# \xd6\xd0\nflask\n"] {
            assert!(declares("requirements.txt", &decode(bytes), "flask"), "{bytes:?}");
        }
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let marker = "requirements*.txt::flask,jinja2";
        assert!(!has_marker(dir, marker));
        std::fs::write(dir.join("requirements.txt"), "requests\n").unwrap();
        assert!(!has_marker(dir, marker));
        std::fs::write(dir.join("requirements-dev.txt"), "Jinja2\n").unwrap();
        assert!(has_marker(dir, marker));
        assert!(is_marker_path(&dir.join("requirements-dev.txt"), marker));
        assert!(is_marker_path(&dir.join("Pipfile"), "Pipfile::flask"));
        assert!(!is_marker_path(&dir.join("setup.py"), marker));
    }

    #[test]
    fn patterns_match_file_names() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::write(dir.join("App.csproj"), "").unwrap();
        assert!(has_marker(dir, "*.csproj") && has_marker(dir, "App.*") && !has_marker(dir, "*.fsproj"));
        assert!(is_marker_path(&dir.join("App.csproj"), "*.csproj"));
        assert!(is_marker_path(Path::new("/p/web/node_modules/@angular/core"), "node_modules/@angular/core"));
        assert!(is_marker_path(Path::new("/p/web/angular.json"), "angular.json"));
        assert!(!is_marker_path(Path::new("/p/web/angular.json.bak"), "angular.json"));
        assert!(!is_marker_path(Path::new("/p/core"), "node_modules/@angular/core"));
    }
}
