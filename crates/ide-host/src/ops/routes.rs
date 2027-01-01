//! Web framework routes, source side: the project's files that could declare a route
//! (Spring's Java and Kotlin, Flask's, FastAPI's and Django's Python, Laravel's and Symfony's PHP
//! and YAML, ASP.NET Core's C# and Razor Pages, Node.js's JS/TS, and Go), with their text.
//! The UI owns the parsers and the index they feed, so this side stays a cheap scan.

use crate::Host;
use ide_command::command;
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
    /// The content root outside the project folder it was found in.
    #[serde(default)]
    #[specta(optional)]
    pub root: Option<ide_core::IpcPath>,
    pub text: String,
}

/// A text filter within [`RouteFiles`]: a file matches when it contains one of `words`
/// and one of `owners` (when `owners` is non-empty).
#[derive(Clone, Copy)]
struct RouteRule {
    words: &'static [&'static str],
    owners: &'static [&'static str],
}

impl RouteRule {
    fn matches(&self, text: &str) -> bool {
        self.words.iter().any(|w| text.contains(w))
            && (self.owners.is_empty() || self.owners.iter().any(|w| text.contains(w)))
    }
}

/// Which files a framework's routes can live in: a file matches at least one of `rules`.
#[derive(Clone, Copy)]
pub(crate) struct RouteFiles {
    extensions: &'static [&'static str],
    rules: &'static [RouteRule],
    /// Folders whose files declare no route of the project.
    skipped: &'static [&'static str],
    /// Generated-source folders of a build, relative to the folder of its build file (`pom.xml`,
    /// `build.gradle(.kts)`): ignored by the project's VCS rules, but sources all the same.
    generated: &'static [&'static str],
}

/// Installed packages (a virtualenv the ignore rules don't cover) declare their own examples.
const PACKAGES: &[&str] = &["site-packages"];

/// Java / Kotlin web routes:
/// - Spring Web: sources that name a request mapping annotation and a controller, a Feign client
///   or an interface (such as an OpenAPI-generated `…Api`), excluding MapStruct `@Mapping` DTOs;
///   and every controller, since its mappings may all be on the interface it implements.
/// - JAX-RS (`jakarta.ws.rs` / `javax.ws.rs`): resources, `Application` subclasses, custom
///   `@HttpMethod` meta-annotations and sub-resources without a class-level `@Path`.
/// - Micronaut: controllers and the interfaces and base classes whose mappings they inherit.
///
/// Generated interfaces live in the build's output.
pub(crate) const SPRING: RouteFiles = RouteFiles {
    extensions: &["java", "kt", "kts"],
    rules: &[
        RouteRule {
            words: &["RequestMapping", "GetMapping", "PostMapping", "PutMapping", "DeleteMapping", "PatchMapping"],
            owners: &["Controller", "FeignClient", "interface"],
        },
        RouteRule {
            words: &["@RestController", "@Controller", "annotation.RestController", "stereotype.Controller"],
            owners: &[],
        },
        RouteRule {
            words: &["jakarta.ws.rs", "javax.ws.rs"],
            owners: &["Path", "Application", "HttpMethod", "GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"],
        },
        RouteRule { words: &["io.micronaut.http.annotation"], owners: &[] },
    ],
    skipped: PACKAGES,
    generated: &["target/generated-sources", "build/generated"],
};
/// Flask, FastAPI and Django REST Framework routes: Python sources that import one of them
/// (blueprints, routers, viewsets and the modules registering them all do). Django routes: the
/// URLconfs, the lists of patterns they include and the settings that name the root one.
pub(crate) const PYTHON: RouteFiles = RouteFiles {
    extensions: &["py"],
    rules: &[RouteRule {
        words: &[
            "flask",
            "fastapi",
            "rest_framework",
            "ViewSet",
            ".register",
            "urlpatterns",
            "django.urls",
            "django.conf.urls",
            "ROOT_URLCONF",
        ],
        owners: &[],
    }],
    skipped: PACKAGES,
    generated: &[],
};
/// Laravel and Symfony routes: PHP sources that call the `Route` facade or carry a `Route`
/// attribute or annotation, and the YAML files that give a route its controller. Not the
/// installed packages, nor what the frameworks generate (Symfony's `var`, Laravel's `storage`).
pub(crate) const PHP: RouteFiles = RouteFiles {
    extensions: &["php", "yaml", "yml"],
    rules: &[RouteRule { words: &["Route::", "#[Route", "@Route", "controller:"], owners: &[] }],
    skipped: &["vendor", "node_modules", "var", "storage"],
    generated: &[],
};

/// ASP.NET Core routes: C# sources that name a controller (conventionally routed ones carry no
/// route attribute), a route attribute or a Minimal API `Map…` call, Razor Pages that declare
/// `@page`, and the project files (a project's conventional routes apply to its own
/// controllers). Not the build output (`bin`, `obj`).
pub(crate) const ASPNET: RouteFiles = RouteFiles {
    extensions: &["cs", "cshtml", "csproj"],
    rules: &[RouteRule {
        words: &[
            "Controller",
            "Route",
            "HttpGet",
            "HttpPost",
            "HttpPut",
            "HttpDelete",
            "HttpPatch",
            "HttpHead",
            "HttpOptions",
            "AcceptVerbs",
            "MapGet",
            "MapPost",
            "MapPut",
            "MapDelete",
            "MapPatch",
            "MapMethods",
            "MapGroup",
            "@page",
            "<Project",
        ],
        owners: &[],
    }],
    skipped: &["bin", "obj", "node_modules"],
    generated: &[],
};

/// Node.js routes (Express, Fastify, NestJS, Koa, Hono): JS/TS sources that import or require
/// one of those frameworks (quoted package specifiers so words like `expression` or `honor` do
/// not match), outside installed packages and build outputs (`node_modules`, `dist`, `build`).
pub(crate) const NODE: RouteFiles = RouteFiles {
    extensions: &["js", "ts", "mjs", "cjs", "mts", "cts", "jsx", "tsx"],
    rules: &[RouteRule {
        words: &[
            "'express'",
            "\"express\"",
            "'express-promise-router'",
            "\"express-promise-router\"",
            "'fastify'",
            "\"fastify\"",
            "'fastify/",
            "\"fastify/",
            "'fastify-plugin'",
            "\"fastify-plugin\"",
            "'@nestjs/",
            "\"@nestjs/",
            "'@koa/router'",
            "\"@koa/router\"",
            "'koa-router'",
            "\"koa-router\"",
            "'koa'",
            "\"koa\"",
            "'hono'",
            "\"hono\"",
            "'hono/",
            "\"hono/",
        ],
        owners: &[],
    }],
    skipped: &["node_modules", "dist", "build"],
    generated: &[],
};

/// Go routes (`net/http`, Gin, Chi, Gorilla mux): sources that import a router or register a
/// route, the constants their paths are made of, and `go.mod`, which says what an import path
/// names. A file with a server's routes often imports no router: it is a field another file
/// declares. Not the installed packages, nor what Go itself leaves out of a build.
pub(crate) const GO: RouteFiles = RouteFiles {
    extensions: &["go", "mod"],
    rules: &[RouteRule {
        words: &[
            "\"github.com/gin-gonic/gin\"",
            "\"github.com/go-chi/chi",
            "\"github.com/gorilla/mux\"",
            "ServeMux",
            "HandleFunc(",
            ".Handle(",
            "StripPrefix(",
            ".GET(",
            ".POST(",
            ".PUT(",
            ".PATCH(",
            ".DELETE(",
            ".Get(\"/",
            ".Post(\"/",
            ".Put(\"/",
            ".Patch(\"/",
            ".Delete(\"/",
            ".Group(",
            ".PathPrefix(",
            ".Subrouter(",
            ".Route(",
            ".Mount(",
            // A constant with a path, and the module of a `go.mod`.
            "= \"/",
            "\ngo 1.",
        ],
        owners: &[],
    }],
    skipped: &["vendor", "node_modules", "testdata"],
    generated: &[],
};

impl RouteFiles {
    fn declares_routes(&self, path: &Path) -> bool {
        path.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| self.extensions.iter().any(|ext| e.eq_ignore_ascii_case(ext)))
            && !path.components().any(|c| self.skipped.iter().any(|folder| c.as_os_str() == *folder))
            // Go tests register routes of their own.
            && !path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with("_test.go"))
    }
}

const BUILD_FILES: &[&str] = &["pom.xml", "build.gradle", "build.gradle.kts"];

/// What the scan has gathered: the route sources and their size, within the budgets.
struct Found {
    files: Mutex<Vec<RouteSource>>,
    bytes: AtomicUsize,
    truncated: AtomicBool,
}

impl Found {
    /// Keeps `path` when its text names a route of `kind`.
    fn consider(&self, kind: RouteFiles, path: &Path) {
        if self.bytes.load(Ordering::Relaxed) >= MAX_BYTES {
            self.truncated.store(true, Ordering::Relaxed);
            return;
        }
        if std::fs::metadata(path).map_or(true, |m| m.len() > MAX_FILE_BYTES) {
            return;
        }
        let Ok(text) = std::fs::read_to_string(path) else { return };
        // Only a file that names a mapping annotation (or imports the framework) is worth parsing.
        if !kind.rules.iter().any(|rule| rule.matches(&text)) {
            return;
        }
        let Ok(mut files) = self.files.lock() else { return };
        if files.len() >= MAX_FILES {
            self.truncated.store(true, Ordering::Relaxed);
            return;
        }
        self.bytes.fetch_add(text.len(), Ordering::Relaxed);
        files.push(RouteSource { path: path.to_path_buf().into(), root: None, text });
    }
}

/// Files under `root` whose text names a route: `ignore` rules and `excludes`
/// decide what counts, and the UI ranks the matches itself. A build's generated sources
/// (`kind.generated`, next to a build file the walk met) are read although the VCS ignores them.
pub(crate) fn sources_in(root: &Path, excludes: &[String], kind: RouteFiles) -> Vec<RouteSource> {
    let found = Found { files: Mutex::new(Vec::new()), bytes: AtomicUsize::new(0), truncated: AtomicBool::new(false) };
    let builds: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    ide_vfs::walk_files(root, excludes, |path| {
        if !kind.generated.is_empty()
            && path.file_name().and_then(|n| n.to_str()).is_some_and(|n| BUILD_FILES.contains(&n))
            && let (Some(dir), Ok(mut builds)) = (path.parent(), builds.lock())
        {
            builds.push(dir.to_path_buf());
        }
        if kind.declares_routes(path.strip_prefix(root).unwrap_or(path)) {
            found.consider(kind, path);
        }
    });
    let mut builds = builds.into_inner().unwrap_or_default();
    builds.sort();
    builds.dedup();
    for dir in builds {
        for generated in kind.generated {
            walk_generated(&dir.join(generated), kind, &found, 0);
        }
    }
    let mut files = found.files.into_inner().unwrap_or_default();
    if found.truncated.into_inner() {
        tracing::warn!(
            "routes: more than {MAX_FILES} files or {MAX_BYTES} bytes of route sources under {root:?}; the rest is left out"
        );
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    // A generated folder the VCS doesn't ignore was walked already.
    files.dedup_by(|a, b| a.path == b.path);
    files
}

/// The sources under a generated-source folder. Generators write a shallow tree (`openapi/src/
/// main/java/<package>`), so the depth is bounded instead of following VCS rules.
fn walk_generated(dir: &Path, kind: RouteFiles, found: &Found, depth: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else { continue };
        let path = entry.path();
        if file_type.is_dir() && depth < 16 {
            walk_generated(&path, kind, found, depth + 1);
        } else if file_type.is_file() && kind.declares_routes(&path) {
            found.consider(kind, &path);
        }
    }
}

/// The folders to scan: the project folder itself first, then content roots outside it
/// (`content_roots` lists only the ones outside, so the project folder is never implied —
/// forgetting it scans nothing).
fn scan_roots(root: &Path, content_roots: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut roots = vec![root.to_path_buf()];
    roots.extend(content_roots);
    roots
}

/// The sources of the project folder and of its content roots outside it, which are named in `root`.
fn project_sources(
    root: &Path,
    content_roots: Vec<PathBuf>,
    excludes: impl Fn(&Path) -> Vec<String>,
    kind: RouteFiles,
) -> Vec<RouteSource> {
    let mut out = Vec::new();
    for folder in scan_roots(root, content_roots) {
        let mut found = sources_in(&folder, &excludes(&folder), kind);
        if folder != root {
            found.iter_mut().for_each(|source| source.root = Some(folder.clone().into()));
        }
        out.extend(found);
    }
    // Stable: of a file two roots reach, the first one's entry stays.
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out.dedup_by(|a, b| a.path == b.path);
    out
}

/// Every Spring / JAX-RS mapping source of the project, for the request-path index. Walks the
/// whole tree, so it runs on the blocking pool.
#[command(trust = trusted)]
pub async fn spring_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, SPRING, "spring").await
}

/// Every Flask / FastAPI / Django route source of the project, for the request-path index.
#[command(trust = trusted)]
pub async fn python_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, PYTHON, "python").await
}

/// Every Laravel / Symfony route source of the project, for the request-path index.
#[command(trust = trusted)]
pub async fn php_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, PHP, "php").await
}

/// Every ASP.NET Core route source of the project, for the request-path index.
#[command(trust = trusted)]
pub async fn aspnet_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, ASPNET, "aspnet").await
}

/// Every Express / Fastify / NestJS / Koa / Hono route source of the project, for the request-path index.
#[command(trust = trusted)]
pub async fn node_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, NODE, "node").await
}

/// Every `net/http` / Gin / Chi / Gorilla mux route source of the project, for the request-path index.
#[command(trust = trusted)]
pub async fn go_route_sources(host: &Host, window: &str) -> IdeResult<Vec<RouteSource>> {
    route_sources(host, window, GO, "go").await
}

ide_command::domain!(
    routes: aspnet_route_sources,
    go_route_sources,
    node_route_sources,
    php_route_sources,
    python_route_sources,
    spring_route_sources,
);

async fn route_sources(
    host: &Host,
    window: &str,
    kind: RouteFiles,
    label: &'static str,
) -> IdeResult<Vec<RouteSource>> {
    let project = host.project(window)?;
    host.blocking(move || {
        let out =
            project_sources(&project.root, project.content_roots(), |root| project.search_excludes_in(root), kind);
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
    fn sources_outside_the_project_folder_name_their_content_root() {
        let tmp = tempfile::tempdir().unwrap();
        let (project, module) = (tmp.path().join("demo"), tmp.path().join("shop"));
        for dir in [&project, &module] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("Api.java"), "@RestController class Api {}").unwrap();
        }
        let files = project_sources(&project, vec![module.clone()], |_| Vec::new(), SPRING);
        let found: Vec<_> = files.into_iter().map(|f| (f.path.0, f.root.map(|r| r.0))).collect();
        assert_eq!(found, [(project.join("Api.java"), None), (module.join("Api.java"), Some(module))]);
    }

    #[test]
    fn only_java_and_kotlin_sources_are_read() {
        for (name, expected) in
            [("A.java", true), ("B.kt", true), ("C.kts", true), ("D.txt", false), ("pom.xml", false), ("noext", false)]
        {
            assert_eq!(SPRING.declares_routes(Path::new(name)), expected, "{name}");
        }
    }

    /// #8110: an OpenAPI-generated interface sits in the build output, which the project
    /// excludes; the controller implementing it names no mapping of its own.
    #[test]
    fn spring_reads_mapping_interfaces_also_from_generated_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("pom.xml", "<project/>");
        write(
            "target/generated-sources/openapi/src/main/java/api/OwnersApi.java",
            "public interface OwnersApi { @GetMapping(\"/owners\") List<Owner> list(); }",
        );
        write("target/classes/Stale.java", "public interface Stale { @GetMapping(\"/x\") void x(); }");
        write("src/main/java/rest/OwnerRestController.java", "@RestController class C implements OwnersApi {}");
        write("src/main/java/rest/Mapper.java", "@Mapper class M { @Mapping(target = \"a\") A map(B b); }");
        let files = sources_in(tmp.path(), &["target".into()], SPRING);
        let names: Vec<_> =
            files.iter().map(|f| f.path.0.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["OwnerRestController.java", "OwnersApi.java"]);
    }

    #[test]
    fn python_route_sources_are_read_outside_installed_packages() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("app.py", "from flask import Flask\n");
        write("api/routers/items.py", "from fastapi import APIRouter\n");
        write("shop/models.py", "from django.db import models\n");
        write("shop/settings.py", "ROOT_URLCONF = \"shop.urls\"\n");
        write("shop/urls.py", "from django.urls import path\nurlpatterns = []\n");
        write("shop/views.py", "from rest_framework import viewsets\nclass ItemViewSet(viewsets.ModelViewSet): ...\n");
        write(
            "shop/child.py",
            "from .base import BaseViewSet\nclass ChildViewSet(BaseViewSet):\n    lookup_field = \"slug\"\n",
        );
        write(
            "shop/routes.py",
            "from .routers import router\nfrom .views import ItemViewSet\nrouter.register(r\"items\", ItemViewSet)\n",
        );
        write("util.py", "import os\n");
        write("venv/lib/python3.12/site-packages/flask/app.py", "import flask\n");
        let files = sources_in(tmp.path(), &[], PYTHON);
        let names: Vec<_> = files
            .iter()
            .map(|f| f.path.0.strip_prefix(tmp.path()).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(
            names,
            [
                "api/routers/items.py",
                "app.py",
                "shop/child.py",
                "shop/routes.py",
                "shop/settings.py",
                "shop/urls.py",
                "shop/views.py"
            ]
        );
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
    fn aspnet_sources_that_name_a_route_are_read_outside_build_output() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("Controllers/TodoController.cs", "[ApiController, Route(\"api/[controller]\")] class TodoController {}");
        write("Program.cs", "var app = builder.Build(); app.MapGet(\"/\", () => \"Hi\");");
        write("Pages/Index.cshtml", "@page\n<h1>Home</h1>");
        write("Pages/Shared/_Layout.cshtml", "<html></html>");
        write("Controllers/HomeController.cs", "public class HomeController : Controller { }");
        write("Web.csproj", "<Project Sdk=\"Microsoft.NET.Sdk.Web\"></Project>");
        write("Models/Todo.cs", "record Todo(int Id);");
        write("obj/Debug/net10.0/Generated.cs", "app.MapGet(\"/x\", () => 1);");
        write("bin/Debug/Copy.cs", "[HttpGet] void X() {}");
        let files = sources_in(tmp.path(), &[], ASPNET);
        let found: Vec<String> = files
            .iter()
            .map(|f| Path::new(&*f.path).strip_prefix(tmp.path()).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(
            found,
            [
                "Controllers/HomeController.cs",
                "Controllers/TodoController.cs",
                "Pages/Index.cshtml",
                "Program.cs",
                "Web.csproj"
            ]
        );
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
    fn jaxrs_sources_are_read_for_jakarta_javax_generated_and_subresources() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("pom.xml", "<project/>");
        write(
            "src/main/java/App.java",
            "import jakarta.ws.rs.ApplicationPath;\n@ApplicationPath(\"/api\") class App extends BaseApp {}",
        );
        write(
            "src/main/java/BaseApp.java",
            "import jakarta.ws.rs.core.Application;\nabstract class BaseApp extends Application {}",
        );
        write(
            "src/main/java/UsersResource.java",
            "import jakarta.ws.rs.*;\n@Path(\"/users\") class UsersResource { @GET void list() {} }",
        );
        write(
            "src/main/java/LegacyResource.java",
            "import javax.ws.rs.Path;\nimport javax.ws.rs.POST;\n@Path(\"/legacy\") class LegacyResource { @POST void create() {} }",
        );
        write(
            "src/main/java/ItemSubResource.java",
            "import jakarta.ws.rs.GET;\nclass ItemSubResource { @GET void one() {} }",
        );
        write(
            "src/main/java/LockMethod.java",
            "import jakarta.ws.rs.HttpMethod;\n@HttpMethod(\"LOCK\") public @interface LOCK {}",
        );
        write("src/main/kotlin/KtResource.kt", "import jakarta.ws.rs.Path\n@Path(\"/kt\") class KtResource");
        write(
            "target/generated-sources/openapi/src/main/java/OrdersApi.java",
            "import jakarta.ws.rs.*;\n@Path(\"/orders\") public interface OrdersApi { @GET void list(); }",
        );
        // Non-resource files are excluded: Response-only helper, Retrofit @GET.
        write(
            "src/main/java/ResponseHelper.java",
            "import jakarta.ws.rs.core.Response;\nclass ResponseHelper { Response ok() { return null; } }",
        );
        write(
            "src/main/java/RetrofitClient.java",
            "import retrofit2.http.GET;\ninterface RetrofitClient { @GET(\"/x\") void x(); }",
        );
        let files = sources_in(tmp.path(), &["target".into()], SPRING);
        let names: Vec<_> =
            files.iter().map(|f| f.path.0.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(
            names,
            [
                "App.java",
                "BaseApp.java",
                "ItemSubResource.java",
                "LegacyResource.java",
                "LockMethod.java",
                "UsersResource.java",
                "KtResource.kt",
                "OrdersApi.java",
            ]
        );
    }

    #[test]
    fn micronaut_sources_are_read_with_the_types_controllers_inherit_from() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |name: &str, text: &str| std::fs::write(tmp.path().join(name), text).unwrap();
        write("Users.java", "import io.micronaut.http.annotation.*;\n@Controller(\"/users\") class Users {}");
        write("UsersApi.java", "import io.micronaut.http.annotation.Get;\ninterface UsersApi { @Get void all(); }");
        write("Users.kt", "import io.micronaut.http.annotation.Controller\n@Controller class KtUsers");
        write("Replies.java", "import io.micronaut.http.HttpResponse;\nclass Replies {}");
        let files = sources_in(tmp.path(), &[], SPRING);
        let names: Vec<_> =
            files.iter().map(|f| f.path.0.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["Users.java", "Users.kt", "UsersApi.java"]);
    }

    #[test]
    fn node_sources_that_name_a_framework_are_read_outside_packages_and_builds() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("src/app.js", "const express = require('express');\n");
        write("src/server.ts", "import Fastify from 'fastify';\n");
        write("src/users.controller.mts", "import { Controller, Get } from '@nestjs/common';\n");
        write("src/koa.mjs", "import Router from '@koa/router';\n");
        write("src/edge.tsx", "import { Hono } from 'hono';\n");
        write("src/legacy.cjs", "const { Router } = require('express');\n");
        write("src/typed.cts", "import { Hono } from 'hono/tiny';\n");
        write("src/page.JSX", "import { Hono } from 'hono';\n");
        write("src/util.ts", "export const add = (a: number, b: number) => a + b;\n");
        write("src/false_pos.ts", "const expression = honor(); // express fastify koa hono\n");
        write("README.md", "'express' 'fastify' '@nestjs/common' '@koa/router' 'hono'\n");
        write("node_modules/express/index.js", "module.exports = require('./lib/express');\n");
        write("dist/app.js", "const express = require('express');\n");
        write("build/server.js", "const Fastify = require('fastify');\n");
        let files = sources_in(tmp.path(), &[], NODE);
        let found: Vec<String> = files
            .iter()
            .map(|f| Path::new(&*f.path).strip_prefix(tmp.path()).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(
            found,
            [
                "src/app.js",
                "src/edge.tsx",
                "src/koa.mjs",
                "src/legacy.cjs",
                "src/page.JSX",
                "src/server.ts",
                "src/typed.cts",
                "src/users.controller.mts",
            ]
        );
        // Skipping `dist` / `build` / `node_modules` applies relative to the project root.
        assert!(!NODE.declares_routes(Path::new("node_modules/express/index.js")));
        assert!(!NODE.declares_routes(Path::new("dist/app.js")));
        assert!(!NODE.declares_routes(Path::new("build/app.js")));
    }

    #[test]
    fn go_sources_that_register_or_import_a_router_are_read_outside_vendor_and_tests() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("go.mod", "module example.com/shop\n\ngo 1.25\n");
        write("server/paths.go", "const usersPath = \"/users\"\n");
        write("main.go", "import \"github.com/go-chi/chi/v5\"\n");
        write("server/routes.go", "func (s *server) routes() { s.router.Get(\"/users\", s.users()) }\n");
        write("server/mux.go", "func (s *server) mux() { http.HandleFunc(\"GET /ping\", ping) }\n");
        write("server/headers.go", "func id(r *http.Request) string { return r.Header.Get(\"X-Id\") }\n");
        write("server/routes_test.go", "func TestRoutes(t *testing.T) { http.HandleFunc(\"/fake\", fake) }\n");
        write("server/testdata/src/a.go", "func f() { http.HandleFunc(\"/fixture\", f) }\n");
        write("vendor/github.com/go-chi/chi/v5/mux.go", "import \"github.com/go-chi/chi/v5\"\n");
        let files = sources_in(tmp.path(), &[], GO);
        let found: Vec<String> = files
            .iter()
            .map(|f| Path::new(&*f.path).strip_prefix(tmp.path()).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(found, ["go.mod", "main.go", "server/mux.go", "server/paths.go", "server/routes.go"]);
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
