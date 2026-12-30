//! Root detection from build files, per module directory (multi-module Maven /
//! Gradle builds, Cargo workspaces and monorepos are found by a bounded walk).

use super::{RootKind, SourceFolder, gradle, maven};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};

/// Module directories deeper than this below the project root are not looked at.
const MAX_DEPTH: usize = 6;
/// Upper bound on directories visited, so huge trees cost a few milliseconds at most.
const MAX_DIRS: usize = 4000;

const JVM_LANGS: &[&str] = &["java", "kotlin", "groovy", "scala"];
const GRADLE_FILES: &[&str] = &["build.gradle.kts", "build.gradle"];
/// Files that make a folder a Python project.
pub const PYTHON_FILES: &[&str] = &["pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "requirements.txt"];
/// Python tool caches and generated folders inside a module folder.
const PYTHON_CACHE_DIRS: &[&str] = &[
    ".ruff_cache",
    ".pytest_cache",
    ".mypy_cache",
    ".pyre",
    ".pytype",
    ".tox",
    ".nox",
    ".hypothesis",
    ".ipynb_checkpoints",
];
/// Never walked into while looking for modules (outputs, dependencies, VCS). Hidden directories
/// are skipped by the walk itself; `*.egg-info` metadata folders are checked separately.
const SKIP_DIRS: &[&str] =
    &["node_modules", "target", "build", "dist", "out", "venv", "__pycache__", "vendor", "bower_components"];

/// Skipped folders that are never a virtual environment: not probed for its markers.
const NEVER_ENV_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    ".jj",
    ".idea",
    ".vscode",
    ".gradle",
    ".mvn",
    ".github",
    ".cache",
    ".ruff_cache",
    ".pytest_cache",
    ".mypy_cache",
    ".pyre",
    ".pytype",
    ".tox",
    ".nox",
    ".hypothesis",
    ".ipynb_checkpoints",
    ".next",
    ".nuxt",
    "node_modules",
    "target",
    "out",
    "__pycache__",
    "vendor",
    "bower_components",
];

/// A Python virtual environment (`python -m venv`, virtualenv, uv) or conda environment,
/// whatever it is named: its packages are dependencies, not modules of the project.
/// Returns the file that marks it.
pub(crate) fn virtual_env_marker(dir: &Path) -> Option<&'static str> {
    if dir.join("pyvenv.cfg").is_file() {
        Some("pyvenv.cfg")
    } else if dir.join("conda-meta").is_dir() {
        Some("conda-meta")
    } else {
        None
    }
}

/// Resolves the `gitdir:` target of a `.git` file in `dir`, if present.
fn gitfile_gitdir(dir: &Path) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    let meta = std::fs::metadata(&dot_git).ok()?;
    if !meta.is_file() || meta.len() > 8192 {
        return None;
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let raw = text.lines().next()?.strip_prefix("gitdir:")?.trim();
    if raw.is_empty() {
        return None;
    }
    let target = Path::new(raw);
    Some(if target.is_absolute() { target.to_path_buf() } else { dir.join(target) })
}

/// The common `.git` directory of a Git checkout rooted at `dir`, if any.
fn common_git_dir(dir: &Path) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    let gitdir = gitfile_gitdir(dir)?;
    if let Ok(common) = std::fs::read_to_string(gitdir.join("commondir")) {
        let raw = common.trim();
        if !raw.is_empty() {
            let p = Path::new(raw);
            return Some(if p.is_absolute() { p.to_path_buf() } else { gitdir.join(p) });
        }
    }
    gitdir.is_dir().then_some(gitdir)
}

/// Records linked Git worktrees registered in `common_dir` that lie strictly below `canon_root`.
/// When `nested_repo` is `Some`, only excludes worktrees placed inside that repository or inside
/// a container subfolder (depth >= 2), preserving top-level sibling worktrees at depth 1.
fn linked_worktrees_from_common(
    canon_root: &Path,
    common_dir: &Path,
    nested_repo: Option<&Path>,
    out: &mut Vec<SourceFolder>,
) {
    let canon_common = ide_core::canonicalize(common_dir).unwrap_or_else(|_| common_dir.to_path_buf());
    let Ok(entries) = std::fs::read_dir(canon_common.join("worktrees")) else { return };
    for entry in entries.flatten() {
        let wt_meta = entry.path();
        if !wt_meta.is_dir() || !wt_meta.join("commondir").is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(wt_meta.join("gitdir")) else { continue };
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let target = Path::new(raw);
        let wt_gitfile = if target.is_absolute() { target.to_path_buf() } else { wt_meta.join(target) };
        let Some(wt_dir) = wt_gitfile.parent() else { continue };
        let Ok(canon_wt) = ide_core::canonicalize(wt_dir) else { continue };
        if !canon_wt.is_dir() || canon_wt == canon_root || !canon_wt.starts_with(canon_root) {
            continue;
        }
        let Ok(rel) = canon_wt.strip_prefix(canon_root) else { continue };
        let rel = super::normalize(&rel.to_string_lossy());
        if let Some(repo) = nested_repo
            && !canon_wt.starts_with(repo)
            && !rel.contains('/')
        {
            continue;
        }
        if !rel.is_empty() && !out.iter().any(|r| r.path == rel) {
            let from = join(&rel, ".git");
            out.push(SourceFolder { path: rel, kind: RootKind::Excluded, detected_from: Some(from) });
        }
    }
}

/// Whether `dir` (strictly below `canon_root`) is a linked Git worktree of a nested repository
/// whose main checkout also lives inside `canon_root`, placed inside that repo or inside a
/// container subfolder (depth >= 2) rather than as a top-level sibling.
fn is_nested_linked_worktree(canon_root: &Path, dir: &Path, rel: &str) -> bool {
    let Some(gitdir) = gitfile_gitdir(dir) else { return false };
    if !gitdir.join("commondir").is_file() {
        return false;
    }
    let Some(common) = common_git_dir(dir) else { return false };
    let canon_common = ide_core::canonicalize(&common).unwrap_or(common);
    let Some(main_repo) = canon_common.parent() else { return false };
    if !main_repo.starts_with(canon_root) {
        return false;
    }
    let canon_dir = ide_core::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    canon_dir.starts_with(main_repo) || rel.contains('/')
}

/// Build files whose changes can change the detected roots.
pub(crate) const BUILD_FILES: &[&str] = &[
    "pom.xml",
    ".classpath",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "Pipfile",
    "requirements.txt",
    "package.json",
    "composer.json",
];

/// Folder names that are (or contain) conventional roots.
const ROOT_NAMES: &[&str] = &[
    "src",
    "main",
    "test",
    "tests",
    "__tests__",
    "java",
    "kotlin",
    "groovy",
    "scala",
    "resources",
    "benches",
    "examples",
    "target",
    "build",
    "node_modules",
    "dist",
    ".venv",
    "venv",
    "__pycache__",
    ".ruff_cache",
    ".pytest_cache",
    ".mypy_cache",
    ".pyre",
    ".pytype",
    ".tox",
    ".nox",
    ".hypothesis",
    ".ipynb_checkpoints",
    ".gradle",
];

/// Generated Python package metadata (`pkg.egg-info`) is never a module.
fn is_egg_info(name: &str) -> bool {
    name.ends_with(".egg-info")
}

/// Whether a created / changed / removed project-relative path can change the detected roots.
pub fn affects_roots(rel: &Path) -> bool {
    let mut names = rel.iter().rev().filter_map(|c| c.to_str());
    let Some(name) = names.next() else { return false };
    BUILD_FILES.contains(&name)
        || ROOT_NAMES.contains(&name)
        || is_egg_info(name)
        || name == crate::cocos::config().asset_root
        || rel.ends_with(&crate::cocos::config().unity_manifest)
        || crate::cocos::config().unity_markers.iter().any(|marker| rel.ends_with(marker))
        || matches!(
            name,
            "Assets" | "Packages" | "ProjectSettings" | "ProjectVersion.txt" | "pyvenv.cfg" | "conda-meta"
        )
        || crate::unreal::is_project_file(Path::new(name))
        || crate::unreal::is_plugin_file(Path::new(name))
        // A Gradle source set (`src/integrationTest`) created or removed as a whole. Its name has
        // no extension, unlike the source files saved directly in `src` (`src/lib.rs`, `src/index.ts`).
        || (names.next() == Some("src") && !name.contains('.'))
}

/// Detects roots below `root`; paths in the result are unique and sorted.
pub fn detect(root: &Path) -> Vec<SourceFolder> {
    let mut out: Vec<SourceFolder> = Vec::new();
    let canon_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    // Linked worktrees of the repository holding `root` that are placed below `root`
    // are copies of the same repository and excluded from indexing and search.
    if let Some(enclosing) = canon_root.ancestors().find(|a| a.join(".git").exists())
        && let Some(common) = common_git_dir(enclosing)
    {
        linked_worktrees_from_common(&canon_root, &common, None, &mut out);
    }
    let mut queue: VecDeque<(String, usize)> = VecDeque::from([(String::new(), 0)]);
    let mut visited = 0;
    while let Some((rel, depth)) = queue.pop_front() {
        visited += 1;
        if visited > MAX_DIRS {
            tracing::debug!("root detection stopped after {MAX_DIRS} directories");
            break;
        }
        let dir = if rel.is_empty() { root.to_path_buf() } else { root.join(&rel) };
        if !rel.is_empty() && out.iter().any(|r| r.path == rel && r.kind == RootKind::Excluded) {
            continue;
        }
        if !rel.is_empty() {
            if is_nested_linked_worktree(&canon_root, &dir, &rel) {
                let from = join(&rel, ".git");
                out.push(SourceFolder { path: rel, kind: RootKind::Excluded, detected_from: Some(from) });
                continue;
            }
            let dot_git = dir.join(".git");
            if dot_git.is_dir() {
                let canon_repo = ide_core::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
                linked_worktrees_from_common(&canon_root, &dot_git, Some(&canon_repo), &mut out);
            }
        }
        // The listing alone decides which markers to probe: on a network share every
        // probe is a round trip, and most folders have none of them.
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut files: Vec<String> = Vec::new();
        let mut dirs: Vec<String> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            match e.file_type() {
                Ok(t) if t.is_dir() => dirs.push(name.clone()),
                Ok(t) if t.is_file() => files.push(name.clone()),
                _ => {}
            }
            names.push(name);
        }
        let named = |n: &str| names.iter().any(|x| x == n);
        // A virtual environment is excluded, not searched (its packages ship build files).
        if !rel.is_empty()
            && (named("pyvenv.cfg") || named("conda-meta"))
            && let Some(marker) = virtual_env_marker(&dir)
        {
            if !out.iter().any(|r| r.path == rel) {
                let from = join(&rel, marker);
                out.push(SourceFolder { path: rel, kind: RootKind::Excluded, detected_from: Some(from) });
            }
            continue;
        }
        if named("Assets") && named("ProjectSettings") && crate::unity::is_project(&dir) {
            for (name, kind) in
                [("Assets", RootKind::Source), ("Packages", RootKind::Source), ("ProjectSettings", RootKind::Resources)]
            {
                if dir.join(name).is_dir() {
                    out.push(SourceFolder {
                        path: join(&rel, name),
                        kind,
                        detected_from: Some(join(&rel, crate::unity::VERSION_FILE)),
                    });
                }
            }
            // Exclude before the index/watchers start, even if Unity creates its caches later.
            for name in crate::unity::GENERATED_DIRS {
                out.push(SourceFolder {
                    path: join(&rel, name),
                    kind: RootKind::Excluded,
                    detected_from: Some(join(&rel, crate::unity::VERSION_FILE)),
                });
            }
            // Assets and PackageCache may contain arbitrary build files; they aren't nested modules.
            continue;
        }
        let cocos = crate::cocos::config();
        if named(&cocos.asset_root) && named(&cocos.package_file) && crate::cocos::is_project(&dir) {
            let detected_from = Some(join(&rel, &cocos.package_file));
            out.push(SourceFolder {
                path: join(&rel, &cocos.asset_root),
                kind: RootKind::Source,
                detected_from: detected_from.clone(),
            });
            for name in &cocos.generated_dirs {
                out.push(SourceFolder {
                    path: join(&rel, name),
                    kind: RootKind::Excluded,
                    detected_from: detected_from.clone(),
                });
            }
            // Preserve module discovery for editor extensions and ordinary JS sources.
            dirs.retain(|name| name != &cocos.asset_root && !cocos.generated_dirs.contains(name));
        }
        // Excluded before the index and the watchers start, even if the engine creates them later.
        let unreal = files.iter().find_map(|name| {
            let file = Path::new(name);
            if crate::unreal::is_project_file(file) {
                Some((name, crate::unreal::EXCLUDED_DIRS))
            } else if crate::unreal::is_plugin_file(file) {
                Some((name, crate::unreal::PLUGIN_EXCLUDED_DIRS))
            } else {
                None
            }
        });
        if let Some((marker, generated)) = unreal {
            for name in generated {
                out.push(SourceFolder {
                    path: join(&rel, name),
                    kind: RootKind::Excluded,
                    detected_from: Some(join(&rel, marker)),
                });
            }
            // `Content` holds assets, thousands of folders in a large project, and no modules.
            dirs.retain(|name| name != "Content" && name != "Saved");
        }
        dirs.sort();
        let before = out.len();
        module_roots(root, &rel, &files, &dirs, &mut out);
        if depth >= MAX_DEPTH {
            continue;
        }
        let found: Vec<String> = out[before..].iter().map(|r| r.path.clone()).collect();
        for name in dirs {
            let child = join(&rel, &name);
            // Roots are not searched for nested modules (`src/main/java` can be huge).
            if found.iter().any(|f| *f == child || f.is_empty() && name == "src") {
                continue;
            }
            // `*.egg-info` metadata holds no modules of its own.
            if is_egg_info(&name) {
                continue;
            }
            // Skipping discovery is not an exclusion: marked hidden/conventional
            // environments (`.venv`, `venv`) still need an explicit root for index and
            // watcher filtering. Folders searched below are checked once listed.
            if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
                if !NEVER_ENV_DIRS.contains(&name.as_str())
                    && let Some(marker) = virtual_env_marker(&root.join(&child))
                    && !out.iter().any(|r| r.path == child)
                {
                    let from = join(&child, marker);
                    out.push(SourceFolder { path: child, kind: RootKind::Excluded, detected_from: Some(from) });
                }
                continue;
            }
            queue.push_back((child, depth + 1));
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// Whether `dir` (a `src` folder) only groups modules (`src/api`, `src/services/web`) instead of
/// holding sources: no file down to a folder with a build file, at most `depth` levels below.
fn groups_modules(dir: &Path, depth: usize) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    let mut dirs = Vec::new();
    for entry in entries.flatten() {
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => {
                if !ide_core::project_roots::is_skipped_dir(&entry.file_name().to_string_lossy()) {
                    dirs.push(entry.path());
                }
            }
            _ if entry.file_name().to_string_lossy().starts_with('.') => {}
            _ => return false,
        }
    }
    dirs.iter().any(|dir| {
        BUILD_FILES.iter().any(|name| dir.join(name).is_file()) || depth > 1 && groups_modules(dir, depth - 1)
    })
}

fn join(rel: &str, name: &str) -> String {
    if rel.is_empty() { name.to_owned() } else { format!("{rel}/{name}") }
}

/// Roots of the module in `rel` (whose plain files are `files`), appended to `out`.
fn module_roots(root: &Path, rel: &str, files: &[String], dirs: &[String], out: &mut Vec<SourceFolder>) {
    let has = |f: &str| files.iter().any(|x| x == f);
    let dir = if rel.is_empty() { root.to_path_buf() } else { root.join(rel) };
    let mut add = |sub: &str, kind: RootKind, from: &str| {
        let path = if sub.is_empty() { rel.to_owned() } else { join(rel, sub) };
        if out.iter().any(|r| r.path == path) || !root.join(&path).is_dir() {
            return;
        }
        out.push(SourceFolder { path, kind, detected_from: Some(join(rel, from)) });
    };

    if has("pom.xml") {
        for lang in JVM_LANGS {
            add(&format!("src/main/{lang}"), RootKind::Source, "pom.xml");
            add(&format!("src/test/{lang}"), RootKind::Test, "pom.xml");
        }
        add("src/main/resources", RootKind::Resources, "pom.xml");
        add("src/test/resources", RootKind::TestResources, "pom.xml");
        if let Ok(text) = std::fs::read_to_string(dir.join("pom.xml")) {
            for (sub, kind) in maven::extra_roots(&text) {
                add(&sub, kind, "pom.xml");
            }
        }
        add("target", RootKind::Excluded, "pom.xml");
    }

    if let Some(file) = GRADLE_FILES.iter().find(|f| has(f)) {
        for (set, sub) in source_sets(&dir) {
            let test = gradle::is_test_set(&set);
            let kind = |lang: &str| match (lang == "resources", test) {
                (true, true) => RootKind::TestResources,
                (true, false) => RootKind::Resources,
                (false, true) => RootKind::Test,
                (false, false) => RootKind::Source,
            };
            add(&format!("src/{set}/{sub}"), kind(&sub), file);
        }
        if let Ok(text) = std::fs::read_to_string(dir.join(file)) {
            for (sub, kind) in gradle::extra_roots(&text) {
                add(&sub, kind, file);
            }
        }
        add("build", RootKind::Excluded, file);
        add(".gradle", RootKind::Excluded, file);
    }

    if has("Cargo.toml") {
        add("src", RootKind::Source, "Cargo.toml");
        add("examples", RootKind::Source, "Cargo.toml");
        add("tests", RootKind::Test, "Cargo.toml");
        add("benches", RootKind::Test, "Cargo.toml");
        add("target", RootKind::Excluded, "Cargo.toml");
    }

    if has("go.mod") {
        add("", RootKind::Source, "go.mod");
    }

    if let Some(file) = PYTHON_FILES.iter().find(|f| has(f)) {
        // `src` layout, else the flat layout's module directory itself.
        if dir.join("src").is_dir() {
            add("src", RootKind::Source, file);
        } else {
            add("", RootKind::Source, file);
        }
        add("tests", RootKind::Test, file);
        add("test", RootKind::Test, file);
        for ex in [".venv", "venv", "__pycache__"] {
            add(ex, RootKind::Excluded, file);
        }
        for ex in PYTHON_CACHE_DIRS {
            add(ex, RootKind::Excluded, file);
        }
        for ex in dirs.iter().filter(|name| is_egg_info(name)) {
            add(ex, RootKind::Excluded, file);
        }
    }

    // An Eclipse project without Maven or Gradle: its `.classpath` is the source model.
    if has(".classpath")
        && !has("pom.xml")
        && !GRADLE_FILES.iter().any(|f| has(f))
        && let Some(cp) = super::eclipse::classpath(&dir)
    {
        for (sub, test) in &cp.sources {
            add(sub, if *test { RootKind::Test } else { RootKind::Source }, ".classpath");
        }
        if let Some(output) = &cp.output {
            add(output, RootKind::Excluded, ".classpath");
        }
    }

    // Before `package.json`: a Laravel app's `tests/` is the PHP test root.
    if has("composer.json")
        && let Ok(text) = std::fs::read_to_string(dir.join("composer.json"))
    {
        for (sub, kind) in composer_roots(&text) {
            add(&sub, kind, "composer.json");
        }
    }

    if has("package.json") {
        // A JVM build's `src` holds source sets, not JavaScript.
        if !has("pom.xml") && !GRADLE_FILES.iter().any(|f| has(f)) {
            if !groups_modules(&dir.join("src"), 2) {
                add("src", RootKind::Source, "package.json");
            }
            // Served at `/` by Vite, Next and Create React App: `href="/logo.svg"` resolves here.
            add("public", RootKind::Resources, "package.json");
            for t in ["test", "tests", "__tests__"] {
                add(t, RootKind::Test, "package.json");
            }
        }
        add("node_modules", RootKind::Excluded, "package.json");
    }
}

/// `autoload.psr-4` folders as Source roots and `autoload-dev.psr-4` ones as Test roots, relative to
/// the `composer.json` folder; paths that leave it or point into `vendor/` are left out.
fn composer_roots(text: &str) -> Vec<(String, RootKind)> {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(text) else { return Vec::new() };
    let mut out = Vec::new();
    for (section, kind) in [("autoload", RootKind::Source), ("autoload-dev", RootKind::Test)] {
        let Some(map) = json.get(section).and_then(|a| a.get("psr-4")).and_then(|m| m.as_object()) else { continue };
        for value in map.values() {
            let paths: Vec<&str> = match value {
                serde_json::Value::String(p) => vec![p.as_str()],
                serde_json::Value::Array(a) => a.iter().filter_map(|p| p.as_str()).collect(),
                _ => Vec::new(),
            };
            for path in paths {
                let parts: Vec<&str> = path.split(['/', '\\']).filter(|c| !c.is_empty() && *c != ".").collect();
                if path.starts_with(['/', '\\'])
                    || parts.iter().any(|c| *c == ".." || c.contains(':'))
                    || parts.first() == Some(&"vendor")
                {
                    continue;
                }
                let sub = parts.join("/");
                if !out.iter().any(|(p, _)| *p == sub) {
                    out.push((sub, kind));
                }
            }
        }
    }
    out
}

/// Gradle's conventional `src/<set>/<lang>` folders that exist: `(set, lang)`.
fn source_sets(dir: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Ok(sets) = std::fs::read_dir(dir.join("src")) else { return out };
    let mut sets: Vec<_> = sets.flatten().filter(|e| e.path().is_dir()).collect();
    sets.sort_by_key(|e| e.file_name());
    for set in sets {
        let set_name = set.file_name().to_string_lossy().into_owned();
        for sub in JVM_LANGS.iter().chain(&["resources"]) {
            if set.path().join(sub).is_dir() {
                out.push((set_name.clone(), (*sub).to_owned()));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tree(paths: &[&str]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for p in paths {
            let path = dir.path().join(p);
            if p.ends_with('/') {
                fs::create_dir_all(&path).unwrap();
            } else {
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(&path, "").unwrap();
            }
        }
        dir
    }

    fn summary(roots: &[SourceFolder]) -> Vec<String> {
        roots.iter().map(|r| format!("{}={:?}@{}", r.path, r.kind, r.detected_from.as_deref().unwrap_or(""))).collect()
    }

    #[test]
    fn unity_roots_exclude_future_caches_and_do_not_scan_assets_as_modules() {
        let dir = tree(&[
            "Assets/Scripts/Player.cs",
            "Assets/Plugins/Tool/package.json",
            "ProjectSettings/ProjectVersion.txt",
            "Packages/manifest.json",
            "Library/PackageCache/tool/Cargo.toml",
        ]);
        let roots = detect(dir.path());
        assert!(roots.iter().any(|r| r.path == "Assets" && r.kind == RootKind::Source));
        assert!(roots.iter().any(|r| r.path == "Packages" && r.kind == RootKind::Source));
        assert!(!roots.iter().any(|r| r.path.starts_with("Assets/") || r.path.starts_with("Library/")));
        let effective = super::super::ProjectRoots::compute(roots, &Default::default());
        for name in crate::unity::GENERATED_DIRS {
            assert!(effective.excluded_globs().contains(&format!("/{name}")));
        }
        for path in ["Assets", "Packages", "ProjectSettings", crate::unity::VERSION_FILE] {
            assert!(affects_roots(Path::new(path)));
        }
    }

    #[test]
    fn unreal_build_output_is_excluded_and_logs_stay_searchable() {
        let dir = tree(&[
            "game/Arts.uproject",
            "game/Source/Arts/Arts.cpp",
            "game/Content/Python/Cargo.toml",
            "game/Plugins/Tools/Brush/Brush.uplugin",
            "game/Plugins/Tools/Brush/Intermediate/Build/package.json",
            "game/Tools/cli/Cargo.toml",
            "game/Tools/cli/src/main.rs",
            "Binaries/tool.cs",
        ]);
        let roots = super::super::ProjectRoots::compute(detect(dir.path()), &Default::default());
        let globs = roots.excluded_globs();
        for path in crate::unreal::EXCLUDED_DIRS {
            assert!(globs.contains(&format!("/game/{path}")), "{path}: {globs:?}");
        }
        for path in ["Binaries", "Intermediate"] {
            assert!(globs.contains(&format!("/game/Plugins/Tools/Brush/{path}")), "{path}: {globs:?}");
        }
        assert!(!globs.contains(&"/Binaries".to_owned()) && !globs.contains(&"/game/Saved".to_owned()));
        assert!(roots.roots.iter().any(|r| r.path == "game/Tools/cli/src" && r.kind == RootKind::Source));
        assert!(!roots.roots.iter().any(|r| r.path.starts_with("game/Content")));
        for path in ["game/Arts.uproject", "game/Plugins/Tools/Brush/Brush.uplugin"] {
            assert!(affects_roots(Path::new(path)));
        }
    }

    #[test]
    fn nested_unity_roots_are_anchored_without_excluding_other_projects() {
        let dir = tree(&[
            "game/Assets/Scripts/Player.cs",
            "game/ProjectSettings/ProjectVersion.txt",
            "server/Cargo.toml",
            "server/src/main.rs",
            "Library/Source.cs",
        ]);
        let roots = super::super::ProjectRoots::compute(detect(dir.path()), &Default::default());
        assert!(roots.excluded_globs().contains(&"/game/Library".to_owned()));
        assert!(!roots.excluded_globs().contains(&"/Library".to_owned()));
        assert!(roots.roots.iter().any(|r| r.path == "server/src" && r.kind == RootKind::Source));
    }

    #[test]
    fn composer_psr4_folders_are_source_and_test_roots() {
        let dir = tree(&[
            "app/",
            "database/factories/",
            "database/seeders/",
            "lib/",
            "tests/",
            "vendor/acme/src/",
            "package.json",
        ]);
        fs::write(
            dir.path().join("composer.json"),
            r#"{
                "autoload": { "psr-4": {
                    "App\\": "app/",
                    "Database\\Factories\\": "database/factories/",
                    "Database\\Seeders\\": ["database/seeders/", "lib", "missing/"],
                    "Vendored\\": "vendor/acme/src/",
                    "Outside\\": "../elsewhere/"
                } },
                "autoload-dev": { "psr-4": { "Tests\\": "tests/" } }
            }"#,
        )
        .unwrap();
        let mut roots = summary(&detect(dir.path()));
        roots.sort();
        assert_eq!(
            roots,
            [
                "app=Source@composer.json",
                "database/factories=Source@composer.json",
                "database/seeders=Source@composer.json",
                "lib=Source@composer.json",
                "tests=Test@composer.json",
            ]
        );
        assert!(affects_roots(Path::new("composer.json")));
        assert!(composer_roots("not json").is_empty());
    }

    #[test]
    fn maven_conventional_roots_and_target() {
        let dir = tree(&[
            "pom.xml",
            "src/main/java/com/acme/App.java",
            "src/main/resources/app.yml",
            "src/test/java/com/acme/AppTest.java",
            "src/test/resources/",
            "target/classes/",
        ]);
        assert_eq!(
            summary(&detect(dir.path())),
            vec![
                "src/main/java=Source@pom.xml",
                "src/main/resources=Resources@pom.xml",
                "src/test/java=Test@pom.xml",
                "src/test/resources=TestResources@pom.xml",
                "target=Excluded@pom.xml",
            ]
        );
    }

    #[test]
    fn maven_multi_module_and_custom_source_directory() {
        let dir = tree(&["pom.xml", "core/src/main/kotlin/", "core/target/", "app/gen/", "app/src/test/java/"]);
        fs::write(
            dir.path().join("app/pom.xml"),
            "<project><build><sourceDirectory>${project.basedir}/gen</sourceDirectory></build></project>",
        )
        .unwrap();
        fs::write(dir.path().join("core/pom.xml"), "<project/>").unwrap();
        assert_eq!(
            summary(&detect(dir.path())),
            vec![
                "app/gen=Source@app/pom.xml",
                "app/src/test/java=Test@app/pom.xml",
                "core/src/main/kotlin=Source@core/pom.xml",
                "core/target=Excluded@core/pom.xml",
            ]
        );
    }

    #[test]
    fn gradle_source_sets_including_custom_and_multiplatform() {
        let dir = tree(&[
            "settings.gradle.kts",
            "build.gradle.kts",
            "src/main/kotlin/",
            "src/main/resources/",
            "src/integrationTest/kotlin/",
            "src/commonTest/kotlin/",
            "src/test/resources/",
            "build/",
            "lib/build.gradle",
            "lib/src/main/java/",
        ]);
        assert_eq!(
            summary(&detect(dir.path())),
            vec![
                "build=Excluded@build.gradle.kts",
                "lib/src/main/java=Source@lib/build.gradle",
                "src/commonTest/kotlin=Test@build.gradle.kts",
                "src/integrationTest/kotlin=Test@build.gradle.kts",
                "src/main/kotlin=Source@build.gradle.kts",
                "src/main/resources=Resources@build.gradle.kts",
                "src/test/resources=TestResources@build.gradle.kts",
            ]
        );
    }

    #[test]
    fn modules_grouped_in_src_below_a_root_package_json() {
        let dir = tree(&[
            "package.json",
            "src/.editorconfig",
            "src/api/build.gradle.kts",
            "src/api/src/main/java/",
            "src/api/src/test/java/",
            "src/web/package.json",
            "src/web/src/main.ts",
            "src/web/node_modules/",
        ]);
        assert_eq!(
            summary(&detect(dir.path())),
            vec![
                "src/api/src/main/java=Source@src/api/build.gradle.kts",
                "src/api/src/test/java=Test@src/api/build.gradle.kts",
                "src/web/node_modules=Excluded@src/web/package.json",
                "src/web/src=Source@src/web/package.json",
            ]
        );
        let dir = tree(&["package.json", "src/services/mail/pom.xml", "src/services/mail/src/main/java/"]);
        assert_eq!(
            summary(&detect(dir.path())),
            vec!["src/services/mail/src/main/java=Source@src/services/mail/pom.xml"]
        );
        // Sources next to a folder with its own `package.json` (an ES module entry point).
        let dir = tree(&["package.json", "src/index.ts", "src/button/package.json"]);
        assert_eq!(summary(&detect(dir.path())), vec!["src=Source@package.json"]);
    }

    #[test]
    fn cargo_go_python_and_node() {
        let dir = tree(&[
            "Cargo.toml",
            "src/lib.rs",
            "tests/it.rs",
            "benches/b.rs",
            "examples/e.rs",
            "target/",
            "svc/go.mod",
            "py/pyproject.toml",
            "py/src/pkg/__init__.py",
            "py/tests/test_a.py",
            "py/.venv/",
            "flat/requirements.txt",
            "flat/tests/",
            "web/package.json",
            "web/src/",
            "web/public/",
            "web/__tests__/",
            "web/node_modules/x/package.json",
            "web/dist/",
        ]);
        assert_eq!(
            summary(&detect(dir.path())),
            vec![
                "benches=Test@Cargo.toml",
                "examples=Source@Cargo.toml",
                "flat=Source@flat/requirements.txt",
                "flat/tests=Test@flat/requirements.txt",
                "py/.venv=Excluded@py/pyproject.toml",
                "py/src=Source@py/pyproject.toml",
                "py/tests=Test@py/pyproject.toml",
                "src=Source@Cargo.toml",
                "svc=Source@svc/go.mod",
                "target=Excluded@Cargo.toml",
                "tests=Test@Cargo.toml",
                "web/__tests__=Test@web/package.json",
                "web/node_modules=Excluded@web/package.json",
                "web/public=Resources@web/package.json",
                "web/src=Source@web/package.json",
            ]
        );
    }

    #[test]
    fn build_and_dist_are_not_excluded_by_name_for_node_and_python() {
        // `build` here holds the repository's own tools: only a build tool's reported output is excluded.
        let dir = tree(&[
            "package.json",
            "pnpm-workspace.yaml",
            "pyproject.toml",
            "build/tool.py",
            "dist/",
            "node_modules/",
            ".venv/",
            "__pycache__/",
            "web/package.json",
            "web/build/",
            "web/dist/",
            "py/setup.py",
            "py/build/",
            "py/dist/",
            "env/pyproject.toml",
            "env/build/pyvenv.cfg",
        ]);
        let found = summary(&detect(dir.path()));
        let excluded: Vec<&str> = found.iter().map(String::as_str).filter(|s| s.contains("=Excluded@")).collect();
        assert_eq!(
            excluded,
            vec![
                ".venv=Excluded@pyproject.toml",
                "__pycache__=Excluded@pyproject.toml",
                // A virtual environment stays excluded whatever its name.
                "env/build=Excluded@env/build/pyvenv.cfg",
                "node_modules=Excluded@package.json",
            ]
        );
    }

    #[test]
    fn python_caches_and_egg_info_are_excluded_without_hiding_business_directories() {
        let dir = tree(&[
            "pyproject.toml",
            "src/app/__init__.py",
            "tests/test_app.py",
            "build/tool.py",
            "dist/keep.py",
            ".ruff_cache/0.14.14/cache.db",
            ".pytest_cache/v/cache/nodeids",
            ".mypy_cache/3.12/x.json",
            ".pyre/x",
            ".pytype/x",
            ".tox/x",
            ".nox/x",
            ".hypothesis/x",
            ".ipynb_checkpoints/x.ipynb",
            "pkg.egg-info/PKG-INFO",
            "pkg.egg-info/pyproject.toml",
        ]);
        let found = summary(&detect(dir.path()));
        assert_eq!(
            found,
            vec![
                ".hypothesis=Excluded@pyproject.toml",
                ".ipynb_checkpoints=Excluded@pyproject.toml",
                ".mypy_cache=Excluded@pyproject.toml",
                ".nox=Excluded@pyproject.toml",
                ".pyre=Excluded@pyproject.toml",
                ".pytest_cache=Excluded@pyproject.toml",
                ".pytype=Excluded@pyproject.toml",
                ".ruff_cache=Excluded@pyproject.toml",
                ".tox=Excluded@pyproject.toml",
                "pkg.egg-info=Excluded@pyproject.toml",
                "src=Source@pyproject.toml",
                "tests=Test@pyproject.toml",
            ]
        );
        let walk = |excludes: &[String]| {
            let files = std::sync::Mutex::new(Vec::new());
            ide_vfs::walk_files(dir.path(), excludes, |path| {
                files.lock().unwrap().push(path.strip_prefix(dir.path()).unwrap().to_owned());
            });
            let mut files = files.into_inner().unwrap();
            files.sort();
            files
        };
        let before = walk(&[]);
        assert_eq!(before.len(), 16);
        let roots = super::super::ProjectRoots::compute(detect(dir.path()), &Default::default());
        let globs = roots.excluded_globs();
        for glob in [
            "/.ruff_cache",
            "/.pytest_cache",
            "/.mypy_cache",
            "/.pyre",
            "/.pytype",
            "/.tox",
            "/.nox",
            "/.hypothesis",
            "/.ipynb_checkpoints",
            "/pkg.egg-info",
        ] {
            assert!(globs.contains(&glob.to_owned()), "{glob}: {globs:?}");
        }
        for glob in ["/build", "/dist"] {
            assert!(!globs.contains(&glob.to_owned()), "{glob}: {globs:?}");
        }
        let after = walk(&globs);
        let after: Vec<String> = after.iter().map(|p| p.to_string_lossy().replace('\\', "/")).collect();
        assert_eq!(after.len(), 5);
        for kept in ["build/tool.py", "dist/keep.py", "pyproject.toml", "src/app/__init__.py", "tests/test_app.py"] {
            assert!(after.iter().any(|path| path.as_str() == kept), "{kept}: {after:?}");
        }
    }

    #[test]
    fn openidea_state_is_not_a_detected_root() {
        let dir = tree(&[
            "Cargo.toml",
            "src/main.rs",
            ".openidea/settings.toml",
            ".openidea/shelf/patch.diff",
            "member/Cargo.toml",
            "member/src/lib.rs",
            "member/.openidea/settings.toml",
        ]);
        assert_eq!(summary(&detect(dir.path())), vec!["member/src=Source@member/Cargo.toml", "src=Source@Cargo.toml"]);
        assert!(!affects_roots(Path::new(".openidea/settings.toml")));
        assert!(!affects_roots(Path::new("member/.openidea/settings.toml")));
    }

    #[test]
    fn egg_info_metadata_is_not_walked_as_a_nested_module() {
        let dir = tree(&["pkg.egg-info/PKG-INFO", "pkg.egg-info/pyproject.toml", "pkg.egg-info/setup.py"]);
        assert!(detect(dir.path()).is_empty());
    }

    #[test]
    fn virtual_environments_are_excluded_whatever_their_name() {
        // A package in the environment's site-packages has build files of its own; as a
        // source root it would be put on PYTHONPATH and shadow the standard library.
        let dir = tree(&[
            "requirements.txt",
            "app.py",
            "code10/pyvenv.cfg",
            "code10/Lib/site-packages/pkg/pyproject.toml",
            "code10/Lib/site-packages/pkg/io/__init__.py",
            "envs/conda/conda-meta/",
            "envs/conda/lib/pkg/setup.py",
            "svc/pyproject.toml",
            "svc/env/pyvenv.cfg",
            "svc/env/lib/python3.12/site-packages/dep/setup.py",
        ]);
        assert_eq!(
            summary(&detect(dir.path())),
            vec![
                "=Source@requirements.txt",
                "code10=Excluded@code10/pyvenv.cfg",
                "envs/conda=Excluded@envs/conda/conda-meta",
                "svc=Source@svc/pyproject.toml",
                "svc/env=Excluded@svc/env/pyvenv.cfg",
            ]
        );
        assert!(affects_roots(Path::new("code10/pyvenv.cfg")));
    }

    #[test]
    fn marked_environments_are_detected_before_name_based_walk_skips() {
        let dir = tree(&[
            ".venv/pyvenv.cfg",
            ".venv/Lib/site-packages/pkg/setup.py",
            ".conda/conda-meta/history",
            "venv/pyvenv.cfg",
            "nested/.custom/pyvenv.cfg",
            "nested/.custom/lib/pkg/pyproject.toml",
            "build/business.go",
            "bin/business.go",
            "env/business.go",
            "dist/business.go",
            ".ordinary/setup.py",
        ]);
        assert_eq!(
            summary(&detect(dir.path())),
            vec![
                ".conda=Excluded@.conda/conda-meta",
                ".venv=Excluded@.venv/pyvenv.cfg",
                "nested/.custom=Excluded@nested/.custom/pyvenv.cfg",
                "venv=Excluded@venv/pyvenv.cfg",
            ]
        );
    }

    #[test]
    fn the_project_folder_itself_is_not_an_excluded_environment() {
        let dir = tree(&["pyvenv.cfg", "requirements.txt", "pkg/pyvenv.cfg", "pkg/lib/setup.py"]);
        assert_eq!(summary(&detect(dir.path())), vec!["=Source@requirements.txt", "pkg=Excluded@pkg/pyvenv.cfg"]);
    }

    #[test]
    fn marked_environment_detection_preserves_source_roots_and_user_overrides() {
        let dir = tree(&["Cargo.toml", "src/pyvenv.cfg", ".venv/pyvenv.cfg", ".conda/conda-meta/history"]);
        let detected = detect(dir.path());
        assert!(detected.iter().any(|r| r.path == ".venv" && r.kind == RootKind::Excluded));
        assert!(detected.iter().any(|r| r.path == "src" && r.kind == RootKind::Source));
        let settings = ide_core::settings::ProjectStructureSettings {
            source_roots: vec![".venv".into()],
            unmarked: vec![".conda".into()],
            ..Default::default()
        };
        let effective = super::super::ProjectRoots::compute(detected, &settings);
        assert!(effective.excluded_globs().is_empty());
        assert_eq!(effective.root_for(".venv/app.py").unwrap().kind, RootKind::Source);
    }

    #[test]
    fn environment_markers_require_the_expected_file_type_and_respect_walk_boundaries() {
        let dir = tree(&[
            "pyvenv.cfg",
            "app.py",
            ".not_venv/pyvenv.cfg/",
            ".not_conda/conda-meta",
            ".hidden/nested/pyvenv.cfg",
            "a/b/c/d/e/f/g/pyvenv.cfg",
            "at/b/c/d/e/f/pyvenv.cfg",
        ]);
        // An environment opened as the project remains browsable. Hidden parents and
        // the existing depth budget are not traversed to discover more environments.
        assert_eq!(summary(&detect(dir.path())), vec!["at/b/c/d/e/f=Excluded@at/b/c/d/e/f/pyvenv.cfg"]);
    }

    #[test]
    fn detected_environment_roots_prune_vfs_walk_without_hiding_business_directories() {
        let dir = tree(&[
            ".venv/pyvenv.cfg",
            ".venv/Lib/site-packages/pkg/setup.py",
            "internal/build/build.go",
            "env/business.go",
            "bin/business.go",
            "dist/business.go",
            "service/go.mod",
        ]);
        for i in 0..128 {
            fs::write(dir.path().join(format!(".venv/Lib/site-packages/pkg/dep{i}.py")), "").unwrap();
        }
        let walk = |excludes: &[String]| {
            let files = std::sync::Mutex::new(Vec::new());
            ide_vfs::walk_files(dir.path(), excludes, |path| {
                files.lock().unwrap().push(path.strip_prefix(dir.path()).unwrap().to_owned());
            });
            let mut files = files.into_inner().unwrap();
            files.sort();
            files
        };
        let before = walk(&[]);
        let roots = super::super::ProjectRoots::compute(detect(dir.path()), &Default::default());
        let after = walk(&roots.excluded_globs());
        assert_eq!(before.len(), 135);
        assert_eq!(after.len(), 5);
        assert_eq!(after, before.into_iter().filter(|p| !p.starts_with(".venv")).collect::<Vec<_>>());
        assert_eq!(roots.root_for("service/go.mod").unwrap().kind, RootKind::Source);
    }

    #[test]
    fn first_ecosystem_wins_for_a_shared_folder() {
        // A Gradle build with a frontend: `build` stays Gradle's, `src` is not a Node root.
        let dir =
            tree(&["build.gradle", "package.json", "src/main/java/", "src/test/java/", "build/", "node_modules/"]);
        assert_eq!(
            summary(&detect(dir.path())),
            vec![
                "build=Excluded@build.gradle",
                "node_modules=Excluded@package.json",
                "src/main/java=Source@build.gradle",
                "src/test/java=Test@build.gradle",
            ]
        );
    }

    #[test]
    fn plain_folders_have_no_roots() {
        let dir = tree(&["src/a.txt", "test/", "build/"]);
        assert!(detect(dir.path()).is_empty());
    }

    #[test]
    fn root_affecting_paths() {
        for p in [
            "pom.xml",
            "a/build.gradle.kts",
            "src",
            "core/src/integrationTest",
            "x/src/main",
            "target",
            "web/package.json",
            ".ruff_cache",
            ".pytest_cache",
            ".mypy_cache",
            ".pyre",
            ".pytype",
            ".tox",
            ".nox",
            ".hypothesis",
            ".ipynb_checkpoints",
            "src/.ruff_cache",
            "pkg.egg-info",
            "py/pkg.egg-info",
        ] {
            assert!(affects_roots(Path::new(p)), "{p}");
        }
        for p in [
            "src/main/java/A.java",
            "README.md",
            "docs/guide",
            "src/lib.rs",
            "web/src/index.ts",
            "notes/cache.txt",
            "egg-info/PKG-INFO",
            "pkg_info.txt",
            "docs/.pytest_cache_notes",
            ".ruff_cache/0.14.14/cache.db",
            ".pytest_cache/v/cache/nodeids",
            "pkg.egg-info/PKG-INFO",
            ".openidea/settings.toml",
            "my.openidea/settings.toml",
        ] {
            assert!(!affects_roots(Path::new(p)), "{p}");
        }
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(out.status.success(), "git {:?}: {}", args, String::from_utf8_lossy(&out.stderr));
    }

    fn init_cargo_repo(dir: &Path) {
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("Cargo.toml"), "[package]\nname = \"app\"\nversion = \"0.1.0\"\n").unwrap();
        fs::write(dir.join("src/lib.rs"), "pub fn answer() -> i32 { 42 }\n").unwrap();
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["config", "user.name", "Test"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        git(dir, &["add", "."]);
        git(dir, &["commit", "-qm", "initial"]);
    }

    #[test]
    fn linked_worktrees_of_the_project_repo_below_root_are_excluded_without_affecting_other_repos() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let workspace = base.join("workspace");
        let app = workspace.join("app");
        init_cargo_repo(&app);

        // External repo whose linked worktree is placed inside `app`.
        let external = base.join("external");
        init_cargo_repo(&external);

        // Worktrees of `app` below `app` (custom path, hidden path, agent path) plus a sibling worktree.
        let manual_wt = app.join("some/folder");
        let hidden_wt = app.join(".wt/topic");
        let claude_wt = app.join(".claude/worktrees/fix-1");
        let sibling_wt = workspace.join("app-feature");
        let external_wt = app.join("external-wt");
        git(&app, &["worktree", "add", "-qb", "manual", manual_wt.to_str().unwrap()]);
        git(&app, &["worktree", "add", "-qb", "topic", hidden_wt.to_str().unwrap()]);
        git(&app, &["worktree", "add", "-qb", "fix-1", claude_wt.to_str().unwrap()]);
        git(&app, &["worktree", "add", "-qb", "sibling", sibling_wt.to_str().unwrap()]);
        git(&external, &["worktree", "add", "-qb", "ext", external_wt.to_str().unwrap()]);

        // A Git submodule has a `.git` file without `commondir`/`gitdir` and stays included.
        let submod = app.join("submod");
        fs::create_dir_all(submod.join("src")).unwrap();
        fs::create_dir_all(app.join(".git/modules/submod")).unwrap();
        fs::write(submod.join(".git"), "gitdir: ../.git/modules/submod\n").unwrap();
        fs::write(submod.join("Cargo.toml"), "[package]\nname = \"sub\"\nversion = \"0.1.0\"\n").unwrap();

        // Opening `app`: only linked worktrees of `app`'s repository placed below `app` are excluded;
        // worktrees of a different repository (`external-wt`) and submodules stay indexed.
        let detected = detect(&app);
        assert_eq!(
            summary(&detected),
            vec![
                ".claude/worktrees/fix-1=Excluded@.claude/worktrees/fix-1/.git",
                ".wt/topic=Excluded@.wt/topic/.git",
                "external-wt/src=Source@external-wt/Cargo.toml",
                "some/folder=Excluded@some/folder/.git",
                "src=Source@Cargo.toml",
                "submod/src=Source@submod/Cargo.toml",
            ]
        );
        assert_eq!(detected.iter().filter(|r| r.is_detected_worktree()).count(), 3);

        // Opening a parent folder outside any repository keeps both `app` and top-level sibling
        // `app-feature`, while excluding linked worktrees placed inside `app` itself or in a
        // worktree container subfolder (such as `copilot-worktrees/<name>`).
        let container_wt = workspace.join("copilot-worktrees/app-branch");
        git(&app, &["worktree", "add", "-qb", "container-branch", container_wt.to_str().unwrap()]);
        assert_eq!(
            summary(&detect(&workspace)),
            vec![
                "app-feature/src=Source@app-feature/Cargo.toml",
                "app/.claude/worktrees/fix-1=Excluded@app/.claude/worktrees/fix-1/.git",
                "app/.wt/topic=Excluded@app/.wt/topic/.git",
                "app/external-wt/src=Source@app/external-wt/Cargo.toml",
                "app/some/folder=Excluded@app/some/folder/.git",
                "app/src=Source@app/Cargo.toml",
                "app/submod/src=Source@app/submod/Cargo.toml",
                "copilot-worktrees/app-branch=Excluded@copilot-worktrees/app-branch/.git",
            ]
        );

        // Opening a linked worktree directly as the project root never excludes the root itself,
        // while another linked worktree of the same repository placed below it is excluded.
        let nested_in_wt = sibling_wt.join("nested-wt");
        git(&sibling_wt, &["worktree", "add", "-qb", "nested-in-wt", nested_in_wt.to_str().unwrap()]);
        assert_eq!(summary(&detect(&sibling_wt)), vec!["nested-wt=Excluded@nested-wt/.git", "src=Source@Cargo.toml"]);
    }
}
