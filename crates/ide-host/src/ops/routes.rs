//! Web framework routes, source side: the project's files that could declare a route
//! (Spring's Java and Kotlin, Flask's and FastAPI's Python, Laravel's and Symfony's PHP
//! and YAML), with their text. The UI owns
//! the parsers and the index they feed, so this side stays a cheap scan.

use crate::Host;
use ide_core::IdeResult;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// Files handed out at most, and bytes in total: the controllers and HTTP clients of a
/// large multi-project tree fit well inside these, and the UI indexes them once.
const MAX_FILES: usize = 8192;
const MAX_BYTES: usize = 128 << 20;
/// A single source bigger than this is not a controller.
const MAX_FILE_BYTES: u64 = 4 << 20;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RouteSource {
    pub path: ide_core::IpcPath,
    pub text: String,
}

/// Which files a framework's routes can live in: a file names one of `words`, and one of
/// `owners` when there are any.
#[derive(Clone, Copy)]
pub(crate) struct RouteFiles {
    extensions: &'static [&'static str],
    words: &'static [&'static str],
    owners: &'static [&'static str],
    /// Folders whose files declare no route of the project.
    skipped: &'static [&'static str],
}

/// Installed packages (a virtualenv the ignore rules don't cover) declare their own examples.
const PACKAGES: &[&str] = &["site-packages"];

/// Spring mappings: Java and Kotlin sources that name a request mapping annotation and a
/// controller or Feign client, the only classes the UI reads them from. Other `…Mapping`
/// names (MapStruct's `@Mapping`, mappers, DTOs) would otherwise fill the file budget in a
/// large tree and push real controllers out.
pub(crate) const SPRING: RouteFiles = RouteFiles {
    extensions: &["java", "kt", "kts"],
    words: &["RequestMapping", "GetMapping", "PostMapping", "PutMapping", "DeleteMapping", "PatchMapping"],
    owners: &["Controller", "FeignClient"],
    skipped: PACKAGES,
};
/// Flask and FastAPI routes: Python sources that import either (blueprints, routers and the
/// modules registering them all do).
pub(crate) const PYTHON: RouteFiles =
    RouteFiles { extensions: &["py"], words: &["flask", "fastapi"], owners: &[], skipped: PACKAGES };
/// Laravel and Symfony routes: PHP sources that call the `Route` facade or carry a `Route`
/// attribute or annotation, and the YAML files that give a route its controller. Not the
/// installed packages, nor what the frameworks generate (Symfony's `var`, Laravel's `storage`).
pub(crate) const PHP: RouteFiles = RouteFiles {
    extensions: &["php", "yaml", "yml"],
    words: &["Route::", "#[Route", "@Route", "controller:"],
    owners: &[],
    skipped: &["vendor", "node_modules", "var", "storage"],
};

impl RouteFiles {
    fn declares_routes(&self, path: &Path) -> bool {
        path.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| self.extensions.iter().any(|ext| e.eq_ignore_ascii_case(ext)))
            && !path.components().any(|c| self.skipped.iter().any(|folder| c.as_os_str() == *folder))
    }
}

/// Files under `root` whose text names a route: `ignore` rules and `excludes`
/// decide what counts, and the UI ranks the matches itself.
pub(crate) fn sources_in(root: &Path, excludes: &[String], kind: RouteFiles) -> Vec<RouteSource> {
    let found: Mutex<Vec<RouteSource>> = Mutex::new(Vec::new());
    let bytes = AtomicUsize::new(0);
    let truncated = AtomicBool::new(false);
    ide_vfs::walk_files(root, excludes, |path| {
        if !kind.declares_routes(path.strip_prefix(root).unwrap_or(path)) {
            return;
        }
        if bytes.load(Ordering::Relaxed) >= MAX_BYTES {
            truncated.store(true, Ordering::Relaxed);
            return;
        }
        if std::fs::metadata(path).map_or(true, |m| m.len() > MAX_FILE_BYTES) {
            return;
        }
        let Ok(text) = std::fs::read_to_string(path) else { return };
        // Only a file that names a mapping annotation (or imports the framework) is worth parsing.
        if !kind.words.iter().any(|w| text.contains(w))
            || !(kind.owners.is_empty() || kind.owners.iter().any(|w| text.contains(w)))
        {
            return;
        }
        let Ok(mut found) = found.lock() else { return };
        if found.len() >= MAX_FILES {
            truncated.store(true, Ordering::Relaxed);
            return;
        }
        bytes.fetch_add(text.len(), Ordering::Relaxed);
        found.push(RouteSource { path: path.to_path_buf().into(), text });
    });
    let mut files = found.into_inner().unwrap_or_default();
    if truncated.into_inner() {
        tracing::warn!(
            "routes: more than {MAX_FILES} files or {MAX_BYTES} bytes of route sources under {root:?}; the rest is left out"
        );
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// The folders to scan: the project folder itself first, then content roots outside it
/// (`content_roots` lists only the ones outside, so the project folder is never implied —
/// forgetting it scans nothing).
fn scan_roots(root: &Path, content_roots: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut roots = vec![root.to_path_buf()];
    roots.extend(content_roots);
    roots
}

/// Every mapping source of the project, for the request-path index. Walks the whole tree,
/// so it runs on the blocking pool.
pub async fn spring_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, SPRING, "spring").await
}

/// Every Flask / FastAPI source of the project, for the request-path index.
pub async fn python_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, PYTHON, "python").await
}

/// Every Laravel / Symfony route source of the project, for the request-path index.
pub async fn php_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, PHP, "php").await
}

async fn route_sources(
    host: &Host,
    window: &str,
    kind: RouteFiles,
    label: &'static str,
) -> IdeResult<Vec<RouteSource>> {
    let project = host.project(window)?;
    host.blocking(move || {
        let mut out = Vec::new();
        for root in scan_roots(&project.root, project.content_roots()) {
            out.extend(sources_in(&root, &project.search_excludes_in(&root), kind));
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        out.dedup_by(|a, b| a.path == b.path);
        match out.len() {
            0 => tracing::debug!("{label} routes: no route source under {:?}", project.root),
            n => tracing::info!("{label} routes: {n} route sources under {:?}", project.root),
        }
        Ok(out)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_project_folder_is_scanned_even_without_other_content_roots() {
        let root = Path::new("/p/demo");
        assert_eq!(scan_roots(root, Vec::new()), [PathBuf::from("/p/demo")]);
        assert_eq!(
            scan_roots(root, vec![PathBuf::from("/p/elsewhere")]),
            [PathBuf::from("/p/demo"), PathBuf::from("/p/elsewhere")]
        );
    }

    #[test]
    fn only_java_and_kotlin_sources_are_read() {
        for (name, expected) in
            [("A.java", true), ("B.kt", true), ("C.kts", true), ("D.txt", false), ("pom.xml", false), ("noext", false)]
        {
            assert_eq!(SPRING.declares_routes(Path::new(name)), expected, "{name}");
        }
    }

    #[test]
    fn python_sources_that_import_flask_or_fastapi_are_read_outside_installed_packages() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("app.py", "from flask import Flask\n");
        write("api/routers/items.py", "from fastapi import APIRouter\n");
        write("util.py", "import os\n");
        write("venv/lib/python3.12/site-packages/flask/app.py", "import flask\n");
        let files = sources_in(tmp.path(), &[], PYTHON);
        assert_eq!(files.len(), 2, "{:?}", files.iter().map(|f| &f.path).collect::<Vec<_>>());
        assert!(files[0].path.ends_with("api/routers/items.py"), "{:?}", files[0].path);
        assert!(files[1].path.ends_with("app.py"), "{:?}", files[1].path);
    }

    #[test]
    fn php_and_yaml_sources_that_name_a_route_are_read_outside_packages_and_caches() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("var/site/routes/web.PHP", "<?php Route::get('/', fn () => 'home');");
        write("var/site/src/Controller/BlogController.php", "<?php #[Route('/blog')] class BlogController {}");
        write("var/site/config/routes.yaml", "home:\n  path: /\n  controller: App\\Controller\\Home::index\n");
        write("var/site/config/services.yaml", "services:\n  _defaults: { autowire: true }\n");
        write("var/site/src/Entity/Post.php", "<?php class Post {}");
        write("var/site/vendor/laravel/framework/routes.php", "<?php Route::get('/x', fn () => 1);");
        write("var/site/var/cache/dev/url_generating_routes.php", "<?php // #[Route('/blog')]");
        write("var/site/storage/framework/views/a.php", "<?php Route::has('x');");
        let root = tmp.path().join("var/site");
        let files = sources_in(&root, &[], PHP);
        let found: Vec<String> = files
            .iter()
            .map(|f| Path::new(&*f.path).strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(found, ["config/routes.yaml", "routes/web.PHP", "src/Controller/BlogController.php"]);
        // A Java package of such a name is still a place for controllers.
        assert!(SPRING.declares_routes(Path::new("src/main/java/shop/storage/StorageController.java")));
        assert!(!PHP.declares_routes(Path::new("storage/framework/views/a.php")));
    }

    #[test]
    fn files_that_name_no_mapping_are_left_out() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("src")).unwrap();
        std::fs::write(
            tmp.path().join("src/Ctl.java"),
            "@RestController class Ctl { @GetMapping(\"/a\") void a() {} }",
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("src/Client.java"),
            "@FeignClient(\"b\") interface Client { @PostMapping(\"/b\") void b(); }",
        )
        .unwrap();
        std::fs::write(tmp.path().join("src/Plain.java"), "class Plain { void a() {} }").unwrap();
        std::fs::write(tmp.path().join("src/Notes.txt"), "@RestController @GetMapping(\"/a\")").unwrap();
        // MapStruct mappers and other `…Mapping` names declare no route.
        std::fs::write(
            tmp.path().join("src/UserMapper.java"),
            "@Mapper interface UserMapper { @Mapping(target = \"id\") Dto to(User u); }",
        )
        .unwrap();
        std::fs::write(tmp.path().join("src/Dto.java"), "class Dto { RequestMapping meta; }").unwrap();
        let files = sources_in(tmp.path(), &[], SPRING);
        let names: Vec<_> = files.iter().map(|f| f.path.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["Client.java", "Ctl.java"]);
        assert!(files[1].text.contains("@GetMapping"));
    }

    #[test]
    fn excluded_folders_are_skipped() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("module/src")).unwrap();
        std::fs::create_dir_all(tmp.path().join("build")).unwrap();
        std::fs::write(tmp.path().join("module/src/A.java"), "@Controller @RequestMapping(\"/a\")").unwrap();
        std::fs::write(tmp.path().join("build/B.java"), "@Controller @RequestMapping(\"/b\")").unwrap();
        let files = sources_in(tmp.path(), &["build/**".to_owned()], SPRING);
        assert_eq!(files.len(), 1, "{:?}", files.iter().map(|f| &f.path).collect::<Vec<_>>());
        assert!(files[0].path.ends_with("module/src/A.java"), "{:?}", files[0].path);
    }
}
