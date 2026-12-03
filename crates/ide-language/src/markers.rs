//! Root markers: files whose presence in a directory marks a tool's or a
//! framework's project there (`Cargo.toml`, `angular.json`). Language server
//! roots (`root-markers`) and framework modes (`framework-ui-modes`) share them.

use std::borrow::Cow;
use std::path::{Path, PathBuf};

/// `path` as the project's roots spell it, `inside` telling whether a path is
/// under one. Roots are canonical, while a file can arrive under another
/// spelling (other letter case on macOS, a symlinked folder) and would look
/// outside the project, missing its frameworks' markers.
pub fn project_spelling<'a>(path: &'a Path, inside: impl Fn(&Path) -> bool) -> Cow<'a, Path> {
    if inside(path) {
        return path.into();
    }
    match dunce::canonicalize(path) {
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

/// `dir` contains `marker`: a relative path, a file name pattern with one
/// `*` (`*.csproj`), or a TOML or JSON file name (no pattern) and a dotted table
/// or JSON key it must contain (`pyproject.toml#tool.ruff`, `package.json#eslintConfig`,
/// `package.json#devDependencies.tailwindcss`), or a Python dependency file (a name or
/// pattern) and the packages of which it must declare one (`requirements*.txt::flask,jinja2`).
fn has_marker(dir: &Path, marker: &str) -> bool {
    if let Some((file, packages)) = marker.split_once("::") {
        return marker_files(dir, file).any(|file| {
            std::fs::read_to_string(file).is_ok_and(|text| packages.split(',').any(|p| declares(&text, p)))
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

/// `package` (lower case, no separators) is declared in `text`: it starts a line
/// (`Flask>=3`, Poetry's and Pipenv's `flask = "*"`) or a quoted requirement
/// (`"flask[async]"`), and the name ends there (`flask-cors` is another package).
// ponytail: a text match, so `keywords = ["flask"]` counts too; parse each format if that bites.
fn declares(text: &str, package: &str) -> bool {
    text.lines().any(|line| {
        let line = line.trim_start().to_ascii_lowercase();
        !line.starts_with('#')
            && line.match_indices(package).any(|(at, _)| {
                (at == 0 || line[..at].ends_with(['"', '\'']))
                    && !line[at + package.len()..]
                        .starts_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
            })
    })
}

/// `file` parses as TOML and has the dotted `table` (`tool.ruff`).
fn has_toml_table(file: &Path, table: &str) -> bool {
    let Ok(text) = std::fs::read_to_string(file) else { return false };
    let value = match toml::from_str::<toml::Value>(&text) {
        Ok(value) => value,
        Err(e) => {
            tracing::debug!("root marker {}: {e}", file.display());
            return false;
        }
    };
    table.split('.').try_fold(&value, |v, key| v.get(key)).is_some_and(toml::Value::is_table)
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
    let text = std::fs::read_to_string(file).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&ide_core::jsonc::strip(&text)).ok()?;
    if let Some(v) = key.split('.').try_fold(&value, |v, key| v.get(key)) {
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
    fn dependency_markers_need_a_declared_package() {
        for declared in [
            "flask",
            "Flask==3.1.0",
            "  flask>=3  # web",
            "flask[async] ; python_version >= '3.10'",
            "flask @ https://example.com/flask.whl",
            "dependencies = [\"requests\", \"Flask>=3\"]",
            "    'flask',",
            "flask = \"^3.0\"",
            "[options]\ninstall_requires =\n    flask\n",
            "a\r\nflask\r\n",
        ] {
            assert!(declares(declared, "flask"), "{declared:?}");
        }
        for other in [
            "",
            "flask-cors==5",
            "flask_login",
            "flask.ext",
            "flaskr",
            "pytest-flask",
            "# flask",
            "    # \"flask\",",
            "name = \"my-flask\"",
            "-r flask.txt",
            "description = \"A flask app\"",
        ] {
            assert!(!declares(other, "flask"), "{other:?}");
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
