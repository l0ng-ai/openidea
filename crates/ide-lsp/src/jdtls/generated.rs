//! Maven plugin output that jdtls never imports.
//!
//! `protobuf-maven-plugin` and the same kind of generator call
//! `MavenProject.addCompileSourceRoot` while the build runs. That list is not in the
//! POM, so m2e never adds the folders and the editor keeps reporting missing packages
//! after a successful Maven compile. Annotation-processor output (`annotations`,
//! `test-annotations`) is left out: jdtls compiles it itself, and adding it as a source
//! folder makes the processor emit the same file twice.

use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

const MAX_DEPTH: usize = 16;
const MAX_JAVA_FILES: usize = 4_000;
const MAX_PARENTS: usize = 8;

#[cfg(test)]
thread_local! {
    static MODULE_WALKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn note_module_walk() {
    MODULE_WALKS.with(|walks| walks.set(walks.get() + 1));
}

#[cfg(test)]
fn module_walks() -> usize {
    MODULE_WALKS.with(std::cell::Cell::get)
}

#[cfg(test)]
fn reset_module_walks() {
    MODULE_WALKS.with(|walks| walks.set(0));
}

#[derive(Clone)]
struct CachedModule {
    build: PathBuf,
}

#[derive(Clone)]
struct CachedModules {
    modules: Vec<CachedModule>,
    stamps: Vec<(PathBuf, Option<SystemTime>)>,
    dirs: Vec<(PathBuf, Option<SystemTime>)>,
}

fn module_cache() -> &'static Mutex<HashMap<PathBuf, CachedModules>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedModules>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn path_mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok().and_then(|meta| meta.modified().ok())
}

fn stamps_match(stamps: &[(PathBuf, Option<SystemTime>)]) -> bool {
    stamps.iter().all(|(path, stamp)| path_mtime(path) == *stamp)
}

/// Cached Maven modules for `root`. Empty results are reused only when `reuse_empty`
/// is set, so a later scan still notices a POM that appeared after a non-Maven walk.
/// Directory mtimes fingerprint the walked tree so a new or removed POM invalidates
/// the cache even when every previously recorded POM is unchanged.
fn cached_modules(root: &Path, reuse_empty: bool) -> Option<Vec<CachedModule>> {
    let cache = module_cache().lock();
    let cached = cache.get(root)?;
    if cached.modules.is_empty() {
        return reuse_empty.then(|| cached.modules.clone());
    }
    (stamps_match(&cached.stamps) && stamps_match(&cached.dirs)).then(|| cached.modules.clone())
}

fn modules_for(root: &Path, reuse_empty: bool) -> Vec<CachedModule> {
    if let Some(modules) = cached_modules(root, reuse_empty) {
        return modules;
    }
    let discovered = discover_modules(root);
    let modules = discovered.modules.clone();
    module_cache().lock().insert(root.to_path_buf(), discovered);
    modules
}

fn discover_modules(root: &Path) -> CachedModules {
    let mut dirs = Vec::new();
    let mut dir_stamps = Vec::new();
    collect_modules(root, 0, &mut dirs, &mut dir_stamps);
    let mut stamps = Vec::new();
    let mut seen = HashSet::new();
    let modules = dirs
        .into_iter()
        .map(|dir| {
            record_pom_chain(&dir, &mut stamps, &mut seen);
            CachedModule { build: build_dir(&dir) }
        })
        .collect();
    CachedModules { modules, stamps, dirs: dir_stamps }
}

fn record_pom_chain(module: &Path, stamps: &mut Vec<(PathBuf, Option<SystemTime>)>, seen: &mut HashSet<PathBuf>) {
    let mut pom = module.join("pom.xml");
    for _ in 0..MAX_PARENTS {
        if !seen.insert(pom.clone()) {
            break;
        }
        stamps.push((pom.clone(), path_mtime(&pom)));
        let Ok(text) = std::fs::read_to_string(&pom) else { break };
        let text = strip_comments(&text);
        let Some(parent) = parent_pom(pom.parent().unwrap_or(module), &text) else { break };
        pom = parent;
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct GeneratedRoot {
    pub path: PathBuf,
    pub test: bool,
}

pub(crate) struct GeneratedScan {
    pub maven: bool,
    pub roots: Vec<GeneratedRoot>,
}

/// Whether `path` is in (or is) an annotation-processor output folder:
/// `generated-sources/annotations` or `generated-test-sources/test-annotations`. jdtls
/// runs the processors itself and writes there; javac (a Maven build) writes the same
/// files, and jdtls must not take those as edits (#4128).
pub(crate) fn is_processor_output(path: &Path) -> bool {
    let parts: Vec<_> = path.components().map(|c| c.as_os_str()).collect();
    parts.windows(2).any(|w| {
        (w[0] == "generated-sources" && w[1] == "annotations")
            || (w[0] == "generated-test-sources" && w[1] == "test-annotations")
    })
}

/// Generated Java source folders under `root` (a reactor or one module).
pub(crate) fn scan(root: &Path) -> GeneratedScan {
    let modules = modules_for(root, false);
    let mut roots = Vec::new();
    for module in &modules {
        collect_tree(&module.build.join("generated-sources"), false, &mut roots);
        collect_tree(&module.build.join("generated-test-sources"), true, &mut roots);
    }
    roots.sort();
    roots.dedup();
    GeneratedScan { maven: !modules.is_empty(), roots }
}

/// Every generated Java file below the Maven build folders under `root` with its modification
/// time, annotation-processor output included; `None` outside a Maven project. Also whether
/// the listing stopped at the file limit.
pub(crate) fn java_files(root: &Path) -> Option<(Vec<(PathBuf, SystemTime)>, bool)> {
    let modules = modules_for(root, true);
    if modules.is_empty() {
        return None;
    }
    let mut files = Vec::new();
    for module in &modules {
        for tree in ["generated-sources", "generated-test-sources"] {
            walk_java(&module.build.join(tree), 0, true, &mut files);
        }
    }
    files.sort();
    files.dedup();
    let truncated = files.len() >= MAX_JAVA_FILES;
    let stamped = files
        .into_iter()
        .filter_map(|file| {
            let modified = std::fs::metadata(&file).and_then(|m| m.modified()).ok()?;
            Some((file, modified))
        })
        .collect();
    Some((stamped, truncated))
}

fn collect_modules(
    dir: &Path,
    depth: usize,
    modules: &mut Vec<PathBuf>,
    dir_stamps: &mut Vec<(PathBuf, Option<SystemTime>)>,
) {
    if depth > MAX_DEPTH {
        return;
    }
    #[cfg(test)]
    note_module_walk();
    dir_stamps.push((dir.to_path_buf(), path_mtime(dir)));
    let has_pom = dir.join("pom.xml").is_file();
    if has_pom {
        modules.push(dir.to_path_buf());
    }
    let build_name = has_pom.then(|| build_dir(dir)).and_then(|dir| dir.file_name().map(|name| name.to_os_string()));
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if !kind.is_dir() || kind.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let shown = name.to_string_lossy();
        if shown.starts_with('.') || shown == "node_modules" || shown == "target" {
            continue;
        }
        if has_pom && shown == "src" {
            continue;
        }
        if build_name.as_ref().is_some_and(|build| build == &name) {
            continue;
        }
        collect_modules(&entry.path(), depth + 1, modules, dir_stamps);
    }
}

fn collect_tree(tree: &Path, test: bool, roots: &mut Vec<GeneratedRoot>) {
    let mut files = Vec::new();
    walk_java(tree, 0, false, &mut files);
    let mut found = HashSet::new();
    for file in files {
        let Some(package) = package_name(&read_head(&file)) else { continue };
        let Some(root) = source_root(&file, &package) else { continue };
        if root.starts_with(tree) && found.insert(root.clone()) {
            roots.push(GeneratedRoot { path: root, test });
        }
    }
}

fn walk_java(dir: &Path, depth: usize, processor_output: bool, files: &mut Vec<PathBuf>) {
    if depth > MAX_DEPTH || files.len() >= MAX_JAVA_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if files.len() >= MAX_JAVA_FILES {
            return;
        }
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() {
            continue;
        }
        let path = entry.path();
        if kind.is_dir() {
            // The compiler's own output. jdtls already consumes it as annotation processing.
            if !processor_output
                && depth == 0
                && matches!(entry.file_name().to_str(), Some("annotations" | "test-annotations"))
            {
                continue;
            }
            walk_java(&path, depth + 1, processor_output, files);
        } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "java") {
            files.push(path);
        }
    }
}

fn read_head(path: &Path) -> String {
    let Ok(bytes) = std::fs::read(path) else { return String::new() };
    let head = &bytes[..bytes.len().min(4096)];
    String::from_utf8_lossy(head).into_owned()
}

/// The `package` declaration, ignoring comments that precede it.
fn package_name(text: &str) -> Option<String> {
    let mut rest = text;
    loop {
        let trimmed = rest.trim_start();
        if let Some(after) = trimmed.strip_prefix("//") {
            rest = after.split_once('\n').map(|(_, next)| next).unwrap_or("");
            continue;
        }
        if let Some(after) = trimmed.strip_prefix("/*") {
            rest = after.split_once("*/").map(|(_, next)| next).unwrap_or("");
            continue;
        }
        let after = trimmed.strip_prefix("package")?;
        if !after.starts_with(|c: char| c.is_whitespace()) {
            return None;
        }
        let after = after.trim_start();
        let end = after.find([';', '{', '\n', '\r', ' ', '\t', '/']).unwrap_or(after.len());
        let name = after[..end].trim();
        if name.is_empty() || !name.split('.').all(java_identifier) {
            return None;
        }
        return Some(name.to_owned());
    }
}

fn java_identifier(segment: &str) -> bool {
    let mut chars = segment.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

/// Directory that is the source root for `file` declaring `package`.
fn source_root(file: &Path, package: &str) -> Option<PathBuf> {
    let mut dir = file.parent()?.to_path_buf();
    for segment in package.split('.').rev() {
        if dir.file_name().and_then(|n| n.to_str()) != Some(segment) {
            return None;
        }
        dir.pop();
    }
    Some(dir)
}

fn build_dir(module: &Path) -> PathBuf {
    let mut pom = module.join("pom.xml");
    let mut seen = HashSet::new();
    for _ in 0..MAX_PARENTS {
        if !seen.insert(pom.clone()) {
            break;
        }
        let Ok(text) = std::fs::read_to_string(&pom) else { break };
        let text = strip_comments(&text);
        if let Some(raw) = own_build_directory(&text) {
            let rel = relative_build_dir(&raw).unwrap_or_else(|| "target".to_owned());
            return module.join(rel);
        }
        let Some(parent) = parent_pom(pom.parent().unwrap_or(module), &text) else { break };
        pom = parent;
    }
    module.join("target")
}

fn own_build_directory(pom: &str) -> Option<String> {
    let build = section(pom, "build")?;
    let own = plugins_removed(build);
    section(&own, "directory").map(str::to_owned)
}

fn parent_pom(dir: &Path, pom: &str) -> Option<PathBuf> {
    let parent = section(pom, "parent")?;
    let rel = match relative_path(parent) {
        Some(value) if value.trim().is_empty() => return None,
        Some(value) => value.trim(),
        None => "../pom.xml",
    };
    if rel.contains("${") || rel.starts_with(['/', '\\']) || rel.contains(':') {
        return None;
    }
    let path = dir.join(rel);
    path.is_file().then_some(path)
}

/// `<relativePath>` text, or `Some("")` for a self-closing `<relativePath/>` (no local parent).
fn relative_path(parent: &str) -> Option<&str> {
    if let Some(value) = section(parent, "relativePath") {
        return Some(value);
    }
    ["<relativePath/>", "<relativePath />"].iter().any(|tag| parent.contains(tag)).then_some("")
}

fn relative_build_dir(raw: &str) -> Option<String> {
    let mut value = raw.trim();
    for prefix in ["${project.basedir}", "${basedir}"] {
        if let Some(rest) = value.strip_prefix(prefix) {
            value = rest.trim_start_matches(['/', '\\']);
        }
    }
    if value.is_empty()
        || value.contains("${")
        || value.contains("..")
        || value.starts_with(['/', '\\'])
        || value.contains(':')
    {
        return None;
    }
    Some(value.replace('\\', "/"))
}

fn strip_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        rest = rest[start..].find("-->").map_or("", |end| &rest[start + end + 3..]);
    }
    out.push_str(rest);
    out
}

fn section<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&format!("</{tag}>"))?;
    Some(&text[start..start + end])
}

fn plugins_removed(build: &str) -> String {
    let mut text = build.to_owned();
    for tag in ["plugins", "pluginManagement"] {
        let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
        let mut kept = String::with_capacity(text.len());
        let mut rest = text.as_str();
        while let Some(start) = rest.find(&open) {
            kept.push_str(&rest[..start]);
            rest = rest[start..].find(&close).map_or("", |end| &rest[start + end + close.len()..]);
        }
        kept.push_str(rest);
        text = kept;
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_annotation_processor_output() {
        for (path, expected) in [
            ("/p/m/target/generated-sources/annotations/com/x/FooMappingImpl.java", true),
            ("/p/m/target/generated-sources/annotations", true),
            ("/p/m/build-out/generated-test-sources/test-annotations/com/x/T.java", true),
            ("/p/m/target/generated-sources/protobuf/java/com/x/Hello.java", false),
            ("/p/m/src/main/java/annotations/Foo.java", false),
            ("/p/m/target/classes/com/x/FooMappingImpl.class", false),
        ] {
            assert_eq!(is_processor_output(Path::new(path)), expected, "{path}");
        }
    }

    fn write(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn grpc(root: &Path) {
        write(root, "pom.xml", "<project><artifactId>app</artifactId></project>");
        write(
            root,
            "target/generated-sources/protobuf/java/com/example/hello/Hello.java",
            "package com.example.hello;\npublic class Hello {}",
        );
        write(
            root,
            "target/generated-sources/protobuf/grpc-java/com/example/hello/HelloGrpc.java",
            "/* generated */\npackage com.example.hello;\npublic class HelloGrpc {}",
        );
        write(
            root,
            "target/generated-sources/annotations/com/example/hello/HelloMapperImpl.java",
            "package com.example.hello;\nclass HelloMapperImpl {}",
        );
    }

    #[test]
    fn protobuf_and_grpc_roots_are_kept_and_annotation_output_is_not() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        grpc(root);
        let scan = scan(root);
        assert!(scan.maven);
        assert_eq!(
            scan.roots,
            vec![
                GeneratedRoot { path: root.join("target/generated-sources/protobuf/grpc-java"), test: false },
                GeneratedRoot { path: root.join("target/generated-sources/protobuf/java"), test: false },
            ]
        );
    }

    #[test]
    fn comments_before_the_package_and_test_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "pom.xml", "<project/>");
        write(
            root,
            "target/generated-test-sources/protobuf/java/com/example/hello/HelloTest.java",
            "// package ignored.nope;\n/* package also.nope; */\npackage com.example.hello;\nclass HelloTest {}",
        );
        write(
            root,
            "target/generated-test-sources/test-annotations/com/example/hello/Skip.java",
            "package com.example.hello;\nclass Skip {}",
        );
        write(
            root,
            "target/generated-sources/protobuf/java/com/example/Wrong.java",
            "package com.other;\nclass Wrong {}",
        );
        let scan = scan(root);
        assert_eq!(
            scan.roots,
            vec![GeneratedRoot { path: root.join("target/generated-test-sources/protobuf/java"), test: true }]
        );
    }

    #[test]
    fn custom_build_directory_ignores_plugin_configuration_and_inherits_from_the_parent() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><build><directory>out</directory></build><modules><module>app</module></modules></project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project>
                <parent><groupId>g</groupId><artifactId>p</artifactId><version>1</version></parent>
                <build>
                  <plugins><plugin><configuration><directory>nope</directory></configuration></plugin></plugins>
                  <directory>${project.basedir}/custom</directory>
                </build>
              </project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>p</artifactId><version>1</version></parent></project>",
        );
        write(
            root,
            "app/custom/generated-sources/protobuf/grpc-java/com/example/hello/HelloGrpc.java",
            "package com.example.hello;\nclass HelloGrpc {}",
        );
        write(
            root,
            "lib/out/generated-sources/protobuf/java/com/example/hello/Hello.java",
            "package com.example.hello;\nclass Hello {}",
        );
        write(
            root,
            "lib/target/generated-sources/protobuf/java/com/example/hello/Stale.java",
            "package com.example.hello;\nclass Stale {}",
        );
        let scan = scan(root);
        let paths: Vec<_> = scan.roots.iter().map(|r| r.path.clone()).collect();
        assert_eq!(
            paths,
            vec![
                root.join("app/custom/generated-sources/protobuf/grpc-java"),
                root.join("lib/out/generated-sources/protobuf/java"),
            ]
        );
    }

    #[test]
    fn an_empty_relative_path_does_not_inherit_the_parent_build_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "pom.xml", "<project><build><directory>out</directory></build></project>");
        write(
            root,
            "app/pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>p</artifactId><version>1</version><relativePath/></parent></project>",
        );
        write(
            root,
            "app/target/generated-sources/protobuf/java/com/example/hello/Hello.java",
            "package com.example.hello;\nclass Hello {}",
        );
        write(
            root,
            "app/out/generated-sources/protobuf/java/com/example/hello/Other.java",
            "package com.example.hello;\nclass Other {}",
        );
        let scan = scan(root);
        assert_eq!(
            scan.roots,
            vec![GeneratedRoot { path: root.join("app/target/generated-sources/protobuf/java"), test: false }]
        );
    }

    #[test]
    fn a_repeated_scan_does_not_walk_the_tree_when_poms_are_unchanged() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        grpc(root);
        for i in 0..40 {
            write(root, &format!("vendor/pkg{i}/nested/file.txt"), "x");
        }
        reset_module_walks();
        let first = scan(root);
        let after_first = module_walks();
        assert!(first.maven);
        assert_eq!(
            first.roots,
            vec![
                GeneratedRoot { path: root.join("target/generated-sources/protobuf/grpc-java"), test: false },
                GeneratedRoot { path: root.join("target/generated-sources/protobuf/java"), test: false },
            ]
        );
        assert!(after_first > 40, "first scan should visit the unrelated tree, walked {after_first}");
        let second = scan(root);
        let after_second = module_walks();
        assert_eq!(second.roots, first.roots);
        assert_eq!(after_second, after_first, "repeated scan walked the tree again");
    }

    #[test]
    fn a_new_module_pom_is_seen_without_touching_tracked_poms() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        grpc(root);
        let first = scan(root);
        assert!(first.maven);
        assert_eq!(
            first.roots,
            vec![
                GeneratedRoot { path: root.join("target/generated-sources/protobuf/grpc-java"), test: false },
                GeneratedRoot { path: root.join("target/generated-sources/protobuf/java"), test: false },
            ]
        );
        let tracked = root.join("pom.xml");
        let tracked_mtime = path_mtime(&tracked);
        write(root, "extra/pom.xml", "<project><artifactId>extra</artifactId></project>");
        write(
            root,
            "extra/target/generated-sources/protobuf/java/com/example/extra/Extra.java",
            "package com.example.extra;\nclass Extra {}",
        );
        assert_eq!(path_mtime(&tracked), tracked_mtime, "tracked pom must stay untouched");
        let second = scan(root);
        assert_eq!(
            second.roots,
            vec![
                GeneratedRoot { path: root.join("extra/target/generated-sources/protobuf/java"), test: false },
                GeneratedRoot { path: root.join("target/generated-sources/protobuf/grpc-java"), test: false },
                GeneratedRoot { path: root.join("target/generated-sources/protobuf/java"), test: false },
            ]
        );
    }

    #[test]
    fn a_project_without_maven_is_not_a_scan() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            tmp.path(),
            "target/generated-sources/protobuf/java/com/example/hello/Hello.java",
            "package com.example.hello;\nclass Hello {}",
        );
        let scan = scan(tmp.path());
        assert!(!scan.maven);
        assert!(scan.roots.is_empty());
    }
}
