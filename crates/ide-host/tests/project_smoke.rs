//! Opening each `fixtures/` project the way the app does, through the `ops` its commands call:
//! the source and test roots detected from its build file, the index (files and symbols),
//! Search Everywhere / Go to Class / Go to Symbol answered from it and kept current as files
//! come and go, and the Maven / Gradle model.
//!
//! The `#[ignore]`d tests run Maven, Gradle, python3 and a JDK 21 (CI's `Language smoke`
//! java, kotlin and python jobs):
//! `cargo test -p ide-host --test project_smoke -- --ignored`.

mod common;

use ide_host::{Host, ops};
use ide_index::SymbolFilter;
use ide_workspace::roots::RootKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

struct Fixture {
    dir: &'static str,
    /// Detected roots: (project-relative path, kind).
    roots: &'static [(&'static str, RootKind)],
    /// Search Everywhere › Files: (query, file found).
    file: (&'static str, &'static str),
    /// Go to Class: (name, file declaring it).
    class: (&'static str, &'static str),
    /// Go to Symbol: (name, file declaring it).
    symbol: (&'static str, &'static str),
    /// A file created while the project is open: (path, text declaring the class `FreshWidget`).
    added: (&'static str, &'static str),
}

struct Opened {
    host: Arc<Host>,
    root: PathBuf,
    _tmp: tempfile::TempDir,
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let (src, dst) = (entry.path(), to.join(entry.file_name()));
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&src, &dst);
        } else {
            std::fs::copy(&src, &dst).unwrap();
        }
    }
}

async fn open(fixture: &str) -> Opened {
    let tmp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(tmp.path()).unwrap().join(fixture);
    let manifest_dir =
        std::env::var_os("CARGO_MANIFEST_DIR").map_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")), PathBuf::from);
    copy_dir(&manifest_dir.join("../../fixtures").join(fixture), &root);
    let app = tmp.path().join("app");
    let host = Arc::new(Host::new(common::host_config(&app)));
    host.trust.decide(&root, true, false).unwrap();
    ops::project::open(&host, WINDOW, &root).await.unwrap();
    Opened { host, root, _tmp: tmp }
}

/// Polls `check` until it holds; fails with its last answer.
async fn until<T: std::fmt::Debug, F, Fut>(what: &str, timeout: Duration, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), T>>,
{
    let deadline = Instant::now() + timeout;
    loop {
        match check().await {
            Ok(()) => return,
            Err(last) if Instant::now() > deadline => panic!("{what}: timed out after {timeout:?}; last: {last:?}"),
            Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
        }
    }
}

impl Opened {
    async fn files(&self, query: &str) -> Vec<String> {
        let found = ops::nav::find_files(&self.host, WINDOW, query.into(), 20).await.unwrap();
        found.into_iter().map(|f| f.rel_path).collect()
    }

    async fn symbols(&self, query: &str, filter: SymbolFilter) -> Vec<(String, String)> {
        let found = ops::nav::find_symbols(&self.host, WINDOW, query.into(), filter, 20).await.unwrap();
        found.into_iter().map(|s| (s.name, s.rel_path)).collect()
    }

    async fn has_symbol(&self, name: &str, file: &str, filter: SymbolFilter) -> Result<(), Vec<(String, String)>> {
        let found = self.symbols(name, filter).await;
        if found.iter().any(|(n, f)| n == name && f == file) { Ok(()) } else { Err(found) }
    }
}

async fn smoke(f: Fixture) {
    let p = open(f.dir).await;
    until("indexing", Duration::from_secs(30), || async {
        let s = ops::nav::index_status(&p.host, WINDOW).unwrap();
        if !s.indexing && s.files > 0 && s.symbols > 0 { Ok(()) } else { Err(s) }
    })
    .await;

    let roots = ops::project::project_roots(&p.host, WINDOW).unwrap().roots;
    for (path, kind) in f.roots {
        assert!(
            roots.iter().any(|r| r.path == *path && r.kind == *kind),
            "{}: no {kind:?} root {path:?} in {roots:?}",
            f.dir
        );
    }

    let files = p.files(f.file.0).await;
    assert!(files.iter().any(|r| r == f.file.1), "{}: files for {:?}: {files:?}", f.dir, f.file.0);
    if let Err(found) = p.has_symbol(f.class.0, f.class.1, SymbolFilter::Types).await {
        panic!("{}: Go to Class {:?}: {found:?}", f.dir, f.class.0);
    }
    if let Err(found) = p.has_symbol(f.symbol.0, f.symbol.1, SymbolFilter::All).await {
        panic!("{}: Go to Symbol {:?}: {found:?}", f.dir, f.symbol.0);
    }

    // The index follows the file system while the project is open.
    let (added, text) = f.added;
    std::fs::write(p.root.join(added), text).unwrap();
    until("a new file's class", Duration::from_secs(20), || p.has_symbol("FreshWidget", added, SymbolFilter::Types))
        .await;
    std::fs::remove_file(p.root.join(added)).unwrap();
    until("a deleted file's class", Duration::from_secs(20), || async {
        let found = p.symbols("FreshWidget", SymbolFilter::Types).await;
        if found.is_empty() { Ok(()) } else { Err(found) }
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rust_app() {
    smoke(Fixture {
        dir: "rust-app",
        roots: &[("src", RootKind::Source), ("tests", RootKind::Test)],
        file: ("pars", "src/parser.rs"),
        class: ("Inventory", "src/lib.rs"),
        symbol: ("low_stock", "src/lib.rs"),
        added: ("src/fresh.rs", "pub struct FreshWidget;\n"),
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ts_app() {
    smoke(Fixture {
        dir: "ts-app",
        roots: &[("src", RootKind::Source), ("tests", RootKind::Test)],
        file: ("cart", "src/cart.ts"),
        class: ("Cart", "src/cart.ts"),
        symbol: ("formatMoney", "src/money.ts"),
        added: ("src/fresh.ts", "export class FreshWidget {}\n"),
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn python_app() {
    smoke(Fixture {
        dir: "python-app",
        roots: &[("src", RootKind::Source), ("tests", RootKind::Test)],
        file: ("models", "src/tasks/models.py"),
        class: ("TaskList", "src/tasks/models.py"),
        symbol: ("build_demo", "src/tasks/cli.py"),
        added: ("src/tasks/fresh.py", "class FreshWidget:\n    pass\n"),
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn go_app() {
    smoke(Fixture {
        dir: "go-app",
        roots: &[("", RootKind::Source)],
        file: ("store", "internal/store/store.go"),
        class: ("Store", "internal/store/store.go"),
        symbol: ("writeJSON", "cmd/server/main.go"),
        added: ("internal/store/fresh.go", "package store\n\ntype FreshWidget struct{}\n"),
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn java_app() {
    smoke(Fixture {
        dir: "java-app",
        roots: &[("src/main/java", RootKind::Source), ("src/test/java", RootKind::Test)],
        file: ("OrderBook", "src/main/java/com/example/orders/OrderBook.java"),
        class: ("OrderBook", "src/main/java/com/example/orders/OrderBook.java"),
        symbol: ("revenueCents", "src/main/java/com/example/orders/OrderBook.java"),
        added: (
            "src/main/java/com/example/orders/FreshWidget.java",
            "package com.example.orders;\n\npublic class FreshWidget {}\n",
        ),
    })
    .await;
    let p = open("java-app").await;
    let model = ops::build::build_model(&p.host, WINDOW).await.unwrap();
    let maven = model.maven.expect("a Maven model");
    assert_eq!(maven.projects.iter().map(|m| m.artifact_id.as_str()).collect::<Vec<_>>(), ["openidea-fixture-orders"]);
    assert!(maven.projects[0].dependencies.iter().any(|d| d.artifact_id == "junit-jupiter"), "{maven:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn kotlin_gradle() {
    smoke(Fixture {
        dir: "kotlin-gradle",
        roots: &[("src/main/kotlin", RootKind::Source), ("src/test/kotlin", RootKind::Test)],
        file: ("Library", "src/main/kotlin/com/example/library/Library.kt"),
        class: ("Library", "src/main/kotlin/com/example/library/Library.kt"),
        symbol: ("giveBack", "src/main/kotlin/com/example/library/Library.kt"),
        added: ("src/main/kotlin/com/example/library/Fresh.kt", "package com.example.library\n\nclass FreshWidget\n"),
    })
    .await;
    let p = open("kotlin-gradle").await;
    let model = ops::build::build_model(&p.host, WINDOW).await.unwrap();
    assert_eq!(model.gradle.len(), 1, "one independent Gradle build");
    let gradle = &model.gradle[0];
    assert_eq!(gradle.projects.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), ["openidea-fixture-library"]);
}

/// Maven / Gradle sync (Reload in the build tool window): the build's own model.
async fn sync(fixture: &str, tool: ide_build::BuildTool) -> ide_build::BuildModel {
    let p = open(fixture).await;
    let progress = ops::Channel::new(|_: ide_build::SyncProgress| {});
    let model = ops::build::build_sync(
        &p.host,
        WINDOW,
        tool,
        ide_core::RequestId(1),
        false,
        vec![],
        None,
        progress,
        false,
        false,
    )
    .await
    .unwrap()
    .unwrap();
    // The cached sync is what the next open shows.
    let reloaded = ops::build::build_model(&p.host, WINDOW).await.unwrap();
    assert_eq!(reloaded, model);
    model
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs Maven and a JDK"]
async fn maven_sync() {
    let maven = sync("java-app", ide_build::BuildTool::Maven).await.maven.unwrap();
    assert_eq!(maven.sync_error, None);
    assert!(maven.synced_at.is_some());
    let junit = maven.projects[0].dependencies.iter().find(|d| d.artifact_id == "junit-jupiter").unwrap();
    // The resolved tree, not only the declaration.
    assert!(!junit.children.is_empty(), "{junit:?}");
}

/// What a comment-only POM edit leaves shown must be what a full sync resolves: the cached
/// model when every input the sync read is verified, else a stale one the IDE reloads. Here a
/// `settings.xml` profile turned on by a marker file overrides the version the POM selects.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs Maven and a JDK"]
async fn maven_comment_edit_matches_a_full_sync() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("app");
    std::fs::create_dir_all(&root).unwrap();
    let pom = |comment: &str| {
        let text = format!(
            r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>comment-edit</artifactId><version>1</version>
  <!-- {comment} -->
  <properties><commons-io.version>2.11.0</commons-io.version></properties>
  <dependencies>
    <dependency><groupId>commons-io</groupId><artifactId>commons-io</artifactId><version>${{commons-io.version}}</version></dependency>
  </dependencies>
</project>
"#
        );
        std::fs::write(root.join("pom.xml"), text).unwrap();
    };
    let (settings, marker) = (base.join("settings.xml"), base.join("newer"));
    std::fs::write(&settings, "<settings/>").unwrap();
    pom("first");
    let host = Arc::new(Host::new(common::host_config(&base.join("ide"))));
    host.trust.decide(&root, true, false).unwrap();
    ops::project::open(&host, WINDOW, &root).await.unwrap();
    let user_settings = serde_json::to_string(&settings).unwrap();
    ops::project::set_settings(
        &host,
        WINDOW,
        ide_workspace::settings::SettingsScope::Project,
        "languages.java.maven.userSettings",
        &user_settings,
    )
    .unwrap();
    let full = || async {
        let progress = ops::Channel::new(|_: ide_build::SyncProgress| {});
        let model = ops::build::build_sync(
            &host,
            WINDOW,
            ide_build::BuildTool::Maven,
            ide_core::RequestId(1),
            false,
            vec![],
            None,
            progress,
            false,
            false,
        )
        .await
        .unwrap()
        .unwrap()
        .maven
        .unwrap();
        assert_eq!(model.sync_error, None);
        model
    };
    let commons_io = |m: &ide_build::MavenModel| {
        m.projects[0]
            .dependencies
            .iter()
            .find(|d| d.artifact_id == "commons-io")
            .unwrap()
            .version
            .clone()
            .unwrap_or_default()
    };
    // Shown after the edit, then what a full sync of the same files resolves.
    let edit = |comment: &'static str| {
        let full = &full;
        let host = &host;
        let pom = &pom;
        async move {
            pom(comment);
            let shown = ops::build::build_model(host, WINDOW).await.unwrap().maven.unwrap();
            (shown, full().await)
        }
    };

    assert_eq!(commons_io(&full().await), "2.11.0");
    // A sync is verified when it reads the repository files the one before it read.
    full().await;
    let (shown, synced) = edit("second").await;
    assert!(!shown.stale, "verified inputs keep the synced model");
    assert_eq!(shown.projects, synced.projects);

    std::fs::write(
        &settings,
        format!(
            "<settings><profiles><profile><id>newer</id><activation><file><exists>{}</exists></file></activation>\
             <properties><commons-io.version>2.16.1</commons-io.version></properties></profile></profiles></settings>",
            marker.display()
        ),
    )
    .unwrap();
    assert_eq!(commons_io(&full().await), "2.11.0");
    std::fs::write(&marker, "").unwrap();
    let (shown, synced) = edit("third").await;
    assert_eq!(commons_io(&synced), "2.16.1");
    assert!(
        shown.stale || shown.projects == synced.projects,
        "shown {:?}, full sync {:?}",
        commons_io(&shown),
        commons_io(&synced)
    );
}

/// A local repository of its own that reads everything else from `~/.m2/repository`, with a
/// release `zztest:lib:1.0` whose POM [`install_lib`] rewrites as another install would.
fn linked_repository(base: &Path) -> PathBuf {
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let home = PathBuf::from(std::env::var("HOME").unwrap()).join(".m2/repository");
    for entry in std::fs::read_dir(&home).into_iter().flatten().flatten() {
        #[cfg(unix)]
        std::os::unix::fs::symlink(entry.path(), repo.join(entry.file_name())).unwrap();
    }
    install_lib(&repo, "");
    repo
}

fn install_lib(repo: &Path, dependencies: &str) {
    let dir = repo.join("zztest/lib/1.0");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("lib-1.0.pom"),
        format!(
            r#"<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>
  <groupId>zztest</groupId><artifactId>lib</artifactId><version>1.0</version>
  <dependencies>{dependencies}</dependencies>
</project>
"#
        ),
    )
    .unwrap();
    std::fs::write(dir.join("lib-1.0.jar"), "").unwrap();
}

const COMMONS_IO: &str = "<dependency><groupId>commons-io</groupId><artifactId>commons-io</artifactId><version>2.11.0</version></dependency>";

/// A release artifact installed again with another POM changes what a full sync resolves, so a
/// comment-only edit after it must not keep the earlier tree.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs Maven and a JDK"]
async fn maven_comment_edit_after_a_reinstall_matches_a_full_sync() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let repo = linked_repository(&base);
    let root = base.join("app");
    std::fs::create_dir_all(&root).unwrap();
    let pom = |comment: &str| {
        std::fs::write(
            root.join("pom.xml"),
            format!(
                r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>reinstall</artifactId><version>1</version>
  <!-- {comment} -->
  <dependencies><dependency><groupId>zztest</groupId><artifactId>lib</artifactId><version>1.0</version></dependency></dependencies>
</project>
"#
            ),
        )
        .unwrap();
    };
    pom("first");
    let host = Arc::new(Host::new(common::host_config(&base.join("ide"))));
    host.trust.decide(&root, true, false).unwrap();
    ops::project::open(&host, WINDOW, &root).await.unwrap();
    ops::project::set_settings(
        &host,
        WINDOW,
        ide_workspace::settings::SettingsScope::Project,
        "languages.java.maven.localRepository",
        &serde_json::to_string(&repo).unwrap(),
    )
    .unwrap();
    let full = || async {
        let progress = ops::Channel::new(|_: ide_build::SyncProgress| {});
        let model = ops::build::build_sync(
            &host,
            WINDOW,
            ide_build::BuildTool::Maven,
            ide_core::RequestId(1),
            false,
            vec![],
            None,
            progress,
            false,
            false,
        )
        .await
        .unwrap()
        .unwrap()
        .maven
        .unwrap();
        assert_eq!(model.sync_error, None);
        model
    };
    let lib = |m: &ide_build::MavenModel| {
        let lib = m.projects[0].dependencies.iter().find(|d| d.artifact_id == "lib").unwrap();
        lib.children.iter().map(|c| c.artifact_id.clone()).collect::<Vec<_>>()
    };

    assert!(lib(&full().await).is_empty());
    // A sync is verified when it reads the repository files the one before it read.
    full().await;
    pom("second");
    let shown = ops::build::build_model(&host, WINDOW).await.unwrap().maven.unwrap();
    assert!(!shown.stale, "verified repository files keep the synced model");
    assert!(lib(&shown).is_empty());
    install_lib(&repo, COMMONS_IO);
    pom("third");
    let shown = ops::build::build_model(&host, WINDOW).await.unwrap().maven.unwrap();
    let synced = full().await;
    assert_eq!(lib(&synced), ["commons-io"]);
    assert!(shown.stale || shown.projects == synced.projects, "shown {:?}, full sync {:?}", lib(&shown), lib(&synced));
}

/// An initial import that leaves a workspace member out must leave it as a full import would
/// resolve it. A `settings.xml` profile turned on by a marker file overrides the version the
/// member's POM selects: once the marker exists, the member is imported again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs Maven and a JDK"]
async fn maven_initial_import_matches_a_full_import() {
    use ide_workspace::{SettingsStore, settings::SettingsScope};
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let member = |name: &str| {
        let dir = base.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        let pom = format!(
            r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>{name}</artifactId><version>1</version>
  <properties><commons-io.version>2.11.0</commons-io.version></properties>
  <dependencies>
    <dependency><groupId>commons-io</groupId><artifactId>commons-io</artifactId><version>${{commons-io.version}}</version></dependency>
  </dependencies>
</project>
"#
        );
        std::fs::write(dir.join("pom.xml"), pom).unwrap();
        dir
    };
    let (a, b, c) = (member("a"), member("b"), member("c"));
    let (settings, marker) = (base.join("settings.xml"), base.join("newer"));
    std::fs::write(&settings, "<settings/>").unwrap();
    let ide = base.join("ide");
    SettingsStore::load(&ide.join("config"), None)
        .set(SettingsScope::Global, "languages.java.maven.userSettings", serde_json::json!(settings))
        .unwrap();
    let root = base.join("workspace");
    ide_workspace::workspace::Workspace::save(&root, "Import", vec![a.clone(), b.clone()], true).unwrap();
    let host = Arc::new(Host::new(common::host_config(&ide)));
    for dir in [&root, &a, &b, &c] {
        host.trust.decide(dir, true, false).unwrap();
    }
    host.open_project(WINDOW, &root).unwrap();
    let sync = |dir: Option<&Path>, skip_current: bool| {
        let host = &host;
        let dir = dir.map(ide_core::ipc_path::to_ipc);
        async move {
            let progress = ops::Channel::new(|_: ide_build::SyncProgress| {});
            ops::build::build_sync(
                host,
                WINDOW,
                ide_build::BuildTool::Maven,
                ide_core::RequestId::next(),
                false,
                vec![],
                dir,
                progress,
                false,
                skip_current,
            )
            .await
            .unwrap();
            ops::build::build_model(host, WINDOW).await.unwrap().maven.unwrap()
        }
    };
    let project = |m: &ide_build::MavenModel, name: &str| {
        let p = m.projects.iter().find(|p| p.artifact_id == name).unwrap();
        assert!(m.sync_error.is_none(), "{:?}", m.sync_error);
        p.clone()
    };
    let commons_io = |p: &ide_build::MavenProject| {
        p.dependencies.iter().find(|d| d.artifact_id == "commons-io").unwrap().version.clone().unwrap_or_default()
    };

    // Only `a` synced, twice: a sync is verified when it reads the repository files the one before
    // it read. The import of the workspace with `b` leaves `a` as it is.
    sync(Some(&a), false).await;
    let synced = project(&sync(Some(&a), false).await, "a");
    assert_eq!(commons_io(&synced), "2.11.0");
    let at = |dir: &Path| {
        let cache = host.project(WINDOW).unwrap().build_cache_dir();
        let json: serde_json::Value = std::fs::read_dir(&cache)
            .unwrap()
            .flatten()
            .map(|e| e.path().join("maven.json"))
            .filter_map(|f| serde_json::from_slice(&std::fs::read(f).ok()?).ok())
            .find(|j: &serde_json::Value| {
                j["projects"][0]["key"] == format!("demo:{}", dir.file_name().unwrap().to_str().unwrap())
            })
            .unwrap();
        json["at_ms"].as_f64().unwrap()
    };
    let before = at(&a);
    let imported = sync(None, true).await;
    assert_eq!(at(&a), before, "a verified sync is reused");
    let full = sync(None, false).await;
    assert_eq!(project(&imported, "a").dependencies, project(&full, "a").dependencies);

    // The settings profile now turns on with a marker file, which then appears with a new member.
    std::fs::write(
        &settings,
        format!(
            "<settings><profiles><profile><id>newer</id><activation><file><exists>{}</exists></file></activation>\
             <properties><commons-io.version>2.16.1</commons-io.version></properties></profile></profiles></settings>",
            marker.display()
        ),
    )
    .unwrap();
    assert_eq!(commons_io(&project(&sync(Some(&a), false).await, "a")), "2.11.0");
    std::fs::write(&marker, "").unwrap();
    ide_workspace::workspace::Workspace::save(&root, "Import", vec![a.clone(), b.clone(), c.clone()], false).unwrap();
    let imported = project(&sync(None, true).await, "a");
    let full = project(&sync(None, false).await, "a");
    assert_eq!(commons_io(&full), "2.16.1");
    assert_eq!(
        imported.dependencies,
        full.dependencies,
        "imported {}, full import {}",
        commons_io(&imported),
        commons_io(&full)
    );
}

/// A release artifact installed again with another POM changes what a full import resolves, so
/// an initial import that adds a member must not leave out a member whose tree it changes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs Maven and a JDK"]
async fn maven_initial_import_after_a_reinstall_matches_a_full_import() {
    use ide_workspace::{SettingsStore, settings::SettingsScope};
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let repo = linked_repository(&base);
    let member = |name: &str| {
        let dir = base.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("pom.xml"),
            format!(
                r#"<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>{name}</artifactId><version>1</version>
  <dependencies><dependency><groupId>zztest</groupId><artifactId>lib</artifactId><version>1.0</version></dependency></dependencies>
</project>
"#
            ),
        )
        .unwrap();
        dir
    };
    let (a, b, c) = (member("a"), member("b"), member("c"));
    let ide = base.join("ide");
    SettingsStore::load(&ide.join("config"), None)
        .set(SettingsScope::Global, "languages.java.maven.localRepository", serde_json::json!(repo))
        .unwrap();
    let root = base.join("workspace");
    ide_workspace::workspace::Workspace::save(&root, "Import", vec![a.clone()], true).unwrap();
    let host = Arc::new(Host::new(common::host_config(&ide)));
    for dir in [&root, &a, &b, &c] {
        host.trust.decide(dir, true, false).unwrap();
    }
    host.open_project(WINDOW, &root).unwrap();
    let sync = |skip_current: bool| {
        let host = &host;
        async move {
            let progress = ops::Channel::new(|_: ide_build::SyncProgress| {});
            ops::build::build_sync(
                host,
                WINDOW,
                ide_build::BuildTool::Maven,
                ide_core::RequestId::next(),
                false,
                vec![],
                None,
                progress,
                false,
                skip_current,
            )
            .await
            .unwrap();
            let model = ops::build::build_model(host, WINDOW).await.unwrap().maven.unwrap();
            assert!(model.sync_error.is_none(), "{:?}", model.sync_error);
            model
        }
    };
    let lib = |m: &ide_build::MavenModel| {
        let a = m.projects.iter().find(|p| p.artifact_id == "a").unwrap();
        let lib = a.dependencies.iter().find(|d| d.artifact_id == "lib").unwrap();
        lib.children.iter().map(|c| c.artifact_id.clone()).collect::<Vec<_>>()
    };

    // A sync is verified when it reads the repository files the one before it read.
    sync(false).await;
    assert!(lib(&sync(false).await).is_empty());
    ide_workspace::workspace::Workspace::save(&root, "Import", vec![a.clone(), b.clone()], false).unwrap();
    let imported = sync(true).await;
    assert_eq!(lib(&imported), lib(&sync(false).await));

    install_lib(&repo, COMMONS_IO);
    ide_workspace::workspace::Workspace::save(&root, "Import", vec![a.clone(), b.clone(), c.clone()], false).unwrap();
    let imported = sync(true).await;
    let full = sync(false).await;
    assert_eq!(lib(&full), ["commons-io"]);
    assert_eq!(lib(&imported), lib(&full), "imported {:?}, full import {:?}", lib(&imported), lib(&full));
}

/// The launch classpath must come from the runner JDK, not the JDK that happened
/// to load the language-server model: JDK-activated profiles can select a
/// different dependency classifier. Use real Maven so this covers the scenario
/// rather than only the probe arguments.
#[test]
#[ignore = "project smoke: needs Maven and a JDK"]
fn maven_launch_classpath_uses_the_runner_jdk_classifier() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let java_home = PathBuf::from(std::env::var("JAVA_HOME").expect("JAVA_HOME"));
    let release = std::fs::read_to_string(java_home.join("release")).unwrap();
    let version = release
        .lines()
        .find_map(|line| line.strip_prefix("JAVA_VERSION=\""))
        .and_then(|line| line.strip_suffix('"'))
        .expect("JAVA_VERSION in release");
    let major = version.strip_prefix("1.").unwrap_or(version).split(['.', '_']).next().unwrap().parse::<u32>().unwrap();
    let jar = java_home.join(if cfg!(windows) { "bin/jar.exe" } else { "bin/jar" });
    let jars = root.join("libs");
    let staging = root.join("empty");
    std::fs::create_dir_all(&jars).unwrap();
    std::fs::create_dir_all(&staging).unwrap();
    for name in ["api-jdk8.jar", "api-jdk9.jar"] {
        let status = std::process::Command::new(&jar)
            .args(["cf"])
            .arg(jars.join(name))
            .arg(".")
            .current_dir(&staging)
            .status()
            .unwrap();
        assert!(status.success());
    }
    std::fs::write(
        root.join("pom.xml"),
        r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
          <modelVersion>4.0.0</modelVersion>
          <groupId>demo</groupId><artifactId>jdk-classifier</artifactId><version>1</version>
          <profiles>
            <profile><id>jdk8</id><activation><jdk>1.8</jdk></activation><dependencies>
              <dependency><groupId>demo</groupId><artifactId>api</artifactId><version>1</version><classifier>jdk8</classifier>
                <scope>system</scope><systemPath>${project.basedir}/libs/api-jdk8.jar</systemPath></dependency>
            </dependencies></profile>
            <profile><id>jdk9</id><activation><jdk>[9,)</jdk></activation><dependencies>
              <dependency><groupId>demo</groupId><artifactId>api</artifactId><version>1</version><classifier>jdk9</classifier>
                <scope>system</scope><systemPath>${project.basedir}/libs/api-jdk9.jar</systemPath></dependency>
            </dependencies></profile>
          </profiles>
        </project>"#,
    )
    .unwrap();
    let cache = root.join("cache");
    let mut model = ide_build::load(root, &cache, None);
    for project in &mut model.maven.as_mut().unwrap().projects {
        project.env.insert("JAVA_HOME".into(), java_home.to_string_lossy().into_owned());
    }
    let classpath = ide_build::compile::module_classpath(
        root,
        &model,
        root,
        false,
        None,
        &root.join("classpath-cache"),
        &ide_core::CancellationToken::new(),
    )
    .unwrap();
    let expected = if major <= 8 { "api-jdk8.jar" } else { "api-jdk9.jar" };
    let other = if major <= 8 { "api-jdk9.jar" } else { "api-jdk8.jar" };
    assert!(classpath.contains(expected), "{classpath}");
    assert!(!classpath.contains(other), "{classpath}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs Gradle and a JDK"]
async fn gradle_sync() {
    let model = sync("kotlin-gradle", ide_build::BuildTool::Gradle).await;
    assert_eq!(model.gradle.len(), 1, "one independent Gradle build");
    let gradle = &model.gradle[0];
    assert_eq!(gradle.sync_error, None);
    assert!(gradle.synced_at.is_some());
    let tasks: Vec<&str> = gradle.projects[0].tasks.iter().map(|t| t.name.as_str()).collect();
    // The build's own tasks: the application and Kotlin plugins' too.
    for task in ["run", "compileKotlin", "test"] {
        assert!(tasks.contains(&task), "no {task} in {tasks:?}");
    }
}

/// `fixtures/android-app` without `local.properties`: the SDK reaches Gradle as `ANDROID_HOME` only
/// through the project environment; the sync reports both modules, and switching the build
/// variant moves the source roots.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs Gradle 8.13–8.14, a JDK 17+ and an Android SDK with platforms;android-36"]
async fn android_gradle_sync() {
    let p = open("android-app").await;
    let _ = std::fs::remove_file(p.root.join("local.properties"));
    let sdk = ide_core::project_env::for_dir(&p.root)
        .iter()
        .find(|(k, _)| k == "ANDROID_HOME")
        .and_then(|(_, v)| v.clone())
        .expect("an Android SDK (ANDROID_HOME or the default folder)");
    let sync = async || {
        let progress = ops::Channel::new(|_: ide_build::SyncProgress| {});
        let model = ops::build::build_sync(
            &p.host,
            WINDOW,
            ide_build::BuildTool::Gradle,
            ide_core::RequestId(1),
            false,
            vec![],
            None,
            progress,
            false,
            false,
        )
        .await
        .unwrap()
        .expect("a Gradle sync returns the workspace model");
        assert_eq!(model.gradle[0].sync_error, None, "SDK {sdk:?}");
        ops::build::android_modules(&p.host, WINDOW).await.unwrap()
    };
    let first = sync().await;

    // With Isolated Projects the modules are the same. The settings script counts the configurations.
    let files = ["settings.gradle.kts", "gradle.properties"].map(|f| p.root.join(f));
    let [settings, properties] = files.each_ref().map(|f| std::fs::read_to_string(f).unwrap());
    let counting = format!("{settings}\njava.io.File(settingsDir, \"configured.txt\").appendText(\"x\")\n");
    let isolated = "org.gradle.configuration-cache=true\norg.gradle.unsafe.isolated-projects=true\n";
    std::fs::write(&files[1], format!("{properties}\n{isolated}")).unwrap();
    let configured = || std::fs::read_to_string(p.root.join("configured.txt")).unwrap().len();
    // AGP 8 breaks the rules for an app depending on a library: tried once, then read without them.
    std::fs::write(&files[0], &counting).unwrap();
    assert_eq!(format!("{:?}", sync().await), format!("{first:?}"));
    assert_eq!(configured(), 2);
    assert_eq!(format!("{:?}", sync().await), format!("{first:?}"));
    assert_eq!(configured(), 3);
    // The library alone keeps them: the second sync reuses the configuration cache.
    std::fs::write(&files[0], counting.replace("\":app\", ", "")).unwrap();
    for _ in 0..2 {
        assert_eq!(format!("{:?}", sync().await), format!("{:?}", &first[1..]));
        assert_eq!(configured(), 4);
    }
    std::fs::write(&files[0], settings).unwrap();
    std::fs::write(&files[1], properties).unwrap();
    sync().await;

    let modules = ops::build::android_modules(&p.host, WINDOW).await.unwrap();
    let selected: Vec<_> = modules.iter().map(|m| (m.path.as_str(), m.selected.as_str())).collect();
    assert_eq!(selected, [(":app", "freeDebug"), (":core", "debug")]);
    assert_eq!(modules[0].launcher_activity.as_deref(), Some("com.example.notes.MainActivity"));
    let status = ops::build::android_sdk_status(&p.host, WINDOW).await.unwrap();
    assert_eq!(status.missing, Vec::<String>::new(), "{status:?}");

    let kind = |roots: &[ide_workspace::roots::SourceFolder], path: &str| {
        roots.iter().find(|r| r.path == path).map(|r| r.kind)
    };
    let roots = ops::project::project_roots(&p.host, WINDOW).unwrap().roots;
    assert_eq!(kind(&roots, "app/src/free/kotlin"), Some(RootKind::Source));
    assert_eq!(kind(&roots, "app/src/debug/kotlin"), Some(RootKind::Source));
    assert_eq!(kind(&roots, "app/src/androidTest/kotlin"), Some(RootKind::Test));
    assert_eq!(kind(&roots, "app/src/paid/kotlin"), None, "another variant's folder");
    assert_eq!(kind(&roots, "app/src/release/res"), None);

    ops::project::settings_set(
        &p.host,
        WINDOW,
        ide_workspace::settings::SettingsScope::Project,
        "languages.android.buildVariants".into(),
        r#"{":app":"paidRelease"}"#.into(),
    )
    .unwrap();
    let roots = ops::project::project_roots(&p.host, WINDOW).unwrap().roots;
    assert_eq!(kind(&roots, "app/src/paid/kotlin"), Some(RootKind::Source));
    assert_eq!(kind(&roots, "app/src/release/res"), Some(RootKind::Resources));
    assert_eq!(kind(&roots, "app/src/free/kotlin"), None);
    assert_eq!(kind(&roots, "app/src/androidTest/kotlin"), None, "release is not the test build type");
    let app = ops::build::android_modules(&p.host, WINDOW).await.unwrap().remove(0);
    assert_eq!(app.assemble_task.as_deref(), Some(":app:assemblePaidRelease"));
    assert_eq!(app.application_id.as_deref(), Some("com.example.notes"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs python3"]
async fn python_venv() {
    let p = open("python-app").await;
    let made = std::process::Command::new("python3").args(["-m", "venv", ".venv"]).current_dir(&p.root).status();
    assert!(made.unwrap().success());
    // The project's virtualenv: listed first, and the interpreter the project uses.
    let found = ops::sdk::sdk_detect(&p.host, WINDOW, ide_sdk::SdkKind::Python).await.unwrap();
    assert_eq!(found.first().map(|s| s.source.as_str()), Some("venv"), "{found:?}");
    let effective = ops::sdk::sdk_python_effective(&p.host, WINDOW, None).await.unwrap().expect("an interpreter");
    assert!(effective.starts_with(p.root.join(".venv")), "{effective:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "project smoke: needs JDK 21"]
async fn jdk() {
    let p = open("java-app").await;
    let found = ops::sdk::sdk_detect(&p.host, WINDOW, ide_sdk::SdkKind::Jdk).await.unwrap();
    assert!(found.iter().any(|s| s.version.as_deref().is_some_and(|v| v.starts_with("21"))), "{found:?}");
}
