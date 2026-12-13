//! Build tool models for the Maven, Gradle and sbt tool windows, and Build › Build
//! Project ([`compile`]) for Maven, Gradle, Cargo, Go and TypeScript projects.
//!
//! [`load`] reads the project's build files (instant, no build tool involved)
//! and merges what the last sync ([`sync_maven`] / [`sync_gradle`], which run
//! Maven / Gradle in the background) cached for the project.

pub mod application_update;
pub mod compile;
pub mod gradle;
mod gradle_deps;
pub mod jbuild;
pub mod kotlin_bridge;
pub mod maven;
pub mod pom_edit;
mod process;
#[cfg(test)]
mod process_numbers;
pub mod sbt;
pub mod surefire;
mod sync;
pub mod web;
mod xml;

pub use gradle::{GradleModel, GradleProject, GradleTask};
pub use gradle_deps::{GradleDependency, GradleReport, gradle_dependencies, gradle_reports, save_gradle_report};
pub use maven::{MavenDependency, MavenModel, MavenPlugin, MavenProfile, MavenProject, Omission};
pub use sbt::{SbtBuild, SbtProject};
pub use sync::{
    SyncOptions, SyncProgress, maven_offline, maven_profiles, save_maven_offline, save_maven_profiles, sync_gradle,
    sync_gradle_model, sync_maven, sync_maven_skipping, sync_sbt,
};

use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BuildTool {
    Maven,
    Gradle,
}

/// The build systems of a project; `None` when the project does not use one.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BuildModel {
    pub maven: Option<MavenModel>,
    #[serde(default)]
    pub gradle: Vec<GradleModel>,
    /// sbt builds, read from their `build.sbt` (sbt is not started).
    #[serde(default)]
    pub sbt: Vec<SbtBuild>,
}

impl BuildModel {
    /// Prefer the deepest linked build owning the module over a composite including it.
    pub fn gradle_for_module(&self, root: &Path, module: &Path) -> Option<&GradleModel> {
        let module = root.join(module);
        self.gradle.iter().filter(|g| g.projects.iter().any(|p| root.join(&p.dir) == module)).min_by_key(|g| {
            let dir = root.join(&g.dir);
            std::cmp::Reverse(if module.starts_with(&dir) { dir.components().count() } else { 0 })
        })
    }
}

/// Static model of the builds under `root`, merged with the sync results cached in `cache_dir`.
/// Parent POMs are looked up in `maven_repo` (the configured local repository), else the default one.
pub fn load(root: &Path, cache_dir: &Path, maven_repo: Option<PathBuf>) -> BuildModel {
    load_linked(
        root,
        cache_dir,
        maven_repo,
        &ide_core::settings::MavenSettings::default(),
        &ide_core::settings::GradleSettings::default(),
    )
}

/// Loads only linked Maven reactors, retaining an empty model so projects can be re-added.
pub fn load_linked(
    root: &Path,
    cache_dir: &Path,
    maven_repo: Option<PathBuf>,
    settings: &ide_core::settings::MavenSettings,
    gradle_settings: &ide_core::settings::GradleSettings,
) -> BuildModel {
    load_linked_with_jdk(root, cache_dir, maven_repo, settings, gradle_settings, None, |_| false)
}

/// [`load_linked`] with the JDK Maven runs on, for JDK-activated Maven profiles.
pub fn load_linked_with_jdk(
    root: &Path,
    cache_dir: &Path,
    maven_repo: Option<PathBuf>,
    settings: &ide_core::settings::MavenSettings,
    gradle_settings: &ide_core::settings::GradleSettings,
    maven_jdk_version: Option<u32>,
    skip_maven_dir: impl Fn(&Path) -> bool,
) -> BuildModel {
    let poms = maven::project_poms(root, &settings.linked_projects, settings.auto_discover, skip_maven_dir);
    let maven = (!poms.is_empty()).then(|| {
        let activation =
            maven::ProfileActivation::new(root, settings, &sync::maven_profiles(cache_dir), maven_jdk_version);
        let repo = maven_repo.or_else(maven::default_local_repo);
        let mut m = maven::load_from_poms(root, repo, &activation, &settings.linked_projects, poms);
        maven::UnlinkedProjects::from_model(&m, settings).filter(&mut m);
        // The user settings' profiles can be chosen too (`-P` applies to them as well).
        if let Some(settings_file) = maven::user_settings_file(root, settings) {
            for p in maven::settings_profiles(&settings_file) {
                if let Some(existing) = m.profiles.iter_mut().find(|x| x.id == p.id) {
                    existing.active_by_default |= p.active_by_default;
                } else {
                    m.profiles.push(p);
                }
            }
        }
        sync::apply_maven_cache(root, cache_dir, &mut m);
        m
    });
    let gradle = gradle::load_linked(root, gradle_settings)
        .into_iter()
        .map(|mut g| {
            sync::apply_gradle_cache(root, &gradle::cache_dir(cache_dir, &g.dir), &mut g);
            g
        })
        .collect();
    let mut sbt: Vec<_> = sbt::load(root)
        .into_iter()
        .map(|mut b| {
            sync::apply_sbt_cache(root, cache_dir, &mut b);
            b
        })
        .collect();
    sync::apply_sbt_dependencies(cache_dir, &mut sbt);
    BuildModel { maven, gradle, sbt }
}

/// Gradle project folders outside `root` as of the last sync (`includeFlat` siblings):
/// extra content roots, as IDEA lists module roots beside the project folder.
/// Reads only the sync's cached projects (no build script), so it is cheap enough for hot paths.
pub fn gradle_external_roots(
    root: &Path,
    cache_dir: &Path,
    settings: &ide_core::settings::GradleSettings,
) -> Vec<PathBuf> {
    let builds = gradle::linked_dirs_cached(root, settings);
    let dirs: Vec<String> = builds
        .iter()
        .flat_map(|dir| {
            std::iter::once(root.join(dir).to_string_lossy().into_owned()).chain(
                sync::reported_gradle_projects(&gradle::cache_dir(cache_dir, dir))
                    .iter()
                    .map(|p| p.dir.clone())
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    gradle::external_roots(root, dirs.iter().map(String::as_str))
}

/// Directories outside `root`, outermost only, of Maven POMs linked from there and, in a
/// trusted project, of the modules its reactor lists there (`<module>../service-a</module>`):
/// extra content roots, as IDEA imports such modules with content roots of their own.
/// Linked POMs are read as explicit paths; the reactor's POMs are parsed, but not their
/// parents, and nothing walks directories. `cache_dir` holds the profiles chosen at the last sync.
pub fn maven_external_roots(
    root: &Path,
    cache_dir: &Path,
    settings: &ide_core::settings::MavenSettings,
    trusted: bool,
) -> Vec<PathBuf> {
    let mut dirs = maven::external_pom_dirs(root, &settings.linked_projects);
    if trusted
        && (settings.auto_discover
            || maven::normalize_linked_poms(root, &settings.linked_projects).iter().any(|p| p == "pom.xml"))
    {
        let activation = maven::ProfileActivation::new(root, settings, &sync::maven_profiles(cache_dir), None);
        dirs.extend(maven::reactor_external_dirs(root, &activation, &settings.unlinked_projects));
    }
    let owned: Vec<String> = dirs.iter().map(|dir| dir.to_string_lossy().into_owned()).collect();
    gradle::external_roots(root, owned.iter().map(String::as_str))
}

/// Source, resource and build folders of the last Gradle sync, with the folder of the
/// project reporting each; all absolute.
pub fn gradle_source_roots(
    root: &Path,
    cache_dir: &Path,
    settings: &ide_core::settings::GradleSettings,
) -> Vec<(PathBuf, gradle::ReportedRoot, PathBuf)> {
    let reported = gradle::linked_dirs_cached(root, settings)
        .iter()
        .flat_map(|dir| sync::reported_gradle_projects(&gradle::cache_dir(cache_dir, dir)).as_ref().clone())
        .collect::<Vec<_>>();
    gradle::reported_source_roots(&reported)
}

/// Source, resource and build folders of the last sbt sync of every build under `root`,
/// with the folder of the project reporting each; all absolute.
pub fn sbt_source_roots(root: &Path, cache_dir: &Path) -> Vec<(PathBuf, gradle::ReportedRoot, PathBuf)> {
    let reported = sbt::load(root)
        .iter()
        .flat_map(|b| sync::reported_sbt_projects(&sbt::cache_dir(cache_dir, &b.dir)).as_ref().clone())
        .collect::<Vec<_>>();
    sbt::reported_source_roots(&reported)
}

/// A library the project depends on, as `groupId:artifactId:version`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DependencyCoordinate {
    /// Gradle builds resolve into the Gradle cache, Maven ones into the local repository.
    pub gradle: bool,
    pub group_id: String,
    pub artifact_id: String,
    pub version: String,
    /// The coordinate comes from a report read before the last build file change (#9888):
    /// what the build resolved last, kept as a fallback. The version stays the resolved
    /// one so jar lookups still find it; consumers mark it stale in what they show.
    pub stale: bool,
}

/// The external libraries of `model`, sorted and deduplicated: Maven dependencies
/// (with the transitive ones the last sync read), except the build's own modules,
/// `pom` imports and `system` scope; dependencies declared in the Gradle build scripts
/// (including the scripts they pull in with `apply from`). Gradle builds add what the
/// Dependency Analyzer's cached `dependencies` reports ([`gradle_deps::gradle_reports`])
/// resolved: BOM-managed versions, Gradle's conflict selections and the transitive
/// dependencies of the reported configurations. Nothing runs Gradle here.
pub fn dependency_coordinates(root: &Path, model: &BuildModel, build_cache: &Path) -> Vec<DependencyCoordinate> {
    let mut out = Vec::new();
    if let Some(m) = &model.maven {
        let modules: std::collections::HashSet<String> = m.projects.iter().map(MavenProject::key).collect();
        let mut stack: Vec<&MavenDependency> = m.projects.iter().flat_map(|p| &p.dependencies).collect();
        while let Some(d) = stack.pop() {
            // Omitted occurrences (conflict losers, duplicates) are not on any classpath.
            if !d.resolved() {
                continue;
            }
            stack.extend(&d.children);
            let Some(version) = d.version.as_deref().filter(|v| !v.is_empty() && !v.contains("${")) else {
                continue;
            };
            if d.kind == "pom" || matches!(d.scope.as_str(), "import" | "system") {
                continue;
            }
            if modules.contains(&format!("{}:{}", d.group_id, d.artifact_id)) {
                continue;
            }
            out.push(DependencyCoordinate {
                gradle: false,
                group_id: d.group_id.clone(),
                artifact_id: d.artifact_id.clone(),
                version: version.to_owned(),
                stale: false,
            });
        }
    }
    for g in &model.gradle {
        // What the Dependency Analyzer resolved for this build (its cached `dependencies`
        // reports): BOM-managed coordinates, Gradle's conflict selections and the transitive
        // dependencies of the reported configurations.
        let (reports, stale) = gradle_deps::gradle_reports(root, &gradle::cache_dir(build_cache, &g.dir), g);
        let mut reported = std::collections::HashSet::new();
        let mut current: std::collections::HashSet<(String, String, String)> = std::collections::HashSet::new();
        let mut stale_kept: std::collections::HashSet<(String, String, String, String)> =
            std::collections::HashSet::new();
        for report in &reports {
            // An explicit request can be replaced, substituted or unresolved. The script
            // is a fallback only for declarations the analyzer has not seen.
            for dep in &report.dependencies {
                if !dep.constraint {
                    reported.insert((report.project.as_str(), dep.group.as_str(), dep.name.as_str()));
                }
            }
            report_gradle_dependencies(report, &mut out, false, &mut current, &mut stale_kept);
        }
        // Reports read before the last build file change stay as the fallback (#9888):
        // the BOM-managed coordinates of the last analysis remain listed, marked stale,
        // until a fresh analysis replaces them.
        for report in &stale {
            report_gradle_dependencies(report, &mut out, true, &mut current, &mut stale_kept);
        }
        for p in &g.projects {
            let Some(build_file) = p.build_file.as_deref() else { continue };
            let build_dir = gradle::project_build_dir(root, g, p);
            let scripts = gradle::scripts_of(root, &root.join(&p.dir), &build_dir, Path::new(build_file));
            // The script's own `ext` values win over the scripts it applies.
            let mut properties = std::collections::BTreeMap::new();
            for (_, text) in scripts.iter().rev() {
                properties.extend(gradle::script_properties(text));
            }
            properties.extend(gradle::file_properties(&build_dir));
            for (_, text) in &scripts {
                for (group_id, artifact_id, version) in gradle::script_dependencies(text, &properties) {
                    if !version.starts_with("latest.")
                        && !reported.contains(&(p.path.as_str(), group_id.as_str(), artifact_id.as_str()))
                    {
                        current.insert((group_id.clone(), artifact_id.clone(), version.clone()));
                        // The scan still resolves what the stale report kept: that
                        // coordinate is current again, don't also list it stale.
                        stale_kept.remove(&(p.path.clone(), group_id.clone(), artifact_id.clone(), version.clone()));
                        out.push(DependencyCoordinate { gradle: true, group_id, artifact_id, version, stale: false });
                    }
                }
            }
        }
        // Coordinates only the stale reports still resolve, marked stale. A coordinate the
        // scan of a later project resolved is current again; skip it entirely instead of
        // listing the same coordinate twice, once unmarked and once stale.
        for (_, group_id, artifact_id, version) in stale_kept {
            let group_id = group_id.as_str();
            let artifact_id = artifact_id.as_str();
            let version = version.as_str();
            if current.contains(&(group_id.to_owned(), artifact_id.to_owned(), version.to_owned())) {
                continue;
            }
            out.push(DependencyCoordinate {
                gradle: true,
                group_id: group_id.to_owned(),
                artifact_id: artifact_id.to_owned(),
                version: version.to_owned(),
                stale: true,
            });
        }
    }
    out.sort();
    out.dedup();
    out
}

/// Adds the external dependencies of one cached report: every occurrence that carries a
/// version (the selected one when Gradle notes a conflict resolution), skipping the build's
/// own modules, constraints and unresolved entries. Report coordinates are exact versions,
/// so they complement the script scan and repair what it cannot know (BOM management,
/// `->` selections) and extend it with the transitive dependencies of the configuration.
/// A stale report (read before the last build file change) records its coordinates in
/// `stale_kept` instead of listing them, as `(project, group, artifact, version)`; they are
/// listed marked stale once the current scan has had its say, skipping the ones it still
/// resolves. `current` collects the coordinates listed unmarked, so a coordinate a stale
/// report shares with a fresh one or the scan is never also listed stale.
fn report_gradle_dependencies(
    report: &gradle_deps::GradleReport,
    out: &mut Vec<DependencyCoordinate>,
    stale: bool,
    current: &mut std::collections::HashSet<(String, String, String)>,
    stale_kept: &mut std::collections::HashSet<(String, String, String, String)>,
) {
    fn walk(
        d: &gradle_deps::GradleDependency,
        out: &mut Vec<DependencyCoordinate>,
        stale: bool,
        current: &mut std::collections::HashSet<(String, String, String)>,
        stale_kept: &mut std::collections::HashSet<(String, String, String, String)>,
        project: &str,
    ) {
        if !d.project && !d.constraint && !d.unresolved && !d.group.is_empty() {
            // A substitution can change the entire coordinate (`g:old:1 -> g:new:2`).
            let selected = d.selected.as_deref().or(d.requested.as_deref()).unwrap_or_default();
            let mut parts = selected.split(':');
            let (group, name, version) = match (parts.next(), parts.next(), parts.next()) {
                (Some(group), Some(name), Some(version)) => (group, name, version),
                _ => (d.group.as_str(), d.name.as_str(), selected),
            };
            if !version.is_empty() && !version.contains('+') && !version.starts_with("latest.") {
                if stale {
                    // A dynamic request's selection floats with the registry; a kept one
                    // would certainly be wrong.
                    let floating = d.requested.as_deref().is_some_and(|r| r.contains('+') || r.starts_with("latest."));
                    if !floating && !current.contains(&(group.to_owned(), name.to_owned(), version.to_owned())) {
                        stale_kept.insert((project.to_owned(), group.to_owned(), name.to_owned(), version.to_owned()));
                    }
                } else {
                    current.insert((group.to_owned(), name.to_owned(), version.to_owned()));
                    out.push(DependencyCoordinate {
                        gradle: true,
                        group_id: group.to_owned(),
                        artifact_id: name.to_owned(),
                        version: version.to_owned(),
                        stale: false,
                    });
                }
            }
        }
        for child in &d.children {
            walk(child, out, stale, current, stale_kept, project);
        }
    }
    for dep in &report.dependencies {
        walk(dep, out, stale, current, stale_kept, &report.project);
    }
}

/// Whether a created / changed / removed project-relative path can change the build model.
pub fn affects_build(rel: &Path) -> bool {
    let Some(name) = rel.file_name().and_then(|n| n.to_str()) else { return false };
    name == "pom.xml"
        || gradle::SETTINGS_FILES.contains(&name)
        || gradle::BUILD_FILES.contains(&name)
        || matches!(name, "mvnw" | "mvnw.cmd" | "gradlew" | "gradlew.bat")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_linked_build_is_indexed_before_sync_and_disappears_when_unlinked() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let external = temp.path().join("external");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&external).unwrap();
        std::fs::write(external.join("settings.gradle"), "").unwrap();
        let mut settings = ide_core::settings::GradleSettings {
            linked_projects: Some(vec![external.to_string_lossy().into_owned()]),
            ..Default::default()
        };
        assert_eq!(
            gradle_external_roots(&root, &temp.path().join("cache"), &settings),
            [dunce::canonicalize(&external).unwrap()]
        );
        settings.linked_projects = Some(vec![]);
        assert!(gradle_external_roots(&root, &temp.path().join("cache"), &settings).is_empty());
    }

    #[test]
    fn maven_discovery_can_be_disabled_without_losing_explicit_reactors() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for (dir, body) in [("example", ""), ("app", "<modules><module>core</module></modules>"), ("app/core", "")] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("pom.xml"), format!("<project>{body}</project>")).unwrap();
        }
        let mut settings: ide_core::settings::MavenSettings =
            serde_json::from_value(serde_json::json!({"autoDiscover": false})).unwrap();
        assert!(!maven::has_projects(root, &settings));
        let load = |settings: &ide_core::settings::MavenSettings| {
            load_linked_with_jdk(root, &root.join("cache"), None, settings, &Default::default(), None, |_| {
                panic!("automatic discovery is off")
            })
        };
        assert!(load(&settings).maven.is_none());
        std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
        assert!(!maven::has_projects(root, &settings));
        assert!(load(&settings).maven.is_none());
        settings.linked_projects.push("app/pom.xml".into());
        assert!(maven::has_projects(root, &settings));
        let model = load(&settings).maven.unwrap();
        assert_eq!(
            model.projects.iter().map(|p| p.pom.as_str()).collect::<Vec<_>>(),
            ["app/pom.xml", "app/core/pom.xml"]
        );
        let legacy = serde_json::from_value(serde_json::json!({"linkedProjects": []})).unwrap();
        assert!(maven::has_projects(root, &legacy));
    }

    #[test]
    fn reactor_modules_outside_the_root_are_content_roots_of_a_trusted_project() {
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let root = base.join("workspace");
        let cache = base.join("cache");
        let write = |rel: &str, text: &str| {
            let path = base.join(rel).join("pom.xml");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, format!("<project><artifactId>{rel}</artifactId>{text}</project>")).unwrap();
        };
        let reactor = |modules: &str| {
            format!(
                "<packaging>pom</packaging><modules>{modules}</modules>\
                 <profiles><profile><id>extra</id><modules><module>../service-c</module></modules></profile></profiles>"
            )
        };
        let all = "<module>core</module><module>../service-a</module><module>..</module>";
        write("workspace", &reactor(all));
        write("workspace/core", "<modules><module>../../service-d</module></modules>");
        write("service-a", "<modules><module>impl</module><module>../service-e</module></modules>");
        for module in ["service-a/impl", "service-c", "service-d", "service-e", "unrelated"] {
            write(module, "");
        }
        // The folder holding the project is not a module beside it, nor are its other modules.
        write("", "<modules><module>workspace</module><module>unrelated</module></modules>");

        let mut settings = ide_core::settings::MavenSettings::default();
        let roots = |settings: &ide_core::settings::MavenSettings, trusted| {
            maven_external_roots(&root, &cache, settings, trusted)
        };
        let (a, c, d, e) =
            (base.join("service-a"), base.join("service-c"), base.join("service-d"), base.join("service-e"));
        assert_eq!(roots(&settings, true), [a.clone(), d.clone(), e.clone()]);
        assert!(roots(&settings, false).is_empty(), "Restricted Mode does not widen the index");
        settings.auto_discover = false;
        assert!(roots(&settings, true).is_empty());
        settings.linked_projects.push("pom.xml".into());
        assert_eq!(roots(&settings, true), [a.clone(), d.clone(), e.clone()]);
        settings.linked_projects.clear();
        settings.auto_discover = true;

        settings.active_profiles = "extra".into();
        assert_eq!(roots(&settings, true), [a.clone(), c.clone(), d.clone(), e.clone()]);
        save_maven_profiles(&cache, &["!extra".into()]).unwrap();
        assert_eq!(roots(&settings, true), [a.clone(), d.clone(), e.clone()]);

        settings.unlinked_projects = vec![a.join("pom.xml").to_string_lossy().replace('\\', "/")];
        assert_eq!(roots(&settings, true), std::slice::from_ref(&d));
        settings.unlinked_projects.clear();

        write("workspace", &reactor("<module>core</module>"));
        assert_eq!(roots(&settings, true), std::slice::from_ref(&d));
        write("workspace/core", "");
        assert!(roots(&settings, true).is_empty());
        write("workspace", &reactor(all));
        assert_eq!(roots(&settings, true), [a, e]);
    }

    #[test]
    fn a_profile_maven_turns_on_by_itself_is_shown_on_and_unticking_it_turns_it_off() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for module in ["extras", "it"] {
            std::fs::create_dir(root.join(module)).unwrap();
            std::fs::write(root.join(module).join("pom.xml"), "<project><artifactId>m</artifactId></project>").unwrap();
        }
        std::fs::write(
            root.join("pom.xml"),
            r#"<project><artifactId>root</artifactId><packaging>pom</packaging><profiles>
            <profile><id>dev</id><activation><activeByDefault>true</activeByDefault></activation></profile>
            <profile><id>full</id><activation><property><name>!quick</name></property></activation><modules><module>extras</module></modules></profile>
            <profile><id>ci</id><modules><module>it</module></modules></profile>
            </profiles></project>"#,
        )
        .unwrap();
        std::fs::create_dir(root.join(".mvn")).unwrap();
        std::fs::write(root.join(".mvn/maven.config"), "-Pci\n").unwrap();
        let cache = root.join("cache");
        let settings = ide_core::settings::MavenSettings {
            user_settings: root.join("settings.xml").to_string_lossy().into_owned(),
            ..Default::default()
        };
        let load = || load_linked(root, &cache, None, &settings, &Default::default()).maven.unwrap();
        let flags =
            |m: &maven::MavenModel| m.profiles.iter().map(|p| (p.id.clone(), p.active_by_default)).collect::<Vec<_>>();
        let pair = |id: &str, on: bool| (id.to_owned(), on);

        // On by default (the tool window's grey check), so `dev` steps aside as it does in Maven.
        let model = load();
        assert_eq!(flags(&model), [pair("dev", false), pair("full", true), pair("ci", true)]);
        assert_eq!(model.projects[0].modules, ["extras/pom.xml", "it/pom.xml"]);

        // Unticked: off in the model, still on by default so the tool window keeps passing `-P !id`.
        save_maven_profiles(&cache, &["!full".into(), "!ci".into()]).unwrap();
        let model = load();
        assert_eq!(flags(&model), [pair("dev", true), pair("full", true), pair("ci", true)]);
        assert!(model.projects[0].modules.is_empty());
    }

    #[test]
    fn settings_profiles_and_checkbox_choices_control_modules_before_sync() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir(root.join("extra")).unwrap();
        std::fs::write(root.join("extra/pom.xml"), "<project><artifactId>extra</artifactId></project>").unwrap();
        std::fs::write(
            root.join("pom.xml"),
            r#"<project><artifactId>root</artifactId><packaging>pom</packaging>
            <profiles><profile><id>extra</id><modules><module>extra</module></modules></profile></profiles></project>"#,
        )
        .unwrap();
        let cache = root.join("cache");
        let settings = ide_core::settings::MavenSettings { active_profiles: "extra".into(), ..Default::default() };
        let modules = |settings: &ide_core::settings::MavenSettings| {
            load_linked(root, &cache, None, settings, &Default::default()).maven.unwrap().projects[0].modules.clone()
        };
        assert!(modules(&Default::default()).is_empty());
        assert_eq!(modules(&settings), ["extra/pom.xml"]);
        assert_eq!(maven::load_linked(root, &settings).projects[0].modules, ["extra/pom.xml"]);
        save_maven_profiles(&cache, &["!extra".into()]).unwrap();
        assert!(modules(&settings).is_empty());
    }

    #[test]
    fn settings_xml_active_profiles_mark_pom_profiles_active_by_default() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir(root.join("child")).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            r#"<project><groupId>demo</groupId><artifactId>root</artifactId><version>1.0</version><packaging>pom</packaging>
            <modules><module>child</module></modules>
            <profiles>
              <profile><id>test3</id></profile>
              <profile><id>dev</id><activation><activeByDefault>TRUE</activeByDefault></activation></profile>
            </profiles></project>"#,
        )
        .unwrap();
        std::fs::write(
            root.join("child/pom.xml"),
            r#"<project><parent><groupId>demo</groupId><artifactId>root</artifactId><version>1.0</version></parent>
            <artifactId>child</artifactId>
            <profiles><profile><id>child-default</id><activation><activeByDefault>TRUE</activeByDefault></activation></profile></profiles></project>"#,
        )
        .unwrap();
        let settings_xml = root.join("settings.xml");
        std::fs::write(
            &settings_xml,
            r#"<settings><activeProfiles><activeProfile>test3</activeProfile></activeProfiles></settings>"#,
        )
        .unwrap();
        let cache = root.join("cache");
        let settings = ide_core::settings::MavenSettings {
            user_settings: settings_xml.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let model = load_linked(root, &cache, None, &settings, &Default::default()).maven.unwrap();
        let flags: Vec<(&str, bool)> = model.profiles.iter().map(|p| (p.id.as_str(), p.active_by_default)).collect();
        assert!(
            flags.contains(&("test3", true)),
            "activeProfile from settings.xml marks POM profile active: {flags:?}"
        );
        // As in Maven, `dev` steps aside: settings.xml turns on test3 of the same POM.
        assert!(flags.contains(&("dev", false)), "activeByDefault beside an active profile: {flags:?}");
        assert!(flags.contains(&("child-default", true)), "case-insensitive activeByDefault of a module: {flags:?}");
    }

    #[test]
    fn detects_build_systems_and_build_files() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        let root = tmp.path().join("p");
        std::fs::create_dir_all(root.join("svc")).unwrap();
        assert_eq!(load(&root, &cache, None), BuildModel::default());
        std::fs::write(root.join("svc/pom.xml"), "<project><artifactId>svc</artifactId></project>").unwrap();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let m = load(&root, &cache, None);
        assert_eq!(m.maven.unwrap().projects[0].pom, "svc/pom.xml");
        assert_eq!(m.gradle[0].projects[0].path, ":");
        assert!(affects_build(Path::new("a/pom.xml")) && affects_build(Path::new("settings.gradle.kts")));
        assert!(!affects_build(Path::new("src/Main.java")));
    }

    #[test]
    fn dependency_coordinates_flatten_maven_trees_and_read_gradle_scripts() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "dependencies { implementation 'org.a:x:1.0' }\n").unwrap();
        let dep = |g: &str, a: &str, v: Option<&str>, children: Vec<MavenDependency>| MavenDependency {
            group_id: g.into(),
            artifact_id: a.into(),
            version: v.map(Into::into),
            kind: "jar".into(),
            scope: "compile".into(),
            children,
            ..Default::default()
        };
        let maven = MavenModel {
            projects: vec![
                MavenProject {
                    group_id: "me".into(),
                    artifact_id: "app".into(),
                    dependencies: vec![
                        dep("me", "core", Some("1"), vec![]),
                        dep(
                            "org.b",
                            "y",
                            Some("2"),
                            vec![
                                dep("org.c", "z", Some("3"), vec![]),
                                MavenDependency {
                                    omitted: Some(Omission::Conflict),
                                    conflict_with: Some("3".into()),
                                    ..dep("org.c", "z", Some("1"), vec![])
                                },
                            ],
                        ),
                        dep("org.d", "unresolved", Some("${v}"), vec![]),
                    ],
                    ..Default::default()
                },
                MavenProject { group_id: "me".into(), artifact_id: "core".into(), ..Default::default() },
            ],
            ..Default::default()
        };
        let gradle = gradle::load(root).into_iter().collect();
        let model = BuildModel { maven: Some(maven), gradle, sbt: Vec::new() };
        let names: Vec<String> = dependency_coordinates(root, &model, root)
            .into_iter()
            .map(|c| format!("{}{}:{}:{}", if c.gradle { "G " } else { "M " }, c.group_id, c.artifact_id, c.version))
            .collect();
        assert_eq!(names, ["M org.b:y:2", "M org.c:z:3", "G org.a:x:1.0"]);
    }

    #[test]
    fn dependency_coordinates_read_scripts_brought_in_by_apply_from() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(root.join("build.gradle"), "apply from: 'gradle/dependencies.gradle'\n").unwrap();
        std::fs::write(
            root.join("gradle/dependencies.gradle"),
            "ext { gson = '2.8.9' }\ndependencies { implementation \"com.google.code.gson:gson:${gson}\" }\n",
        )
        .unwrap();
        let model = BuildModel { maven: None, gradle: gradle::load(root).into_iter().collect(), sbt: Vec::new() };
        let names: Vec<String> = dependency_coordinates(root, &model, root)
            .into_iter()
            .map(|c| format!("{}:{}:{}", c.group_id, c.artifact_id, c.version))
            .collect();
        assert_eq!(names, ["com.google.code.gson:gson:2.8.9"]);
    }

    #[test]
    fn gradle_properties_override_script_extra_values() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "ext.v = 'wrong'\napply from: 'deps.gradle'").unwrap();
        std::fs::write(
            root.join("deps.gradle"),
            "ext.v = 'alsoWrong'\nimplementation \"g:a:${v}\"\nimplementation \"g:b:${onlyInProperties}\"",
        )
        .unwrap();
        std::fs::write(root.join("gradle.properties"), "# versions\nv = 1.2\nonlyInProperties: 2.3\n").unwrap();
        let model = BuildModel { maven: None, gradle: gradle::load(root).into_iter().collect(), sbt: Vec::new() };
        let versions: Vec<_> = dependency_coordinates(root, &model, root).into_iter().map(|c| c.version).collect();
        assert_eq!(versions, ["1.2", "2.3"]);
    }

    /// Saves a `dependencies` report for `root`'s Gradle build as the Dependency Analyzer
    /// would after analyzing a configuration.
    fn save_report(root: &Path, configuration: &str, tree: &str) {
        let model = gradle::load(root).unwrap();
        let cache = root.join(".cache");
        std::fs::create_dir_all(&cache).unwrap();
        let report = gradle_deps::GradleReport {
            project: ":".into(),
            configuration: configuration.into(),
            dependencies: gradle_deps::parse_report(tree),
        };
        gradle_deps::save_gradle_report(root, &cache, &model, &report).unwrap();
    }

    #[test]
    fn gradle_reports_override_requested_versions_only_in_the_analyzed_project() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("settings.gradle"), "include ':other'").unwrap();
        std::fs::create_dir(root.join("other")).unwrap();
        std::fs::write(root.join("other/build.gradle"), "implementation 'g:lib:3'").unwrap();
        std::fs::write(
            root.join("build.gradle"),
            "implementation 'g:lib:2'\nimplementation 'g:dyn:latest.release'\nimplementation 'g:missing:1'",
        )
        .unwrap();
        save_report(
            root,
            "runtimeClasspath",
            "+--- g:lib:2 -> 1\n+--- g:dyn:latest.release -> 4\n+--- g:missing:1 FAILED\n+--- g:constraint:1 (c)\n+--- g:old:1 -> g:new:2\n",
        );
        let model = BuildModel { maven: None, gradle: gradle::load(root).into_iter().collect(), sbt: Vec::new() };
        let names: Vec<_> = dependency_coordinates(root, &model, &root.join(".cache"))
            .into_iter()
            .map(|c| format!("{}:{}", c.artifact_id, c.version))
            .collect();
        assert_eq!(names, ["dyn:4", "lib:1", "lib:3", "new:2"]);
    }

    #[test]
    fn gradle_reports_of_the_dependency_analyzer_extend_the_script_scan() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(
            root.join("build.gradle"),
            "implementation 'com.example:plain:1.0'\nimplementation 'com.example:bare'\n",
        )
        .unwrap();
        let model = BuildModel { maven: None, gradle: gradle::load(root).into_iter().collect(), sbt: Vec::new() };
        let cache = root.join(".cache");
        let names: Vec<_> = dependency_coordinates(root, &model, &cache)
            .into_iter()
            .map(|c| format!("{}:{}:{}", c.group_id, c.artifact_id, c.version))
            .collect();
        // Without a report: the exact declaration; the bare one has no version until a
        // report resolves it (an empty version matches no jar, so it is not listed).
        assert_eq!(names, ["com.example:plain:1.0"]);

        // The Dependency Analyzer read the configuration: Gradle resolved `bare` through the
        // build's platform and reports the transitive dependencies with the selected versions.
        save_report(
            root,
            "runtimeClasspath",
            "runtimeClasspath - Runtime classpath of source set 'main'.\n\
             +--- com.example:plain:1.0\n\
             +--- com.example:bare: -> 2.5\n\
             |    \\--- org.other:transitive:9.1 -> 9.2\n\
             \\--- com.example:platform:1.0\n",
        );
        let names: Vec<_> = dependency_coordinates(root, &model, &cache)
            .into_iter()
            .map(|c| format!("{}:{}:{}", c.group_id, c.artifact_id, c.version))
            .collect();
        assert_eq!(
            names,
            [
                "com.example:bare:2.5", // the version Gradle selected
                "com.example:plain:1.0",
                "com.example:platform:1.0", // from the report
                "org.other:transitive:9.2", // transitive, with the conflict resolution
            ]
        );

        // Editing a build file invalidates the reports: the scan remains and the kept
        // report only adds stale fallback coordinates (issue #9888). The stale ones
        // carry their resolved version plus the stale flag — not a marked-up version
        // string, so jar lookups by that version still work.
        std::fs::write(root.join("build.gradle"), "implementation 'com.example:plain:1.0'\n").unwrap();
        let listed: Vec<_> = dependency_coordinates(root, &model, &cache)
            .into_iter()
            .map(|c| format!("{}:{}:{}{}", c.group_id, c.artifact_id, c.version, if c.stale { "@stale" } else { "" }))
            .collect();
        assert_eq!(
            listed,
            [
                "com.example:bare:2.5@stale",
                "com.example:plain:1.0",
                "com.example:platform:1.0@stale",
                "org.other:transitive:9.2@stale",
            ]
        );
    }

    /// Issue #9888: a BOM-managed build loses its External Libraries whenever a build file
    /// is edited, because the reports were dropped instead of kept as a fallback. The kept
    /// (stale) report extends the script scan with fixed coordinates only, flagged stale.
    #[test]
    fn a_stale_report_extends_the_script_scan_as_a_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "implementation 'com.example:plain:1.0'\n").unwrap();
        let model = BuildModel { maven: None, gradle: gradle::load(root).into_iter().collect(), sbt: Vec::new() };
        let cache = root.join(".cache");
        save_report(
            root,
            "runtimeClasspath",
            "+--- com.example:plain:1.0\n\
             +--- com.example:bare: -> 2.5\n\
             |    \\--- org.other:transitive:9.1 -> 9.2\n\
             \\--- org.dynamic:lib:2.+ -> 2.1\n",
        );
        // The edit that invalidates the report; the script now asks for another version.
        std::fs::write(root.join("build.gradle"), "implementation 'com.example:plain:2.0'\n").unwrap();
        let listed: Vec<_> = dependency_coordinates(root, &model, &cache)
            .into_iter()
            .map(|c| format!("{}:{}:{}{}", c.group_id, c.artifact_id, c.version, if c.stale { "@stale" } else { "" }))
            .collect();
        assert_eq!(
            listed,
            [
                "com.example:bare:2.5@stale",     // kept from the report, marked stale
                "com.example:plain:1.0@stale",    // the version the report resolved last
                "com.example:plain:2.0",          // the new script declaration
                "org.other:transitive:9.2@stale", // transitive, with the selected version
            ]
        );
    }
}
