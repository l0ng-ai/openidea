//! Where Less and Sass look an import up beyond the folder of the importing file: names without
//! an extension (`@import 'palette'`), Sass partials, `node_modules`, and the `includePaths` an
//! Angular build passes to them (`angular.json`, or Nx's `project.json` / `package.json`).

use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Preprocessor {
    Less,
    Sass,
}

fn preprocessor(from: &Path) -> Option<Preprocessor> {
    match from.extension()?.to_str()? {
        "less" => Some(Preprocessor::Less),
        "scss" | "sass" => Some(Preprocessor::Sass),
        _ => None,
    }
}

/// The relative paths `path` stands for, in the order the preprocessor tries them.
fn spellings(preprocessor: Preprocessor, path: &str) -> Vec<String> {
    let (dir, name) = path.rsplit_once('/').map_or(("", path), |(dir, name)| (&path[..dir.len() + 1], name));
    if name.is_empty() {
        return Vec::new();
    }
    let mut names = vec![path.to_owned()];
    match preprocessor {
        Preprocessor::Less => {
            if Path::new(name).extension().is_none() {
                names.push(format!("{path}.less"));
            }
        }
        Preprocessor::Sass => {
            if [".scss", ".sass", ".css"].iter().any(|ext| name.ends_with(ext)) {
                names.push(format!("{dir}_{name}"));
            } else {
                for ext in ["scss", "sass", "css"] {
                    names.extend([format!("{path}.{ext}"), format!("{dir}_{name}.{ext}")]);
                }
                for ext in ["scss", "sass"] {
                    names.extend([format!("{path}/_index.{ext}"), format!("{path}/index.{ext}")]);
                }
            }
        }
    }
    names
}

/// The files the import `path` of the stylesheet `from` may name, most likely first: in `dirs`,
/// then on the load path. Empty when `from` is no Less or Sass file.
pub(crate) fn candidates(path: &str, from: &Path, root: Option<&Path>, dirs: &[PathBuf]) -> Vec<PathBuf> {
    let Some(preprocessor) = preprocessor(from) else { return Vec::new() };
    let names = spellings(preprocessor, path.trim_start_matches('/'));
    let load = if path.starts_with(['/', '.']) { Vec::new() } else { load_dirs(from, root) };
    dirs.iter().chain(&load).flat_map(|dir| names.iter().map(|name| dir.join(name))).collect()
}

/// The folders an import of the stylesheet `from` is looked up in after its own: the build's
/// `includePaths`, then `node_modules` up to the project root.
pub(crate) fn load_dirs(from: &Path, root: Option<&Path>) -> Vec<PathBuf> {
    let Some(root) = root.filter(|root| preprocessor(from).is_some() && from.starts_with(root)) else {
        return Vec::new();
    };
    let above = || from.ancestors().skip(1).take_while(|dir| dir.starts_with(root));
    let mut dirs = above().find_map(|dir| include_paths(dir, from, root)).unwrap_or_default();
    dirs.extend(above().map(|dir| dir.join("node_modules")).filter(|dir| dir.is_dir()));
    dirs
}

/// The `includePaths` of the project configured in `dir`, when it owns `from` and has any.
fn include_paths(dir: &Path, from: &Path, root: &Path) -> Option<Vec<PathBuf>> {
    let read = |name: &str| -> Option<Value> {
        let text = std::fs::read_to_string(dir.join(name)).ok()?;
        serde_json::from_str(&ide_core::jsonc::strip(&text)).ok()
    };
    let nx_targets = read("project.json")
        .and_then(|mut json| json.get_mut("targets").map(Value::take))
        .or_else(|| read("package.json")?.pointer_mut("/nx/targets").map(Value::take));
    if let Some(targets) = nx_targets {
        // Nx resolves them from the workspace root.
        let workspace = dir.ancestors().take_while(|d| d.starts_with(root)).find(|d| d.join("nx.json").is_file());
        let found = target_paths(&targets, workspace.unwrap_or(root), dir);
        if !found.is_empty() {
            return Some(found);
        }
    }
    let angular = read("angular.json")?;
    // Of nested projects, the innermost owns the file.
    let (home, project) = angular
        .get("projects")?
        .as_object()?
        .values()
        .map(|project| (dir.join(project["root"].as_str().unwrap_or_default()), project))
        .filter(|(home, _)| from.starts_with(home))
        .max_by_key(|(home, _)| home.components().count())?;
    let targets = project.get("architect").or_else(|| project.get("targets"))?;
    Some(target_paths(targets, dir, &home)).filter(|found| !found.is_empty())
}

fn target_paths(targets: &Value, workspace: &Path, project: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for target in targets.as_object().into_iter().flat_map(|targets| targets.values()) {
        let configurations = target["configurations"].as_object().into_iter().flat_map(|c| c.values());
        for options in std::iter::once(&target["options"]).chain(configurations) {
            let paths = options["stylePreprocessorOptions"]["includePaths"].as_array();
            for path in paths.into_iter().flatten().filter_map(Value::as_str) {
                let dir = match path.strip_prefix("{projectRoot}") {
                    Some(rest) => project.join(rest.trim_start_matches('/')),
                    None => workspace.join(path.strip_prefix("{workspaceRoot}/").unwrap_or(path)),
                };
                if !dirs.contains(&dir) {
                    dirs.push(dir);
                }
            }
        }
    }
    dirs
}

#[cfg(test)]
mod tests {
    use crate::file_refs::{complete, resolve};
    use std::path::{Path, PathBuf};

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            let path = dir.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        dir
    }

    fn lookup(root: &Path, from: &str, value: &str) -> Option<String> {
        let found: Option<PathBuf> = resolve(value, &root.join(from), Some(root), &[]);
        found.map(|p| p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"))
    }

    const INCLUDE: &str = r#"{"options":{"stylePreprocessorOptions":{"includePaths":["shared/styles"]}}}"#;

    #[test]
    fn an_nx_app_finds_imports_on_its_include_paths() {
        let app = format!(r#"{{ /* app */ "targets": {{ "bundle": {INCLUDE} }} }}"#);
        let package = format!(r#"{{"nx":{{"targets":{{"build":{INCLUDE}}}}}}}"#);
        let dir = project(&[
            ("nx.json", "{}"),
            ("apps/demo/project.json", &app),
            ("apps/shop/package.json", &package),
            ("apps/other/project.json", r#"{"targets":{"build":{"options":{}}}}"#),
            ("shared/styles/palette.less", ""),
            ("shared/styles/_mixins.scss", ""),
            ("apps/demo/src/card.less", ""),
        ]);
        let root = dir.path();
        let palette = Some("shared/styles/palette.less".to_owned());
        assert_eq!(lookup(root, "apps/demo/src/card.less", "palette"), palette);
        assert_eq!(lookup(root, "apps/demo/src/card.less", "palette.less"), palette);
        assert_eq!(lookup(root, "apps/shop/src/card.less", "palette"), palette);
        assert_eq!(lookup(root, "apps/demo/src/card.scss", "mixins"), Some("shared/styles/_mixins.scss".into()));
        assert_eq!(lookup(root, "apps/demo/src/card.less", "missing"), None);
        // Another app's paths don't count, nor do they for `./` and plain CSS.
        assert_eq!(lookup(root, "apps/other/src/card.less", "palette"), None);
        assert_eq!(lookup(root, "apps/demo/src/card.less", "./palette"), None);
        assert_eq!(lookup(root, "apps/demo/src/card.css", "palette.less"), None);

        let names = |from: &str| -> Vec<String> {
            complete("pal", &root.join(from), Some(root), &[]).into_iter().map(|c| c.name).collect()
        };
        assert!(names("apps/demo/src/card.less").contains(&"palette.less".to_owned()));
        assert!(!names("apps/other/src/card.less").contains(&"palette.less".to_owned()));
    }

    #[test]
    fn an_angular_workspace_uses_the_paths_of_the_project_that_owns_the_file() {
        let angular = format!(
            r#"{{"projects":{{"site":{{"root":"","architect":{{"build":{INCLUDE}}}}},
                "admin":{{"root":"projects/admin","architect":{{"build":{{"options":{{}}}}}}}}}}}}"#
        );
        let dir = project(&[("angular.json", &angular), ("shared/styles/palette.less", "")]);
        assert_eq!(lookup(dir.path(), "src/card.less", "palette"), Some("shared/styles/palette.less".into()));
        assert_eq!(lookup(dir.path(), "projects/admin/src/card.less", "palette"), None);
    }

    #[test]
    fn names_without_an_extension_are_the_preprocessors_own_files() {
        let dir = project(&[
            ("a/theme/_index.scss", ""),
            ("a/theme.less", ""),
            ("a/_vars.scss", ""),
            ("node_modules/lib/scss/lib.scss", ""),
        ]);
        let find = |from: &str, value: &str| lookup(dir.path(), from, value);
        // The file goes before a folder of the same name.
        assert_eq!(find("a/x.less", "theme"), Some("a/theme.less".into()));
        assert_eq!(find("a/x.scss", "theme"), Some("a/theme/_index.scss".into()));
        assert_eq!(find("a/x.scss", "./vars"), Some("a/_vars.scss".into()));
        assert_eq!(find("a/b/x.scss", "../vars.scss"), Some("a/_vars.scss".into()));
        assert_eq!(find("a/x.scss", "lib/scss/lib"), Some("node_modules/lib/scss/lib.scss".into()));
        assert_eq!(find("a/x.less", "vars"), None);
    }
}
