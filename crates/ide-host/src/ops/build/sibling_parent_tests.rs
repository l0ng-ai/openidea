//! A project takes a parent POM that isn't installed from another project open in the window.

use super::*;
use crate::HostConfig;
use ide_workspace::workspace::Workspace;

fn write(path: PathBuf, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// The parent POM, with the Java release its children inherit.
fn parent(release: u32) -> String {
    format!(
        "<project><modelVersion>4.0.0</modelVersion><groupId>com.acme</groupId><artifactId>base</artifactId>\
         <version>1</version><packaging>pom</packaging>\
         <properties><maven.compiler.release>{release}</maven.compiler.release></properties></project>"
    )
}

const CHILD: &str = "<project><modelVersion>4.0.0</modelVersion>\
    <parent><groupId>com.acme</groupId><artifactId>base</artifactId><version>1</version><relativePath/></parent>\
    <artifactId>app</artifactId></project>";

#[derive(Clone, Copy, Debug)]
enum Shape {
    /// Both projects are in the folder of a workspace.
    Inside,
    /// Both are next to the workspace's folder.
    Outside,
    /// The parent's project is attached to the window of the other one.
    Attached,
}

const SHAPES: [Shape; 3] = [Shape::Inside, Shape::Outside, Shape::Attached];

/// A window with the project `app`, whose parent isn't installed, and the projects `others`.
struct Window {
    _temp: tempfile::TempDir,
    #[cfg(unix)]
    base: PathBuf,
    dir: PathBuf,
    host: Host,
}

impl Window {
    fn new(shape: Shape, others: &[&str], files: &[(&str, &str)]) -> Self {
        Self::with_app(shape, "app", others, files)
    }

    fn with_app(shape: Shape, app: &str, others: &[&str], files: &[(&str, &str)]) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let dir = if matches!(shape, Shape::Inside) { base.join("window") } else { base.clone() };
        write(
            base.join("config/settings.toml"),
            &format!(
                "[languages.java.maven]\nuserSettings = \"{0}/settings.xml\"\nlocalRepository = \"{0}/repo\"\n\
                 home = \"{0}/maven\"\n",
                slashes(&base)
            ),
        );
        write(base.join("settings.xml"), "<settings/>");
        write(dir.join(app).join("pom.xml"), CHILD);
        for (path, text) in files {
            write(dir.join(path), text);
        }
        let members: Vec<_> = std::iter::once(&app).chain(others).map(|name| dir.join(name)).collect();
        let root = if matches!(shape, Shape::Attached) { dir.join(app) } else { base.join("window") };
        match shape {
            Shape::Attached => Workspace::attach(&root, "Window", members.clone()).unwrap(),
            _ => Workspace::save(&root, "Window", members.clone(), true).unwrap(),
        };
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        for dir in members.iter().chain([&root]) {
            host.trust.decide(dir, true, false).unwrap();
        }
        host.open_project("main", &root).unwrap();
        Self {
            _temp: temp,
            #[cfg(unix)]
            base,
            dir,
            host,
        }
    }

    fn app(&self) -> ide_build::MavenProject {
        self.model().projects.into_iter().find(|p| p.artifact_id == "app").unwrap()
    }

    fn model(&self) -> ide_build::MavenModel {
        load_project(&self.host.project("main").unwrap(), &self.host.config_dir).unwrap().maven.unwrap()
    }

    /// Reloads with a Maven that resolves `com.acme:lib` for `app`.
    #[cfg(unix)]
    async fn sync(&self) {
        use std::os::unix::fs::PermissionsExt;
        let mvn = self.base.join("maven/bin/mvn");
        write(
            mvn.clone(),
            "#!/bin/sh\ncat <<'EOF'\n[INFO] --- dependency:3.8.1:tree (default-cli) @ app ---\n\
             [INFO] com.acme:app:jar:1\n[INFO] \\- com.acme:lib:jar:1:compile\nEOF\n",
        );
        std::fs::set_permissions(&mvn, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (tool, request, channel) = (BuildTool::Maven, RequestId(1), Channel::new(|_| {}));
        build_sync(&self.host, "main", tool, request, true, vec![], None, channel, false, false).await.unwrap();
    }

    /// Whether the last sync is out of date, and the dependencies `app` has from it.
    #[cfg(unix)]
    fn synced(&self) -> (bool, usize) {
        let model = self.model();
        (model.stale, model.projects.iter().find(|p| p.artifact_id == "app").unwrap().dependencies.len())
    }

    /// Where the parent of `app` was found, relative to the projects' folder.
    fn found(&self) -> Option<String> {
        let (_, pom) = self.app().local_parents.into_iter().next()?;
        Some(slashes(pom.strip_prefix(&self.dir).unwrap()))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_parent_in_another_open_project_is_found() {
    for shape in SHAPES {
        let window = Window::new(shape, &["base"], &[("base/pom.xml", &parent(21))]);
        assert_eq!(window.found().as_deref(), Some("base/pom.xml"), "{shape:?}");
        assert_eq!(window.app().java_version, Some(21), "{shape:?}");
    }
}

/// What it shows, the other projects, the files, and where the parent is found.
type Case<'a> = (&'a str, &'a [&'a str], &'a [(&'a str, &'a str)], Option<&'a str>);

const MAVEN_SETTINGS: &str = "[languages.java.maven]\n";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_an_unambiguous_parent_is_used() {
    let base = &parent(21);
    let aggregator =
        parent(21).replace("base", "a").replace("</project>", "<modules><module>b</module></modules></project>");
    let linked = |poms: &str| format!("{MAVEN_SETTINGS}linkedProjects = [{poms}]\n");
    let cases: [Case; 7] = [
        ("two projects have it", &["a", "b"], &[("a/pom.xml", base), ("b/pom.xml", base)], None),
        (
            "the project's own comes first",
            &["a"],
            &[("a/pom.xml", base), ("app/x/pom.xml", base), ("app/.openidea/settings.toml", &linked("\"x/pom.xml\""))],
            Some("app/x/pom.xml"),
        ),
        (
            "the project has two",
            &["a"],
            &[
                ("a/pom.xml", base),
                ("app/x/pom.xml", base),
                ("app/y/pom.xml", base),
                ("app/.openidea/settings.toml", &linked("\"x/pom.xml\", \"y/pom.xml\"")),
            ],
            None,
        ),
        (
            "unlinked there",
            &["a"],
            &[
                ("a/pom.xml", base),
                ("a/.openidea/settings.toml", &format!("{MAVEN_SETTINGS}unlinkedProjects = [\"pom.xml\"]\n")),
            ],
            None,
        ),
        (
            "settings that can't be read may unlink it",
            &["a"],
            &[("a/pom.xml", base), ("a/.openidea/settings.toml", "[languages.java.maven\n")],
            None,
        ),
        (
            "a project lists the POM another one unlinked",
            &["a", "a/b"],
            &[
                ("a/pom.xml", &aggregator),
                ("a/b/pom.xml", base),
                ("a/b/.openidea/settings.toml", &format!("{MAVEN_SETTINGS}unlinkedProjects = [\"pom.xml\"]\n")),
            ],
            None,
        ),
        (
            "one POM of a project in another project",
            &["a", "a/b"],
            &[("a/pom.xml", &aggregator), ("a/b/pom.xml", base)],
            Some("a/b/pom.xml"),
        ),
    ];
    for (case, others, files, expected) in cases {
        let window = Window::new(Shape::Outside, others, files);
        assert_eq!(window.found().as_deref(), expected, "{case}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pom_above_the_project_follows_the_settings_of_its_own_project() {
    let unlinked = format!("{MAVEN_SETTINGS}unlinkedProjects = [\"pom.xml\"]\n");
    for (settings, expected) in [("", Some("outer/pom.xml")), (&*unlinked, None)] {
        let files = [("outer/pom.xml", &*parent(21)), ("outer/.openidea/settings.toml", settings)];
        let window = Window::with_app(Shape::Outside, "outer/app", &["outer"], &files);
        assert_eq!(window.found().as_deref(), expected, "{settings}");
    }
}

/// The POM of the project `outer`, which it unlinked, is the parent of the parent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_hidden_pom_above_the_project_is_no_parent_of_a_parent() {
    let unlinked = format!("{MAVEN_SETTINGS}unlinkedProjects = [\"pom.xml\"]\n");
    let (base, top) = (child_of_top(), parent(17).replace("base", "top"));
    for (settings, levels) in [("", 2), (&*unlinked, 1)] {
        let files = [("outer/pom.xml", &*top), ("outer/.openidea/settings.toml", settings), ("base/pom.xml", &*base)];
        let window = Window::with_app(Shape::Outside, "outer/app", &["outer", "base"], &files);
        assert_eq!(window.app().local_parents.len(), levels, "{settings}");
    }
}

/// The parent POM with a parent of its own.
fn child_of_top() -> String {
    parent(21).replacen(
        "<groupId>",
        "<parent><groupId>com.acme</groupId><artifactId>top</artifactId><version>1</version><relativePath/></parent><groupId>",
        1,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parents_of_parents_come_from_other_projects_too() {
    let base = child_of_top();
    let top = parent(17).replace("base", "top");
    let window = Window::new(Shape::Outside, &["base", "top"], &[("base/pom.xml", &base), ("top/pom.xml", &top)]);
    let found: Vec<_> = window.app().local_parents.into_iter().map(|(coordinates, _)| coordinates).collect();
    assert_eq!(found, ["com.acme:base:1", "com.acme:top:1"]);
}

/// Every load has to read the POMs the sync did: another list drops what the sync resolved.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sync_follows_the_parent_in_another_project() {
    for shape in SHAPES {
        let window = Window::new(shape, &["base"], &[("base/pom.xml", &parent(21))]);
        window.sync().await;
        assert_eq!(window.synced(), (false, 1), "{shape:?}");
        // As the launches load it.
        let project = window.host.project("main").unwrap();
        let scope = workspace::scope_for(&project, &window.dir.join("app/pom.xml")).unwrap();
        let model = load(&scope).maven.unwrap();
        assert_eq!((model.stale, model.projects[0].dependencies.len()), (false, 1), "{shape:?}");
        write(window.dir.join("base/pom.xml"), &parent(17));
        assert!(window.synced().0, "{shape:?}: the parent changed");
        write(window.dir.join("base/pom.xml"), &parent(21));
        assert_eq!(window.synced(), (false, 1), "{shape:?}");
        write(
            window.dir.join("base/.openidea/settings.toml"),
            &format!("{MAVEN_SETTINGS}unlinkedProjects = [\"pom.xml\"]\n"),
        );
        assert!(window.synced().0, "{shape:?}: the parent was unlinked");
    }
}

/// The parent is installed where Settings say, and the sync looks there as the loads do.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sync_finds_an_installed_parent_in_the_configured_repository() {
    let window = Window::new(Shape::Outside, &["base"], &[("base/pom.xml", &parent(21))]);
    write(window.base.join("repo/com/acme/base/1/base-1.pom"), &parent(17));
    // The load that opening the project started may still run and must not answer for the new file.
    ide_build::maven::invalidate_loads(&window.base);
    assert_eq!((window.found(), window.app().java_version), (None, Some(17)));
    window.sync().await;
    assert_eq!(window.synced(), (false, 1));
}

#[test]
fn a_sync_without_a_configured_repository_uses_the_default_one() {
    let temp = tempfile::tempdir().unwrap();
    // With a wrapper the settings of this machine's `mvn` don't count.
    std::fs::write(temp.path().join("mvnw"), "").unwrap();
    let scope = workspace::Scope::alone(temp.path().into(), temp.path().join("cache"), Settings::default());
    // CI names one in `MAVEN_OPTS`.
    let named = ide_sdk::apply::project_maven_repository(temp.path());
    assert_eq!(sync_options(&scope, &BuildModel::default(), false, &[]).maven_repo, named);
}
