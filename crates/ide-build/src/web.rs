//! WAR modules and build-tool-owned archive resolution (including custom output names).
use crate::BuildModel;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::{collections::BTreeMap, fs, path::Path};

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WebArtifact {
    pub id: String,
    pub name: String,
    pub module: String,
    pub tool: String,
}

pub fn artifacts(root: &Path, model: &BuildModel) -> Vec<WebArtifact> {
    let mut out = Vec::new();
    if let Some(maven) = &model.maven {
        for p in maven.projects.iter().filter(|p| p.packaging == "war") {
            out.push(WebArtifact {
                id: format!("maven:{}", p.pom),
                name: p.artifact_id.clone(),
                module: p.dir.clone(),
                tool: "maven".into(),
            });
        }
    }
    for gradle in &model.gradle {
        for p in &gradle.projects {
            let script = p.build_file.as_ref().and_then(|f| fs::read_to_string(root.join(f)).ok()).unwrap_or_default();
            if p.tasks.iter().any(|t| t.name == "war") || crate::gradle::has_war_plugin(&script) {
                out.push(WebArtifact {
                    id: gradle_artifact_id(gradle, &p.path),
                    name: p.name.clone(),
                    module: p.dir.clone(),
                    tool: "gradle".into(),
                });
            }
        }
    }
    out
}

fn gradle_artifact_id(build: &crate::GradleModel, path: &str) -> String {
    if build.dir.is_empty() {
        format!("gradle:{path}")
    } else {
        format!("gradle:{}", serde_json::to_string(&(&build.dir, path)).unwrap())
    }
}

pub struct WebBuild {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    maven_project: Option<(Vec<String>, std::path::PathBuf)>,
}

impl WebBuild {
    /// Resolve the selected module's effective identity using the build's options and environment.
    /// Runs off the UI thread, before launching the reactor build.
    pub fn resolve_project(
        &mut self,
        root: &Path,
        env: &BTreeMap<String, String>,
        cancel: &CancellationToken,
    ) -> IdeResult<()> {
        let Some((args, output)) = &self.maven_project else {
            return Ok(());
        };
        if output.exists() {
            fs::remove_file(output)?;
        }
        let cwd = root.join(&self.cwd).canonicalize()?;
        let mut env = env.clone();
        if !env.iter().any(|(k, v)| k.eq_ignore_ascii_case("MAVEN_BASEDIR") && !v.is_empty()) {
            // -f changes Maven's .mvn search origin; keep the reactor's launcher settings.
            let base = cwd.ancestors().find(|p| p.join(".mvn").is_dir()).unwrap_or(&cwd);
            env.retain(|k, _| !k.eq_ignore_ascii_case("MAVEN_BASEDIR"));
            env.insert("MAVEN_BASEDIR".into(), base.to_string_lossy().into_owned());
        }
        let result = crate::process::run_with_env(&self.command, args, &cwd, &env, true, cancel, |_, _| {})?;
        if !result.success {
            return Err(IdeError::invalid(format!("Cannot resolve Maven WAR artifact: {}", result.text.trim())));
        }
        let id = fs::read_to_string(output)?;
        let parts: Vec<_> = id.trim().split(':').collect();
        if parts.len() != 4 || parts[2] != "war" || parts.iter().any(|s| s.is_empty()) {
            return Err(IdeError::invalid(format!("Cannot resolve Maven WAR artifact: {}", id.trim())));
        }
        let project = format!("{}:{}:{}", parts[0], parts[1], parts[3]);
        self.args.push(format!("-Dexpression=session.projectMap({project}).artifact.file"));
        self.maven_project = None;
        Ok(())
    }
}

fn groovy_literal(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// The options the last Maven build of an artifact ran with, one per line, in its records.
const BUILD_OPTIONS: &str = "artifact-options.txt";
/// First line of [`BUILD_OPTIONS`] while a clean build is due: it counts once the archive exists.
const CLEAN_BUILD: &str = "clean";

/// The Maven options that change what the artifact `id` is built from: profiles, properties and
/// settings. Not whether Maven is offline.
fn maven_build_options(model: &BuildModel, id: &str) -> String {
    let Some((maven, p)) = id
        .strip_prefix("maven:")
        .and_then(|pom| model.maven.as_ref().and_then(|m| Some((m, m.projects.iter().find(|p| p.pom == pom)?))))
    else {
        return String::new();
    };
    let top = crate::maven::reactor_for_pom(maven, &p.pom).unwrap_or(p);
    let options = top.options.iter().filter(|o| !matches!(o.as_str(), "-o" | "--offline"));
    options.map(String::as_str).collect::<Vec<_>>().join("\n")
}

/// Whether the last build of the artifact `id` recorded in `cache` used the options it has now, a
/// profile chosen in the Maven tool window among them. File times don't show that they changed.
pub fn built_with_current_options(model: &BuildModel, id: &str, cache: &Path) -> bool {
    let options = maven_build_options(model, id);
    match fs::read_to_string(cache.join(BUILD_OPTIONS)) {
        Ok(last) => {
            last == options || cache.join("artifact-path.txt").is_file() && last == format!("{CLEAN_BUILD}\n{options}")
        }
        // Built elsewhere, or before the options were recorded.
        Err(_) => options.is_empty(),
    }
}

pub fn build(root: &Path, model: &BuildModel, id: &str, cache: &Path) -> IdeResult<WebBuild> {
    fs::create_dir_all(cache)?;
    let clean = !built_with_current_options(model, id, cache);
    let manifest = cache.join("artifact-path.txt");
    // A failed build must never silently reuse an older archive manifest.
    if manifest.exists() {
        fs::remove_file(&manifest)?;
    }
    fs::write(cache.join("artifact-id.txt"), id)?;
    if let Some(pom) = id.strip_prefix("maven:") {
        let maven = model.maven.as_ref().ok_or_else(|| IdeError::invalid("Choose a Maven WAR module"))?;
        let p = maven
            .projects
            .iter()
            .find(|p| p.pom == pom && p.packaging == "war")
            .ok_or_else(|| IdeError::invalid("Choose a Maven WAR module"))?;
        let top = crate::maven::reactor_for_pom(maven, &p.pom).unwrap_or(p);
        let mut args = top.options.clone();
        if let Some(module) = crate::maven::module_selector(root, top, p) {
            args.extend(["-pl".into(), module, "-am".into()]);
        }
        // help:evaluate runs once, in the reactor's first project. Query the selected
        // POM's effective identity first; profiles and -D options can change its GAV.
        let output = cache.join("artifact-project.txt");
        let mut probe = top.options.clone();
        let evaluate = crate::maven::plugin_goal(
            "help:evaluate",
            crate::maven::local_repository_for(&top.options).as_deref(),
            crate::maven::maven_version(&top.command),
        );
        probe.extend([
            "-f".into(),
            root.join(&p.pom).to_string_lossy().into_owned(),
            evaluate.clone(),
            "-Dexpression=project.id".into(),
            format!("-Doutput={}", output.display()),
        ]);
        // Maven copies a resource only over an older one: the files of the profile used before would
        // stay in the archive. A file in use elsewhere doesn't fail the build.
        if clean {
            args.extend(["-Dmaven.clean.failOnError=false".into(), "clean".into()]);
        }
        let options = maven_build_options(model, id);
        fs::write(cache.join(BUILD_OPTIONS), if clean { format!("{CLEAN_BUILD}\n{options}") } else { options })?;
        args.extend(["-DskipTests".into(), "package".into(), evaluate, format!("-Doutput={}", manifest.display())]);
        return Ok(WebBuild {
            command: top.command.clone(),
            args,
            cwd: top.dir.clone(),
            env: p.env.clone(),
            maven_project: Some((probe, output)),
        });
    }
    if let Some(legacy_path) = id.strip_prefix("gradle:") {
        let identity = serde_json::from_str::<(String, String)>(legacy_path).ok();
        let (g, path) = match &identity {
            Some((dir, path)) => (model.gradle.iter().find(|g| g.dir == *dir), path.as_str()),
            None => (model.gradle.first(), legacy_path),
        };
        let g = g.ok_or_else(|| IdeError::invalid("Choose a Gradle WAR module"))?;
        if !artifacts(root, model).iter().any(|a| a.id == gradle_artifact_id(g, path)) {
            return Err(IdeError::invalid("Choose a Gradle WAR module"));
        }
        let script = cache.join("war.init.gradle");
        fs::write(
            &script,
            format!(
                r#"import org.gradle.util.GradleVersion
{}
def register = {{ p ->
    def artifact = {{ t ->
        t.dependsOn 'war'
        // Resolved here so the action holds no task or project (configuration cache).
        def war = p.tasks.getByName('war')
        // `archiveFile` is Gradle 5.1+, `archivePath` is gone in 8.0.
        def archive = war.hasProperty('archiveFile') ? war.archiveFile : war.archivePath
        def manifest = new File({})
        t.doLast {{
            def file = archive instanceof File ? archive : archive.get().asFile
            manifest.setText(file.absolutePath, 'UTF-8')
        }}
    }}
    // `register` is Gradle 4.9+.
    if (GradleVersion.current() >= GradleVersion.version('4.9')) p.tasks.register('openideaTomcatArtifact', artifact)
    else p.tasks.create('openideaTomcatArtifact', artifact)
}}
// After the project's own `afterEvaluate` callbacks, as with `projectsEvaluated`; init scripts also
// run in included builds, which may have a project at the same path.
if (isolated) gradle.lifecycle.afterProject {{ p -> if (p.path == {path} && p.gradle.parent == null) p.afterEvaluate {{ register(p) }} }}
else gradle.projectsEvaluated {{ register(gradle.rootProject.project({path})) }}
"#,
                crate::gradle::ISOLATED_PROJECTS_SCRIPT,
                groovy_literal(&manifest.to_string_lossy()),
                path = groovy_literal(path),
            ),
        )?;
        let task = format!("{}:openideaTomcatArtifact", path.trim_end_matches(':'));
        return Ok(WebBuild {
            command: g.command.clone(),
            args: vec!["--init-script".into(), script.to_string_lossy().into_owned(), task],
            cwd: g.dir.clone(),
            env: g.env.clone(),
            maven_project: None,
        });
    }
    Err(IdeError::invalid("Choose a WAR artifact"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn independent_war_modules_have_distinct_ids_and_build_in_their_own_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for dir in ["a", "b"] {
            std::fs::create_dir(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("build.gradle"), "plugins { id 'war' }").unwrap();
        }
        let settings = ide_core::settings::GradleSettings {
            linked_projects: Some(vec!["a".into(), "b".into()]),
            ..Default::default()
        };
        let model =
            crate::load_linked(root, &root.join("cache"), None, &Default::default(), &settings, &Default::default());
        let artifacts = super::artifacts(root, &model);
        assert_eq!(artifacts.len(), 2);
        assert_ne!(artifacts[0].id, artifacts[1].id);
        for (artifact, dir) in artifacts.iter().zip(["a", "b"]) {
            let plan = super::build(root, &model, &artifact.id, &root.join(format!("cache/{dir}"))).unwrap();
            assert_eq!(plan.cwd, dir);
        }
        assert_eq!(super::build(root, &model, "gradle::", &root.join("legacy")).unwrap().cwd, "a");
    }
    use super::*;
    #[test]
    fn maven_war_modules_use_resolved_artifact_file() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(tmp.path().join("pom.xml"), "<project><modelVersion>4.0.0</modelVersion><groupId>test</groupId><artifactId>web</artifactId><version>1</version><packaging>war</packaging><build><directory>custom</directory><finalName>renamed</finalName></build></project>").unwrap();
        let model = crate::load(tmp.path(), &tmp.path().join("cache"), None);
        let a = artifacts(tmp.path(), &model);
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].name, "web");
        let plan = build(tmp.path(), &model, &a[0].id, &tmp.path().join("base with spaces")).unwrap();
        let (probe, _) = plan.maven_project.as_ref().unwrap();
        assert!(probe.contains(&"-Dexpression=project.id".into()));
        assert!(probe.contains(&tmp.path().join("pom.xml").to_string_lossy().into_owned()));
        assert!(
            plan.args.iter().any(|a| a.ends_with("base with spaces/artifact-path.txt")
                || a.ends_with("base with spaces\\artifact-path.txt"))
        );
    }
    #[test]
    fn a_maven_war_is_built_clean_after_its_options_changed() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("base");
        fs::write(tmp.path().join("pom.xml"), "<project><groupId>test</groupId><artifactId>web</artifactId><version>1</version><packaging>war</packaging></project>").unwrap();
        let model = |options: &[&str]| {
            let mut model = crate::load(tmp.path(), &tmp.path().join("cache"), None);
            for p in &mut model.maven.as_mut().unwrap().projects {
                p.options = options.iter().map(|o| (*o).to_owned()).collect();
            }
            model
        };
        let id = "maven:pom.xml";
        let current = |options: &[&str]| built_with_current_options(&model(options), id, &base);
        let cleans = |options: &[&str]| {
            build(tmp.path(), &model(options), id, &base).unwrap().args.contains(&"clean".to_owned())
        };
        let succeed = || fs::write(base.join("artifact-path.txt"), "web.war").unwrap();

        // An archive built without the IDE counts for a project without options only.
        assert!(current(&[]) && !current(&["-Pprod"]));
        assert!(cleans(&["-Pdemo"]));
        succeed();
        assert!(current(&["-Pdemo"]) && current(&["-o", "-Pdemo"]));
        assert!(!cleans(&["-Pdemo"]));
        succeed();
        assert!(!current(&["-Pprod"]));
        // Still due after a build that failed.
        assert!(cleans(&["-Pprod"]) && !current(&["-Pprod"]) && cleans(&["-Pprod"]));
        succeed();
        assert!(current(&["-Pprod"]) && !cleans(&["-Pprod"]));
    }
    #[test]
    fn maven_module_build_includes_reactor_dependencies() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir_all(tmp.path().join("web")).unwrap();
        fs::write(tmp.path().join("pom.xml"), "<project><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>web</module></modules></project>").unwrap();
        fs::write(tmp.path().join("web/pom.xml"), "<project><parent><groupId>test</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>web</artifactId><packaging>war</packaging></project>").unwrap();
        let model = crate::load(tmp.path(), &tmp.path().join("cache"), None);
        let plan = build(tmp.path(), &model, "maven:web/pom.xml", &tmp.path().join("base")).unwrap();
        assert_eq!(plan.cwd, "");
        assert_eq!(&plan.args[..3], &["-pl", "web", "-am"]);
        assert!(
            plan.maven_project
                .as_ref()
                .unwrap()
                .0
                .contains(&tmp.path().join("web/pom.xml").to_string_lossy().into_owned())
        );
    }
    #[test]
    fn gradle_war_uses_archive_provider_and_ignores_comments() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(
            tmp.path().join("build.gradle.kts"),
            "plugins { war }\ntasks.war { archiveFileName.set(\"custom.war\") }",
        )
        .unwrap();
        let model = crate::load(tmp.path(), &tmp.path().join("cache"), None);
        let a = artifacts(tmp.path(), &model);
        assert_eq!(a.len(), 1);
        let plan = build(tmp.path(), &model, &a[0].id, &tmp.path().join("base")).unwrap();
        assert!(plan.args.contains(&":openideaTomcatArtifact".into()));
        assert!(fs::read_to_string(tmp.path().join("base/war.init.gradle")).unwrap().contains("? war.archiveFile :"));
        assert!(!crate::gradle::has_war_plugin("// plugins { war }"));
    }

    /// The WAR task's init script on a real Gradle, with and without Isolated Projects (#8261).
    #[test]
    fn gradle_war_artifact_builds_with_and_without_isolated_projects() {
        let Some((gradle, version)) = crate::gradle::test_gradle() else {
            eprintln!("skipped: needs JAVA_HOME and gradle (OPENIDEA_TEST_GRADLE)");
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let builds = crate::gradle::write_test_builds(
            &base,
            // The build realizes tasks early and applies the WAR plugin in `afterEvaluate`.
            "plugins { id 'java' }\ntasks.all {}\nafterEvaluate { apply plugin: 'war' }\n",
            "plugins { java }\ntasks.all {}\nafterEvaluate { apply(plugin = \"war\") }\n",
            &[("src/main/webapp/index.html", "war")],
        );
        for (root, isolated) in builds {
            // Before Gradle 8.8 the script keeps reading the project from the root, as before.
            if isolated && version < (8, 8) {
                continue;
            }
            let cache = root.join("cache");
            let mut model = crate::load(&root, &cache, None);
            model.gradle[0].command = gradle.to_string_lossy().into_owned();
            let id = artifacts(&root, &model).into_iter().find(|a| a.id.contains(":app")).expect("the app WAR").id;
            for pass in if isolated { &["miss", "hit"][..] } else { &["run"][..] } {
                let plan = build(&root, &model, &id, &cache).unwrap();
                let out = crate::gradle::run_test_gradle(&root, &plan.cwd, &plan.command, &plan.args)
                    .unwrap_or_else(|e| panic!("{pass}:\n{e}"));
                assert_eq!(out.contains("Reusing configuration cache."), *pass == "hit", "{out}");
                let war = fs::read_to_string(cache.join("artifact-path.txt")).unwrap();
                assert!(Path::new(&war).is_file() && war.ends_with(".war"), "{war}");
            }
        }
    }

    #[test]
    fn gradle_manifest_paths_preserve_windows_characters() {
        for path in [r"C:\工作 区\Tomcat's cache\artifact-path.txt", r"\\server\share\artifact-path.txt"] {
            let literal = groovy_literal(path);
            assert_eq!(literal[1..literal.len() - 1].replace("\\'", "'").replace("\\\\", "\\"), path);
        }
    }

    #[test]
    fn gradle_root_and_nested_modules_write_utf8_archive_paths() {
        for module in [":", ":apps:timesheet"] {
            let tmp = tempfile::tempdir().unwrap();
            let dir = if module == ":" { "" } else { "apps/timesheet" };
            fs::create_dir_all(tmp.path().join(dir)).unwrap();
            fs::write(tmp.path().join("settings.gradle"), "rootProject.name = 'timesheet'\ninclude 'apps:timesheet'")
                .unwrap();
            fs::write(tmp.path().join(dir).join("build.gradle"), "plugins { id 'war' }").unwrap();
            let model = crate::load(tmp.path(), &tmp.path().join("cache"), None);
            let cache = tmp.path().join("工作 cache");
            let plan = build(tmp.path(), &model, &format!("gradle:{module}"), &cache).unwrap();
            assert!(plan.args.contains(&format!("{}:openideaTomcatArtifact", module.trim_end_matches(':'))));
            let script = fs::read_to_string(cache.join("war.init.gradle")).unwrap();
            assert!(script.contains(&format!("rootProject.project('{}')", module)));
            assert!(script.contains("manifest.setText(file.absolutePath, 'UTF-8')"));
            // `archiveFile` is Gradle 5.1+, `register` 4.9+ (#3864).
            assert!(
                script.contains(": war.archivePath") && script.contains("else p.tasks.create('openideaTomcatArtifact'")
            );
            // The configuration cache can't serialize a task or project the action refers to.
            let action = &script[script.find("doLast").unwrap()..script.find("// `register`").unwrap()];
            assert!(!action.contains("p.") && !action.contains("war."), "{action}");
        }
    }

    #[test]
    fn maven_sibling_reactor_builds_war_through_aggregator_with_relative_pl() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["parent", "common", "app"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(
            root.join("parent/pom.xml"),
            "<project><modelVersion>4.0.0</modelVersion><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>../common</module><module>../app</module></modules></project>",
        )
        .unwrap();
        fs::write(
            root.join("common/pom.xml"),
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>common</artifactId></project>",
        )
        .unwrap();
        fs::write(
            root.join("app/pom.xml"),
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>app</artifactId><packaging>war</packaging><dependencies><dependency><groupId>test</groupId><artifactId>common</artifactId><version>1</version></dependency></dependencies></project>",
        )
        .unwrap();

        let model = crate::load(root, &root.join("cache"), None);
        let a = artifacts(root, &model);
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].id, "maven:app/pom.xml");

        let plan = build(root, &model, &a[0].id, &root.join("base")).unwrap();
        assert_eq!(plan.cwd, "parent");
        assert_eq!(&plan.args[..3], &["-pl", "../app", "-am"]);
        let (probe, _) = plan.maven_project.as_ref().unwrap();
        assert!(probe.contains(&root.join("app/pom.xml").to_string_lossy().into_owned()));
    }

    #[test]
    fn maven_subfolder_aggregator_builds_root_war_with_parent_pl() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["parent", "common"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(
            root.join("pom.xml"),
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><relativePath>parent/pom.xml</relativePath></parent><artifactId>app</artifactId><packaging>war</packaging></project>",
        )
        .unwrap();
        fs::write(
            root.join("parent/pom.xml"),
            "<project><modelVersion>4.0.0</modelVersion><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>../</module><module>../common</module></modules></project>",
        )
        .unwrap();
        fs::write(
            root.join("common/pom.xml"),
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>common</artifactId></project>",
        )
        .unwrap();

        let settings =
            ide_core::settings::MavenSettings { linked_projects: vec!["parent/pom.xml".into()], ..Default::default() };
        let model =
            crate::load_linked(root, &root.join("cache"), None, &settings, &Default::default(), &Default::default());
        let plan = build(root, &model, "maven:pom.xml", &root.join("base")).unwrap();
        assert_eq!(plan.cwd, "parent");
        assert_eq!(&plan.args[..3], &["-pl", "..", "-am"]);
    }

    #[test]
    fn maven_independent_sibling_wars_keep_own_reactor() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["a", "b"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(
                root.join(dir).join("pom.xml"),
                format!("<project><modelVersion>4.0.0</modelVersion><groupId>test</groupId><artifactId>{dir}</artifactId><version>1</version><packaging>war</packaging></project>"),
            )
            .unwrap();
        }
        let model = crate::load(root, &root.join("cache"), None);
        for dir in ["a", "b"] {
            let plan = build(root, &model, &format!("maven:{dir}/pom.xml"), &root.join("base")).unwrap();
            assert_eq!(plan.cwd, dir);
            assert!(!plan.args.contains(&"-pl".into()));
        }
    }
}
