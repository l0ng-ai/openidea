//! Package-aligned sources for fwcd's path-based class resolver. Never write into a project.
use ide_core::{IdeError, IdeResult};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

pub const ADAPTER: &str = "kotlin-debug-adapter";

/// fwcd's adapter or kotlin-lsp's: both debug a JVM the IDE starts, through the JDWP link.
pub fn is_kotlin(adapter: &str) -> bool {
    adapter == ADAPTER || adapter == crate::kotlin_lsp::ADAPTER
}

/// fwcd's adapter resumes the VM while constructing its debuggee, before its breakpoint hooks
/// exist, so only its link holds resumes back until the attach is done.
pub(crate) fn link_options(adapter: &str) -> ide_jdwp::LinkOptions {
    ide_jdwp::LinkOptions { hold_resumes: adapter == ADAPTER }
}

pub struct SourceMirror {
    dir: tempfile::TempDir,
    paths: HashMap<PathBuf, PathBuf>,
    /// Client source paths by [`path_key`] of their mirror path, and mirror paths by key of
    /// the client path. The adapter reports Windows paths in another spelling (forward
    /// slashes, no verbatim prefix, any case) than the paths the mirror was built from.
    client_paths: HashMap<String, PathBuf>,
    adapter_paths: HashMap<String, PathBuf>,
    copies: Vec<(PathBuf, PathBuf)>,
    /// Folders scanned for sources, and whether each one's subfolders are source sets
    /// (`<module>/src`) rather than it being one source root (a variant's `src/free/kotlin`).
    source_dirs: Vec<(PathBuf, bool)>,
    roots: HashMap<PathBuf, usize>,
}

impl SourceMirror {
    pub fn create(project: &Path) -> IdeResult<Self> {
        let source_dir = if project.join("src").is_dir() { project.join("src") } else { project.to_owned() };
        Self::with_dirs(project, vec![(source_dir, true)])
    }

    /// Mirrors only `dirs`, each one a source root: an Android variant's source folders, so the
    /// other flavors' copies of a class stay out and library modules' sources come in. With none of
    /// them on disk, mirrors the project as [`Self::create`] does rather than nothing.
    pub fn for_source_roots(project: &Path, dirs: &[PathBuf]) -> IdeResult<Self> {
        let dirs: Vec<(PathBuf, bool)> = dirs.iter().filter(|d| d.is_dir()).map(|d| (d.clone(), false)).collect();
        if dirs.is_empty() {
            return Self::create(project);
        }
        Self::with_dirs(project, dirs)
    }

    fn with_dirs(project: &Path, source_dirs: Vec<(PathBuf, bool)>) -> IdeResult<Self> {
        let base = fs::canonicalize(std::env::temp_dir())?;
        // Check before creating anything, including when TMPDIR points into a project.
        if base.starts_with(fs::canonicalize(project)?) {
            return Err(IdeError::invalid("Kotlin source mirror must be outside the project"));
        }
        let dir = tempfile::Builder::new().prefix("openidea-kotlin-").tempdir_in(base)?;
        let mut mirror = Self {
            dir,
            paths: HashMap::new(),
            client_paths: HashMap::new(),
            adapter_paths: HashMap::new(),
            copies: Vec::new(),
            source_dirs,
            roots: HashMap::new(),
        };
        mirror.scan_all()?;
        Ok(mirror)
    }

    fn scan_all(&mut self) -> IdeResult<()> {
        for (dir, _) in self.source_dirs.clone() {
            self.scan(&dir)?;
        }
        Ok(())
    }

    pub fn root(&self) -> &Path {
        self.dir.path()
    }

    fn scan(&mut self, dir: &Path) -> IdeResult<()> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_dir() {
                if !matches!(
                    entry.file_name().to_str(),
                    Some(".git" | ".gradle" | "build" | "target" | "node_modules" | ".idea" | ".openidea")
                ) {
                    self.scan(&path)?;
                }
            } else if matches!(path.extension().and_then(|s| s.to_str()), Some("kt" | "java")) {
                self.add(&path)?;
            }
        }
        Ok(())
    }

    fn add(&mut self, real: &Path) -> IdeResult<()> {
        if self.paths.contains_key(real) {
            return Ok(());
        }
        let Ok(text) = fs::read_to_string(real) else {
            tracing::debug!("Kotlin debug mirror: skipping unreadable {}", real.display());
            return Ok(());
        };
        let language = if real.extension().is_some_and(|e| e == "java") { "java" } else { "kotlin" };
        let source_set = match self.source_dirs.iter().find(|(d, _)| real.starts_with(d)) {
            Some((dir, true)) => {
                let first = real.strip_prefix(dir).ok().and_then(|r| r.components().next());
                dir.join(first.map(|c| c.as_os_str()).unwrap_or_default())
            }
            Some((dir, false)) => dir.clone(),
            None => PathBuf::new(),
        };
        let next_root = self.roots.len();
        let index = *self.roots.entry(source_set).or_insert(next_root);
        let mut mirror = self.root().join(format!("root{index}")).join("src/main").join(language);
        for part in package(&text).split('.').filter(|s| !s.is_empty()) {
            if part == ".." || part.contains(['/', '\\']) {
                tracing::debug!("Kotlin debug mirror: skipping {} (invalid package)", real.display());
                return Ok(());
            }
            mirror.push(part);
        }
        mirror.push(real.file_name().ok_or_else(|| IdeError::invalid("Source has no filename"))?);
        // Same package and file name in one source set (e.g. main and test of a module):
        // the first wins; breakpoints in the other stay unverified instead of failing the session.
        let mirror_key = path_key(&mirror);
        if self.client_paths.contains_key(&mirror_key) {
            tracing::debug!("Kotlin debug mirror: skipping ambiguous {}", real.display());
            return Ok(());
        }
        fs::create_dir_all(mirror.parent().unwrap())?;
        if link(real, &mirror).is_err() {
            fs::copy(real, &mirror)?;
            self.copies.push((real.to_owned(), mirror.clone()));
        }
        self.paths.insert(real.to_owned(), mirror.clone());
        self.adapter_paths.insert(path_key(real), mirror.clone());
        self.client_paths.insert(mirror_key, real.to_owned());
        Ok(())
    }

    pub fn adapter_path(&self, real: &Path) -> Option<PathBuf> {
        self.paths.get(real).cloned().or_else(|| self.adapter_paths.get(&path_key(real)).cloned())
    }
    pub fn client_path(&self, mirror: &Path) -> Option<PathBuf> {
        self.client_paths.get(&path_key(mirror)).cloned()
    }
    pub fn refresh(&mut self) -> IdeResult<()> {
        for (real, mirror) in &self.copies {
            if real.is_file() {
                fs::copy(real, mirror)?;
            }
        }
        self.scan_all()
    }
    pub fn translate(&self, value: &mut Value) {
        match value {
            Value::Object(obj) => {
                if let Some(path) = obj.get("path").and_then(Value::as_str).and_then(|p| self.client_path(Path::new(p)))
                {
                    obj.insert("path".into(), Value::String(path.to_string_lossy().into_owned()));
                }
                for child in obj.values_mut() {
                    self.translate(child);
                }
            }
            Value::Array(items) => {
                for child in items {
                    self.translate(child);
                }
            }
            _ => {}
        }
    }
}

/// How a path is compared between the IDE and a debug adapter: Windows paths ignore the
/// verbatim prefix, slash direction and case.
fn path_key(path: &Path) -> String {
    normalize_path_text(&path.to_string_lossy(), cfg!(windows))
}

fn normalize_path_text(text: &str, windows: bool) -> String {
    if !windows {
        return text.to_owned();
    }
    let mut path = text.replace('\\', "/");
    if let Some(rest) = path.strip_prefix("//?/") {
        path = match rest.get(..4) {
            Some("UNC/") | Some("unc/") => format!("//{}", &rest[4..]),
            _ => rest.to_owned(),
        };
    }
    path.to_lowercase()
}

#[cfg(unix)]
fn link(real: &Path, mirror: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(real, mirror)
}
#[cfg(windows)]
fn link(real: &Path, mirror: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_file(real, mirror)
}

// Remove comments before reading the package directive (including nested Kotlin block comments).
fn package(text: &str) -> String {
    let mut clean = String::new();
    let mut chars = text.chars().peekable();
    let mut depth = 0;
    while let Some(c) = chars.next() {
        if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            depth += 1;
            clean.push(' ');
        } else if depth > 0 && c == '*' && chars.peek() == Some(&'/') {
            chars.next();
            depth -= 1;
        } else if depth == 0 && c == '/' && chars.peek() == Some(&'/') {
            for c in chars.by_ref() {
                if c == '\n' {
                    clean.push('\n');
                    break;
                }
            }
        } else if depth == 0 {
            clean.push(c);
        }
    }
    clean
        .lines()
        .find_map(|line| {
            let rest = line.trim().strip_prefix("package")?;
            if !rest.starts_with(char::is_whitespace) {
                return None;
            }
            Some(rest.split(';').next().unwrap_or_default().trim().replace('`', ""))
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn external_mirror_round_trip_and_cleanup() {
        let project = tempfile::tempdir().unwrap();
        let real = project.path().join("Main.kt");
        fs::write(&real, "/* package wrong */\npackage org.example\nfun main() {}\n").unwrap();
        let mirror = SourceMirror::create(project.path()).unwrap();
        let path = mirror.adapter_path(&real).unwrap();
        assert!(!path.starts_with(project.path()));
        assert!(path.ends_with("src/main/kotlin/org/example/Main.kt"));
        assert_eq!(fs::read_to_string(&path).unwrap(), fs::read_to_string(&real).unwrap());
        let mut payload =
            serde_json::json!({"stackFrames": [{"source": {"path": path}, "line": 6}], "source": {"path": path}});
        mirror.translate(&mut payload);
        assert_eq!(payload["stackFrames"][0]["source"]["path"], real.to_string_lossy().as_ref());
        assert_eq!(payload["source"]["path"], real.to_string_lossy().as_ref());
        let root = mirror.root().to_owned();
        drop(mirror);
        assert!(!root.exists());
        assert!(real.exists());
    }
    #[test]
    fn copies_refresh_after_save() {
        let project = tempfile::tempdir().unwrap();
        let real = project.path().join("Main.java");
        fs::write(&real, "package example;\nclass Main {}\n").unwrap();
        let mut mirror = SourceMirror::create(project.path()).unwrap();
        let path = mirror.adapter_path(&real).unwrap();
        fs::remove_file(&path).unwrap();
        fs::copy(&real, &path).unwrap();
        mirror.copies.push((real.clone(), path.clone()));
        fs::write(&real, "package example;\nclass Main { int i; }\n").unwrap();
        mirror.refresh().unwrap();
        assert_eq!(fs::read(&path).unwrap(), fs::read(&real).unwrap());
    }
    #[test]
    fn source_roots_mirror_one_variant_and_its_libraries() {
        let project = tempfile::tempdir().unwrap();
        let file = |rel: &str, text: &str| {
            let p = project.path().join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, text).unwrap();
            p
        };
        let main = file("app/src/main/kotlin/com/x/Main.kt", "package com.x\nfun main() {}\n");
        let free = file("app/src/free/kotlin/com/x/Tier.kt", "package com.x\nobject Tier\n");
        let paid = file("app/src/paid/kotlin/com/x/Tier.kt", "package com.x\nobject Tier\n");
        let java = file("app/src/main/java/com/x/Util.java", "package com.x;\nclass Util {}\n");
        let lib = file("core/src/main/kotlin/com/x/core/Notes.kt", "package com.x.core\nobject Notes\n");
        let dirs: Vec<PathBuf> = [
            "app/src/main/kotlin",
            "app/src/main/java",
            "app/src/free/kotlin",
            "core/src/main/kotlin",
            "app/src/freeDebug/kotlin",
        ]
        .iter()
        .map(|d| project.path().join(d))
        .collect();
        let mirror = SourceMirror::for_source_roots(&project.path().join("app"), &dirs).unwrap();
        for real in [&main, &free, &java, &lib] {
            let path = mirror.adapter_path(real).unwrap_or_else(|| panic!("{real:?} mirrored"));
            assert_eq!(mirror.client_path(&path).as_ref(), Some(real));
        }
        assert!(mirror.adapter_path(&free).unwrap().ends_with("src/main/kotlin/com/x/Tier.kt"));
        assert_eq!(mirror.adapter_path(&paid), None, "another flavor's copy stays out");
        // No folder of the variant on disk: the project's sources rather than an empty mirror.
        let fallback =
            SourceMirror::for_source_roots(&project.path().join("app"), &[project.path().join("gone")]).unwrap();
        assert!(fallback.adapter_path(&main).is_some());
        // Each folder is its own root, so main's Kotlin and Java don't share one.
        assert_ne!(
            mirror.adapter_path(&main).unwrap().components().nth(mirror.root().components().count()),
            mirror.adapter_path(&java).unwrap().components().nth(mirror.root().components().count()),
        );
    }
    #[test]
    fn windows_path_matching_ignores_prefix_slashes_and_case() {
        let canonical =
            r"\\?\C:\Users\PC\AppData\Local\Temp\openidea-kotlin-1\root0\src\main\java\OrbitApplication.java";
        let reported = "C:/users/pc/appdata/local/temp/OPENIDEA-KOTLIN-1/root0/src/main/java/OrbitApplication.java";
        assert_eq!(normalize_path_text(canonical, true), normalize_path_text(reported, true));
        assert_ne!(normalize_path_text(canonical, false), normalize_path_text(reported, false));
        assert_eq!(normalize_path_text(r"\\?\UNC\server\share\Main.kt", true), "//server/share/main.kt");
    }
}
