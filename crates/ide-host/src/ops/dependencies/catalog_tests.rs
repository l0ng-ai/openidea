//! A Gradle version catalog is looked up with the build that declares it.

use super::*;
use crate::HostConfig;
use crate::ops::build::maven_dependency_completion;
use crate::rpc::Dispatcher;
use ide_workspace::workspace::Workspace;
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

const CATALOG: &str =
    "[versions]\nlib = \"1.0\"\n\n[libraries]\nlib = { module = \"com.ext:lib\", version.ref = \"lib\" }\n";

fn write(path: PathBuf, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Settings that import the catalog `file`.
fn importing(file: &str) -> String {
    format!(
        "dependencyResolutionManagement {{ versionCatalogs {{ create(\"deps\") {{ from(files(\"{file}\")) }} }} }}\n"
    )
}

/// A cached answer of one of the public repositories.
struct Cached(&'static str, &'static str);
impl DependencyVersionSource for Cached {
    fn id(&self) -> &'static str {
        self.0
    }
    fn cache_key(&self, coordinates: &str) -> Option<String> {
        Some(hashed_key(self.0, coordinates))
    }
    fn fetch(&self, _: &str, _: &CancellationToken) -> IdeResult<Vec<String>> {
        Ok(vec![self.1.into()])
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    window: PathBuf,
    first: PathBuf,
    second: PathBuf,
    host: Host,
    registries: bool,
    requests: AtomicU32,
}

impl Fixture {
    /// A window with the members `first` and `second`, in its folder (`inside`) or next to it. The
    /// window and each member have their own local repository and Gradle home, which hold
    /// `com.ext:lib` in 9.1 and 9.2, 1.1 and 1.2, 2.1 and 2.2.
    fn new(inside: bool, registries: bool) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let window = base.join("window");
        let parent = if inside { &window } else { &base };
        let (first, second) = (parent.join("first"), parent.join("second"));
        write(
            base.join("config/settings.toml"),
            &format!("[toolDownloads]\nconfiguredRegistriesOnly = {}\n", !registries),
        );
        for (dir, major) in [(&window, 9), (&first, 1), (&second, 2)] {
            let (repo, home) = (base.join(format!("repo-{major}")), base.join(format!("home-{major}")));
            write(repo.join(format!("com/ext/lib/{major}.1/lib-{major}.1.pom")), "<project/>");
            write(
                home.join(format!("caches/modules-2/files-2.1/com.ext/lib/{major}.2/0/lib-{major}.2.pom")),
                "<project/>",
            );
            write(repo.join(format!("com/ext/only-{major}/1/only-{major}-1.pom")), "<project/>");
            write(home.join("caches/modules-2/files-2.1/com.ext/catalog/1/0/catalog-1.toml"), CATALOG);
            write(
                dir.join(".openidea/settings.toml"),
                &format!(
                    "[languages.java.maven]\nlocalRepository = \"{}\"\n[languages.java.gradle]\nuserHome = \"{}\"\n",
                    slashes(&repo),
                    slashes(&home)
                ),
            );
        }
        Workspace::save(&window, "Window", vec![first.clone(), second.clone()], true).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &window).unwrap();
        Self { _temp: temp, window, first, second, host, registries, requests: AtomicU32::new(1) }
    }

    fn request(&self) -> RequestId {
        RequestId(self.requests.fetch_add(1, Ordering::Relaxed))
    }

    /// The versions offered for `com.ext:lib` in the catalog `file`; empty when it is not one.
    async fn versions(&self, file: &Path) -> Vec<String> {
        if !file.exists() {
            write(file.to_owned(), CATALOG);
        }
        let doc = self.host.project("main").unwrap().documents.open(file).unwrap().id;
        let all = dependency_versions(&self.host, "main", doc, None, self.request()).await.unwrap();
        if self.registries {
            // Completion would ask the network.
            return all.into_iter().flat_map(|found| found.versions).collect();
        }
        let at = CATALOG.find("ext:lib").unwrap() as u32 + 4;
        let completion = maven_dependency_completion(&self.host, "main", doc, at, self.request()).await.unwrap();
        let versions: Vec<String> = all.into_iter().flat_map(|found| found.versions).collect();
        // Completion agrees on what a catalog is and on the local repository.
        let mut only: Vec<_> =
            completion.into_iter().flat_map(|found| found.options).map(|option| option.label).collect();
        only.retain(|label| label.contains("only-"));
        let local = versions.last().map(|version| format!("only-{}", &version[..1]));
        assert_eq!(only.len(), local.iter().len(), "{} {only:?}", file.display());
        assert!(only.iter().zip(&local).all(|(label, local)| label.ends_with(local)), "{} {only:?}", file.display());
        versions
    }
}

const WINDOW: [&str; 2] = ["9.2", "9.1"];
const FIRST: [&str; 2] = ["1.2", "1.1"];
const SECOND: [&str; 2] = ["2.2", "2.1"];
const NONE: [&str; 0] = [];

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_single_project_reads_its_default_and_declared_catalogs() {
    let f = Fixture::new(true, false);
    std::fs::remove_file(f.window.join(ide_workspace::workspace::FILE)).unwrap();
    assert_eq!(f.versions(&f.window.join("gradle/libs.versions.toml")).await, WINDOW);
    write(f.window.join("settings.gradle.kts"), &importing("config/deps.toml"));
    assert_eq!(f.versions(&f.window.join("gradle/libs.versions.toml")).await, WINDOW);
    assert_eq!(f.versions(&f.window.join("config/deps.toml")).await, WINDOW);
    assert_eq!(f.versions(&f.window.join("config/other.toml")).await, NONE);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn members_read_their_own_catalogs() {
    for inside in [true, false] {
        let f = Fixture::new(inside, false);
        write(f.first.join("settings.gradle.kts"), &importing("config/first.toml"));
        write(f.second.join("settings.gradle"), &importing("config/second.toml"));
        for (dir, name, expected) in [(&f.first, "first", FIRST), (&f.second, "second", SECOND)] {
            assert_eq!(f.versions(&dir.join(format!("config/{name}.toml"))).await, expected);
            assert_eq!(f.versions(&dir.join("gradle/libs.versions.toml")).await, expected);
        }
        // Another build's name for a file here doesn't make it a catalog.
        assert_eq!(f.versions(&f.second.join("config/first.toml")).await, NONE);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_member_without_settings_uses_those_of_the_window() {
    for inside in [true, false] {
        let f = Fixture::new(inside, false);
        assert_eq!(f.versions(&f.first.join("gradle/libs.versions.toml")).await, WINDOW);
    }
}

/// The settings follow the build, also when another project of the window holds the file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_the_window_imports_from_a_member_belongs_to_the_window() {
    for (inside, file) in [(true, "first/config/deps.toml"), (false, "../first/config/deps.toml")] {
        let f = Fixture::new(inside, false);
        write(f.window.join("settings.gradle"), &importing(file));
        if !inside {
            write(f.first.join("settings.gradle"), &importing("other/deps.toml"));
        }
        assert_eq!(f.versions(&f.first.join("config/deps.toml")).await, WINDOW);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn versions_come_from_the_repositories_of_the_declaring_build() {
    for inside in [true, false] {
        let f = Fixture::new(inside, true);
        for source in [Cached("google-maven", "5.0"), Cached("maven-central-versions", "6.0")] {
            f.host.dependency_versions.versions(&source, "com.ext:lib", &CancellationToken::new()).unwrap();
        }
        let (local, google, central) =
            ("repositories { mavenLocal() }\n", "repositories { google() }\n", "repositories { mavenCentral() }\n");
        write(f.window.join("build.gradle"), local);
        let imports = ["deps.toml", "logic/inc.toml", "buildSrc/own.toml"].map(importing).concat();
        write(f.first.join("settings.gradle"), &("includeBuild(\"logic\")\n".to_owned() + &imports));
        write(f.first.join("build.gradle"), google);
        write(f.first.join("logic/settings.gradle"), "rootProject.name = \"logic\"\n");
        write(f.second.join("settings.gradle"), &("include(\"app\")\n".to_owned() + &importing("app/deps.toml")));
        write(f.second.join("build.gradle"), local);
        // A subproject with an empty settings script keeps its own repositories.
        write(f.second.join("app/settings.gradle"), "");
        write(f.second.join("app/build.gradle"), central);
        for (file, remote) in [
            (f.first.join("deps.toml"), "5.0"),
            (f.first.join("logic/inc.toml"), "5.0"),
            (f.first.join("buildSrc/own.toml"), "5.0"),
            (f.second.join("app/deps.toml"), "6.0"),
        ] {
            let versions = f.versions(&file).await;
            assert_eq!(versions.first().map(String::as_str), Some(remote), "{file:?} {versions:?}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_published_catalog_comes_from_the_gradle_home_of_its_build() {
    let dispatcher = Dispatcher::standard();
    for inside in [true, false] {
        let Fixture { _temp, window, first, second, host, .. } = Fixture::new(inside, false);
        for project in [&window, &first, &second] {
            host.set_project_trust(project, true, false).await.unwrap();
        }
        let host = Arc::new(host);
        let logic = first.join("logic");
        std::fs::create_dir_all(&logic).unwrap();
        // A client before `buildDir` sends none.
        for (dir, home) in [(None, 9), (Some(&window), 9), (Some(&first), 1), (Some(&logic), 1), (Some(&second), 2)] {
            let mut args = json!({ "coordinates": "com.ext:catalog:1" });
            if let Some(dir) = dir {
                args["buildDir"] = json!(slashes(dir));
            }
            let found = dispatcher
                .invoke(host.clone(), "main".into(), "gradle_published_catalog", args, Arc::new(|_| {}))
                .await
                .unwrap();
            let found = found.as_str().unwrap();
            assert!(found.contains(&format!("/home-{home}/")), "{dir:?} {found}");
        }
    }
}
