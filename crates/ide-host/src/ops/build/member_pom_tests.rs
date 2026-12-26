//! Requests on a POM of a workspace member use that member's Maven settings.

use super::*;
use crate::HostConfig;
use ide_workspace::workspace::Workspace;
use std::sync::atomic::{AtomicU32, Ordering};

fn write(path: PathBuf, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// The members' POM: its parent and the parent's managed versions are only in the local repository.
const POM: &str = "<project>
  <parent>
    <groupId>com.ext</groupId>
    <artifactId>base</artifactId>
    <version>1</version>
    <relativePath/>
  </parent>
  <groupId>demo</groupId>
  <artifactId>app</artifactId>
  <packaging>pom</packaging>
  <modules>
    <module>core</module>
    <module>shared</module>
  </modules>
  <dependencies>
    <dependency>
      <groupId>com.ext</groupId>
      <artifactId>lib</artifactId>
    </dependency>
    <dependency>
      <groupId>com.ext</groupId>
      <artifactId>by-jdk</artifactId>
    </dependency>
    <dependency>
      <groupId>com.ext</groupId>
      <artifactId>${ticked}</artifactId>
    </dependency>
    <dependency>
      <groupId>demo</groupId>
      <artifactId>core</artifactId>
      <version>1</version>
    </dependency>
    <dependency>
      <groupId>com.ext</groupId>
      <artifactId>lib</artifactId>
      <version></version>
    </dependency>
  </dependencies>
  <profiles>
    <profile>
      <id>ticked</id>
      <properties><ticked>lib</ticked></properties>
    </profile>
  </profiles>
</project>
";

struct Fixture {
    _temp: tempfile::TempDir,
    base: PathBuf,
    window: PathBuf,
    members: Vec<PathBuf>,
    host: Host,
    requests: AtomicU32,
}

impl Fixture {
    /// A window with the members `first`, `second` and `first/nested`, in the workspace's folder
    /// (`inside`) or next to it. Member `i` has its own JDK and its own repository, which holds
    /// `com.ext:lib` in version `i + 1`.0; the profile `ticked` is checked for `second` only.
    fn new(inside: bool) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let window = base.join("window");
        // The network stays out of it: only the local repositories answer.
        write(
            base.join("config/settings.toml"),
            &format!(
                "[toolDownloads]\nconfiguredRegistriesOnly = true\n[languages.java.maven]\nuserSettings = \"{}\"\n",
                slashes(&base.join("settings.xml"))
            ),
        );
        write(base.join("settings.xml"), "<settings/>");
        repository(&base.join("window-repo"), "9.0");
        write(
            window.join(".openidea/settings.toml"),
            &format!("[languages.java.maven]\nlocalRepository = \"{}\"\n", slashes(&base.join("window-repo"))),
        );
        let members: Vec<_> = ["first", "second", "first/nested"]
            .iter()
            .map(|name| if inside { window.join(name) } else { base.join(name) })
            .collect();
        for (i, member) in members.iter().enumerate() {
            let (repo, jdk) = (base.join(format!("repo-{i}")), base.join(format!("jdk-{i}")));
            repository(&repo, &format!("{}.0", i + 1));
            write(jdk.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" }), "");
            write(jdk.join("release"), &format!("JAVA_VERSION=\"{}\"\n", [17, 21, 17][i]));
            write(
                member.join(".openidea/settings.toml"),
                &format!(
                    "[languages.java]\njdk = \"{}\"\n[languages.java.maven]\nlocalRepository = \"{}\"\n",
                    slashes(&jdk),
                    slashes(&repo)
                ),
            );
            write(member.join("pom.xml"), POM);
            write(member.join("core/pom.xml"), &module("core"));
        }
        Workspace::save(&window, "Window", members.clone(), true).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &window).unwrap();
        let second = workspace::scope_for(&project, &members[1].join("pom.xml")).unwrap();
        ide_build::save_maven_profiles(&second.cache, &["ticked".into()]).unwrap();
        Self { _temp: temp, base, window, members, host, requests: AtomicU32::new(1) }
    }

    fn request(&self) -> RequestId {
        RequestId(self.requests.fetch_add(1, Ordering::Relaxed))
    }

    async fn goto(&self, pom: &Path, needle: &str) -> Option<PathBuf> {
        goto(&self.host, pom, needle).await
    }

    async fn complete(&self, file: PathBuf, offset: usize) -> Vec<String> {
        let doc = self.host.project("main").unwrap().documents.open(&file).unwrap().id;
        let found = maven_dependency_completion(&self.host, "main", doc, offset as u32, self.request()).await.unwrap();
        found.unwrap().options.into_iter().map(|o| format!("{} {}", o.label, o.version.unwrap_or_default())).collect()
    }
}

async fn goto(host: &Host, pom: &Path, needle: &str) -> Option<PathBuf> {
    let text = std::fs::read_to_string(pom).unwrap();
    let before = &text[..text.find(needle).unwrap() + needle.len()];
    let pos = Pos::new(before.matches('\n').count() as u32, (before.len() - before.rfind('\n').unwrap() - 1) as u32);
    maven_goto_declaration(host, "main", slashes(pom), pos).await.unwrap().map(|found| found.path)
}

/// [`POM`] with a dependency on `demo:{name}:1` instead of `demo:core:1`.
fn naming(name: &str) -> String {
    POM.replace("<artifactId>core<", &format!("<artifactId>{name}<"))
}

fn module(name: &str) -> String {
    format!("<project><groupId>demo</groupId><artifactId>{name}</artifactId><version>1</version></project>")
}

/// A local repository with `com.ext:base:1`, which manages `com.ext:lib` in `version`.
fn repository(repo: &Path, version: &str) {
    write(
        repo.join("com/ext/base/1/base-1.pom"),
        &format!(
            "<project><groupId>com.ext</groupId><artifactId>base</artifactId><version>1</version>\
             <properties><inherited>1</inherited></properties>\
             <dependencyManagement><dependencies><dependency><groupId>com.ext</groupId><artifactId>lib</artifactId>\
             <version>{version}</version></dependency></dependencies></dependencyManagement>\
             <profiles><profile><id>new-jdk</id><activation><jdk>[21,22)</jdk></activation><dependencyManagement>\
             <dependencies><dependency><groupId>com.ext</groupId><artifactId>by-jdk</artifactId><version>21</version>\
             </dependency></dependencies></dependencyManagement></profile></profiles></project>"
        ),
    );
    write(
        repo.join(format!("com/ext/lib/{version}/lib-{version}.pom")),
        "<project><artifactId>lib</artifactId></project>",
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pom_navigation_uses_the_owning_member() {
    for inside in [true, false] {
        let f = Fixture::new(inside);
        for (i, member) in f.members.iter().enumerate() {
            let (pom, repo) = (member.join("pom.xml"), f.base.join(format!("repo-{i}")));
            let parent = f.goto(&pom, "<artifactId>base").await;
            assert_eq!(parent, Some(repo.join("com/ext/base/1/base-1.pom")));
            let version = format!("{}.0", i + 1);
            let lib = f.goto(&pom, "<artifactId>lib").await;
            assert_eq!(lib, Some(repo.join(format!("com/ext/lib/{version}/lib-{version}.pom"))));
            // Every member has a `demo:core:1`.
            assert_eq!(f.goto(&pom, "<artifactId>core").await, Some(member.join("core/pom.xml")));
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pom_navigation_reaches_the_other_modules_of_the_window() {
    for inside in [true, false] {
        let f = Fixture::new(inside);
        let (first, second) = (&f.members[0], &f.members[1]);
        // A project in the workspace's folder that is no member, with a module in a member.
        let other = f.window.join("other/pom.xml");
        let listed = if inside { "../first/listed" } else { "../../first/listed" };
        write(other.clone(), &naming("shared").replace("<module>core<", &format!("<module>{listed}<")));
        write(second.join("shared/pom.xml"), &module("shared"));
        write(first.join("listed/pom.xml"), &module("listed"));
        let pom = first.join("pom.xml");
        for (name, target) in [
            // The search from the workspace's folder doesn't reach a member next to it.
            ("shared", inside.then(|| second.join("shared/pom.xml"))),
            ("listed", Some(first.join("listed/pom.xml"))),
        ] {
            write(pom.clone(), &naming(name));
            assert_eq!(f.goto(&pom, &format!("<artifactId>{name}")).await, target);
        }
    }
}

/// The parent `relativePath` leads to wins over another POM with its coordinates.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_parent_beside_the_member_wins_over_modules_with_its_coordinates() {
    for inside in [true, false] {
        for in_window in [true, false] {
            let f = Fixture::new(inside);
            let first = &f.members[0];
            let twin = if in_window { f.window.join("other/pom.xml") } else { first.join("core/pom.xml") };
            let parent = first.parent().unwrap().join("real-parent/pom.xml");
            for pom in [&twin, &parent] {
                write(
                    pom.clone(),
                    "<project><groupId>com.ext</groupId><artifactId>base</artifactId><version>1</version></project>",
                );
            }
            let pom = first.join("pom.xml");
            write(pom.clone(), &POM.replace("<relativePath/>", "<relativePath>../real-parent/pom.xml</relativePath>"));
            assert_eq!(f.goto(&pom, "<artifactId>base").await, Some(parent), "in_window: {in_window}");
        }
    }
}

/// With projects attached, the folder a plugin excludes in the window's own project stays out.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_excluded_folder_of_the_primary_project_has_no_modules() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (primary, attached) = (base.join("primary"), base.join("attached"));
    write(primary.join("kept/pom.xml"), &module("kept"));
    write(primary.join("scratch/pom.xml"), &module("ghost"));
    std::fs::create_dir_all(&attached).unwrap();
    Workspace::attach(&primary, "Primary", vec![primary.clone(), attached]).unwrap();
    let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
    let project = host.open_project("main", &primary).unwrap();
    let excluded =
        ide_core::settings::ProjectStructureSettings { excluded: vec!["scratch".into()], ..Default::default() };
    assert!(project.settings.set_contribution("plugin", excluded));
    let pom = primary.join("app/pom.xml");
    for (name, target) in [("kept", Some(primary.join("kept/pom.xml"))), ("ghost", None)] {
        write(pom.clone(), &naming(name));
        assert_eq!(goto(&host, &pom, &format!("<artifactId>{name}")).await, target);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn managed_versions_follow_the_members_jdk_and_repository() {
    for inside in [true, false] {
        let f = Fixture::new(inside);
        for (i, member) in f.members.iter().enumerate() {
            let pom = slashes(&member.join("pom.xml"));
            let managed = maven_managed_declarations(&f.host, "main", pom, f.request()).await.unwrap();
            let mut versions: Vec<_> = managed.iter().filter_map(|m| m.version.clone()).collect();
            versions.dedup();
            let lib = format!("{}.0", i + 1);
            // The parent's profile for JDK 21 manages another library.
            assert_eq!(versions, if i == 1 { vec![lib.clone(), "21".into(), lib] } else { vec![lib] });
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn duplicates_follow_the_members_checked_profiles() {
    for inside in [true, false] {
        let f = Fixture::new(inside);
        let mut found = Vec::new();
        for member in &f.members {
            let pom = slashes(&member.join("pom.xml"));
            found.push(maven_duplicate_dependencies(&f.host, "main", pom, f.request()).await.unwrap().len());
        }
        // `lib` twice, and a third time through the profile's property.
        assert_eq!(found, [2, 3, 2]);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn completion_uses_the_owning_member() {
    let version_at = POM.rfind("<version>").unwrap() + "<version>".len();
    let artifact_at = POM.find("<artifactId>lib").unwrap() + "<artifactId>lib".len();
    for inside in [true, false] {
        let f = Fixture::new(inside);
        for (i, member) in f.members.iter().enumerate() {
            let version = format!("{}.0", i + 1);
            assert_eq!(f.complete(member.join("pom.xml"), version_at).await, [format!("{version} ")]);
            let artifacts = f.complete(member.join("pom.xml"), artifact_at).await;
            assert!(artifacts.contains(&format!("lib {version}")), "{artifacts:?}");
        }
    }
}

/// A POM in no member (a parent opened from a local repository) keeps the window's settings.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pom_outside_the_members_keeps_the_window_settings() {
    for inside in [true, false] {
        let f = Fixture::new(inside);
        let pom = f.base.join("elsewhere/pom.xml");
        write(pom.clone(), POM);
        let expected = Some(f.base.join("window-repo/com/ext/base/1/base-1.pom"));
        assert_eq!(f.goto(&pom, "<artifactId>base").await, expected);
        // So does a path that starts in one member and leads to another's file.
        let (first, second) = (&f.members[0], &f.members[1]);
        assert_eq!(f.goto(&first.join("../second/pom.xml"), "<artifactId>base").await, expected);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(second.join("core"), first.join("alias")).unwrap();
            assert_eq!(f.goto(&first.join("alias/../pom.xml"), "<artifactId>base").await, expected);
        }
        #[cfg(windows)]
        let _ = second;
    }
}

/// A workspace file broken while the window is open leaves POMs with the window's settings.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unreadable_workspace_keeps_the_window_settings() {
    let version_at = POM.rfind("<version>").unwrap() + "<version>".len();
    for inside in [true, false] {
        let f = Fixture::new(inside);
        write(f.window.join(ide_workspace::workspace::FILE), "{");
        let pom = f.members[0].join("pom.xml");
        assert_eq!(f.complete(pom.clone(), version_at).await, ["9.0 "]);
        let expected = Some(f.base.join("window-repo/com/ext/base/1/base-1.pom"));
        assert_eq!(f.goto(&pom, "<artifactId>base").await, expected);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resource_placeholder_uses_the_owning_member() {
    for inside in [true, false] {
        let f = Fixture::new(inside);
        write(
            f.members[0].join("pom.xml"),
            &POM.replace("<packaging>", "<properties><outer>1</outer></properties><packaging>"),
        );
        let (second, nested) = (&f.members[1], &f.members[2]);
        for (member, name, expected) in [
            (second, "ticked", Some(second.join("pom.xml"))),
            (second, "inherited", Some(f.base.join("repo-1/com/ext/base/1/base-1.pom"))),
            // The POMs up to the workspace's folder count, as in a single project.
            (nested, "outer", inside.then(|| f.members[0].join("pom.xml"))),
        ] {
            let resource = member.join(format!("core/src/main/resources/{name}.properties"));
            write(resource.clone(), &format!("value=@{name}@\n"));
            let doc = f.host.project("main").unwrap().documents.open(&resource).unwrap().id;
            let found = crate::ops::maven_placeholder::definition(&f.host, "main", doc, Pos::new(0, 8)).await;
            assert_eq!(found.map(|found| found.path.to_path_buf()), expected, "{name}");
        }
    }
}
