//! A Gradle project's resolved dependencies for the Dependency Analyzer:
//! `gradle <project>:dependencies --configuration <name>`, parsed from its tree report.
//! The reports it read are kept per build ([`save_gradle_report`]) until a build file
//! changes, for readers that must not run Gradle themselves (plugins).

use crate::gradle;
use crate::process;
use crate::sync::{self, SyncOptions, error_summary};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::Path;
use std::sync::Mutex;

/// One line of the report: an occurrence of a dependency where it is requested.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GradleDependency {
    /// `group`, empty for a project dependency.
    pub group: String,
    /// Artifact name, or the project path (`:core`) of a project dependency.
    pub name: String,
    /// The version asked for here; `None` when a platform or constraint supplies it.
    pub requested: Option<String>,
    /// The version Gradle selected (`-> 1.2`), when it differs from the request.
    pub selected: Option<String>,
    /// A project of the build (`project :core`, or a module substituted by one).
    pub project: bool,
    /// `(*)`: listed with its dependencies earlier in the tree.
    pub repeated: bool,
    /// `(c)`: a dependency constraint rather than a dependency.
    pub constraint: bool,
    /// `(n)` / `FAILED`: not resolved.
    pub unresolved: bool,
    pub children: Vec<GradleDependency>,
}

/// Parses the tree of a `dependencies --configuration` report (lines `+--- g:a:1.0 -> 1.1 (*)`).
pub fn parse_report(output: &str) -> Vec<GradleDependency> {
    let mut roots: Vec<GradleDependency> = Vec::new();
    // Path of child indexes from the roots to the last node of each depth.
    let mut path: Vec<usize> = Vec::new();
    for line in output.lines() {
        let Some((depth, text)) = tree_line(line) else { continue };
        let node = parse_entry(text);
        path.truncate(depth);
        if depth > path.len() {
            continue; // A line deeper than its parent allows: not part of a well-formed tree.
        }
        let siblings = if depth == 0 {
            &mut roots
        } else {
            let mut list = &mut roots;
            for &i in &path[..depth - 1] {
                list = &mut list[i].children;
            }
            let Some(parent) = list.get_mut(path[depth - 1]) else { continue };
            &mut parent.children
        };
        siblings.push(node);
        path.push(siblings.len() - 1);
    }
    roots
}

/// `|    \--- g:a:1.0` → (1, "g:a:1.0").
fn tree_line(line: &str) -> Option<(usize, &str)> {
    let mut rest = line;
    let mut depth = 0;
    loop {
        if let Some(r) = rest.strip_prefix("+--- ").or_else(|| rest.strip_prefix("\\--- ")) {
            return Some((depth, r.trim()));
        }
        rest = rest.strip_prefix("|    ").or_else(|| rest.strip_prefix("     "))?;
        depth += 1;
    }
}

fn parse_entry(text: &str) -> GradleDependency {
    let mut d = GradleDependency::default();
    let mut text = text.trim();
    loop {
        if let Some(t) = text.strip_suffix(" (*)") {
            d.repeated = true;
            text = t;
        } else if let Some(t) = text.strip_suffix(" (c)") {
            d.constraint = true;
            text = t;
        } else if let Some(t) = text.strip_suffix(" (n)").or_else(|| text.strip_suffix(" FAILED")) {
            d.unresolved = true;
            text = t;
        } else {
            break;
        }
        text = text.trim_end();
    }
    let (left, right) = match text.split_once(" -> ") {
        Some((l, r)) => (l.trim(), Some(r.trim())),
        None => (text, None),
    };
    if let Some(project) = left.strip_prefix("project ") {
        d.project = true;
        d.name = project_path(project);
    } else {
        let mut parts = left.splitn(3, ':');
        d.group = parts.next().unwrap_or_default().to_owned();
        d.name = parts.next().unwrap_or_default().to_owned();
        d.requested = parts.next().filter(|v| !v.is_empty()).map(str::to_owned);
    }
    if let Some(right) = right {
        if let Some(project) = right.strip_prefix("project ") {
            // A module substituted by a project of the build.
            d.project = true;
            d.selected = Some(project_path(project));
        } else {
            d.selected = Some(right.to_owned());
        }
    }
    d
}

/// `:core`, or `':core'` as Gradle 9 quotes it.
fn project_path(text: &str) -> String {
    let t = text.trim();
    t.strip_prefix('\'').and_then(|t| t.strip_suffix('\'')).unwrap_or(t).to_owned()
}

/// Runs the `dependencies` report of `project` (a Gradle path, `:` for the root) for
/// `configuration` and returns its tree.
pub fn gradle_dependencies(
    root: &Path,
    model: &gradle::GradleModel,
    options: &SyncOptions,
    project: &str,
    configuration: &str,
    cancel: &CancellationToken,
) -> IdeResult<Vec<GradleDependency>> {
    if configuration.is_empty() || !configuration.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.')) {
        return Err(IdeError::invalid(format!("not a configuration name: {configuration}")));
    }
    if !project.starts_with(':') || project.chars().any(char::is_whitespace) {
        return Err(IdeError::invalid(format!("not a Gradle project path: {project}")));
    }
    let task = if project == ":" { ":dependencies".to_owned() } else { format!("{project}:dependencies") };
    let mut args: Vec<String> =
        vec!["--console=plain".into(), "-q".into(), task, format!("--configuration={configuration}")];
    if options.offline {
        args.push("--offline".into());
    }
    let out = process::run(
        options.gradle_command.as_deref().unwrap_or(&model.command),
        &args,
        &root.join(&model.dir),
        &options.env,
        cancel,
        |_, _| {},
    )?;
    if !out.success {
        return Err(IdeError::unavailable(error_summary(&out)));
    }
    if let Some(note) = sync::truncation_note(&out) {
        return Err(IdeError::unavailable(note));
    }
    Ok(parse_report(&out.text))
}

/// A `dependencies` report of one project of a build for one configuration.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GradleReport {
    /// Gradle path of the project (`:`, `:app`).
    pub project: String,
    pub configuration: String,
    pub dependencies: Vec<GradleDependency>,
}

#[derive(Default, Serialize, Deserialize)]
struct ReportCache {
    /// The build files the reports were read with ([`sync::hash_gradle_files`]).
    hash: String,
    reports: Vec<GradleReport>,
    /// Reports read before the last build file change, as the fallback for readers that
    /// must not run Gradle ([`gradle_reports`]). Replaced per project and configuration
    /// as fresh analyses arrive, so they never accumulate.
    #[serde(default)]
    stale: Vec<GradleReport>,
}

const REPORT_CACHE: &str = "gradle-dependencies.json";

/// Keeps `report` with the build's other reports (`cache_dir` is the build's cache
/// directory), replacing an earlier one of the same project and configuration. Reports
/// read before a build file changed are kept as the stale fallback.
pub fn save_gradle_report(
    root: &Path,
    cache_dir: &Path,
    model: &gradle::GradleModel,
    report: &GradleReport,
) -> IdeResult<()> {
    // Reports of several configurations may finish together: one read-modify-write at a time.
    static SAVING: Mutex<()> = Mutex::new(());
    let _saving = SAVING.lock().unwrap_or_else(|e| e.into_inner());
    let hash = sync::hash_gradle_files(&gradle::build_files(root, model));
    let mut cache = sync::read_cache::<ReportCache>(cache_dir, REPORT_CACHE).unwrap_or_else(|| ReportCache {
        hash: hash.clone(),
        reports: Vec::new(),
        stale: Vec::new(),
    });
    if cache.hash != hash {
        // The build files changed: what was read for the old files becomes the fallback
        // for the new ones, minus what this fresh report replaces.
        let retiring: Vec<GradleReport> = cache
            .reports
            .drain(..)
            .filter(|r| (&r.project, &r.configuration) != (&report.project, &report.configuration))
            .collect();
        cache.stale.extend(retiring);
        cache.hash = hash;
    } else {
        cache.reports.retain(|r| (&r.project, &r.configuration) != (&report.project, &report.configuration));
    }
    // This fresh report replaces the kept stale one for its project and configuration
    // whatever the build files did — an unchanged-hash refresh would otherwise keep the
    // superseded stale report forever. Stale reports of other keys stay.
    cache.stale.retain(|r| (&r.project, &r.configuration) != (&report.project, &report.configuration));
    cache.stale.retain(|r| !r.dependencies.is_empty());
    cache.reports.push(report.clone());
    sync::write_cache(cache_dir, REPORT_CACHE, &cache)
}

/// The reports kept for the build, as `(fresh, stale)`: those read with the current build
/// files, and those read before the last change, kept as the fallback readers show when
/// they must not run Gradle (issue #9888: a BOM-managed build would otherwise lose its
/// External Libraries on every build file edit).
pub fn gradle_reports(
    root: &Path,
    cache_dir: &Path,
    model: &gradle::GradleModel,
) -> (Vec<GradleReport>, Vec<GradleReport>) {
    let Some(cache) = sync::read_cache::<ReportCache>(cache_dir, REPORT_CACHE) else { return (Vec::new(), Vec::new()) };
    let hash = sync::hash_gradle_files(&gradle::build_files(root, model));
    if cache.hash == hash {
        return (cache.reports, cache.stale);
    }
    // The build files changed since the reports were read: they are the stale fallback
    // until a fresh analysis replaces them (the next save persists the retirement).
    let mut stale = cache.stale;
    for report in cache.reports {
        stale.retain(|r| (&r.project, &r.configuration) != (&report.project, &report.configuration));
        stale.push(report);
    }
    (Vec::new(), stale)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dep(group: &str, name: &str, requested: Option<&str>) -> GradleDependency {
        GradleDependency {
            group: group.into(),
            name: name.into(),
            requested: requested.map(Into::into),
            ..Default::default()
        }
    }

    #[test]
    fn parses_the_tree_with_selected_versions_and_markers() {
        let report = "\
------------------------------------------------------------
Project ':app'
------------------------------------------------------------

runtimeClasspath - Runtime classpath of source set 'main'.
+--- org.springframework.boot:spring-boot-starter-web -> 3.2.0
|    +--- org.springframework.boot:spring-boot-starter:3.2.0
|    |    \\--- org.yaml:snakeyaml:2.2
|    \\--- com.fasterxml.jackson.core:jackson-databind:2.15.0 -> 2.15.3 (*)
+--- project ':core'
|    \\--- com.google.guava:guava:{strictly 32.1.3-jre} -> 32.1.3-jre (c)
+--- org.example:legacy:1.0 -> project :legacy
\\--- org.missing:gone:9 FAILED

(c) - A dependency constraint, not a dependency. The dependency affected by the constraint occurs elsewhere in the tree.
(*) - Indicates repeated occurrences of a transitive dependency subtree. Gradle expands transitive dependency subtrees only once per project; repeat occurrences only display the root of the subtree, followed by this annotation.
";
        let tree = parse_report(report);
        assert_eq!(tree.len(), 4);
        let web = &tree[0];
        assert_eq!((web.group.as_str(), web.name.as_str()), ("org.springframework.boot", "spring-boot-starter-web"));
        assert_eq!((web.requested.as_deref(), web.selected.as_deref()), (None, Some("3.2.0")));
        assert_eq!(web.children.len(), 2);
        assert_eq!(web.children[0].children, vec![dep("org.yaml", "snakeyaml", Some("2.2"))]);
        let databind = &web.children[1];
        assert_eq!((databind.requested.as_deref(), databind.selected.as_deref()), (Some("2.15.0"), Some("2.15.3")));
        assert!(databind.repeated);
        let core = &tree[1];
        assert!(core.project && core.group.is_empty());
        assert_eq!(core.name, ":core");
        let guava = &core.children[0];
        assert!(guava.constraint);
        assert_eq!(guava.requested.as_deref(), Some("{strictly 32.1.3-jre}"));
        let legacy = &tree[2];
        assert!(legacy.project);
        assert_eq!((legacy.name.as_str(), legacy.selected.as_deref()), ("legacy", Some(":legacy")));
        assert!(tree[3].unresolved);
        assert_eq!(tree[3].requested.as_deref(), Some("9"));
    }

    #[test]
    fn an_empty_configuration_has_no_dependencies() {
        assert!(
            parse_report("compileClasspath - Compile classpath for source set 'main'.\nNo dependencies\n").is_empty()
        );
    }

    #[test]
    fn rejects_names_that_are_not_configurations_or_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let options = SyncOptions::default();
        let cancel = CancellationToken::new();
        assert!(
            gradle_dependencies(tmp.path(), &Default::default(), &options, ":", "x --init-script y", &cancel).is_err()
        );
        assert!(
            gradle_dependencies(tmp.path(), &Default::default(), &options, "app", "runtimeClasspath", &cancel).is_err()
        );
    }

    #[test]
    fn reports_are_kept_per_project_and_configuration_until_a_build_file_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cache = root.join("cache");
        std::fs::write(root.join("settings.gradle"), "include 'app'").unwrap();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let model = gradle::load(root).unwrap();
        assert!(gradle_reports(root, &cache, &model).0.is_empty());
        let report = |project: &str, configuration: &str, version: &str| GradleReport {
            project: project.into(),
            configuration: configuration.into(),
            dependencies: vec![dep("org.a", "b", Some(version))],
        };
        save_gradle_report(root, &cache, &model, &report(":app", "runtimeClasspath", "1.0")).unwrap();
        save_gradle_report(root, &cache, &model, &report(":app", "compileClasspath", "1.0")).unwrap();
        // Reading a report again replaces what was read before.
        save_gradle_report(root, &cache, &model, &report(":app", "runtimeClasspath", "2.0")).unwrap();
        assert_eq!(
            gradle_reports(root, &cache, &model).0,
            [report(":app", "compileClasspath", "1.0"), report(":app", "runtimeClasspath", "2.0")]
        );
        // A comment changes nothing Gradle reads; a dependency does.
        std::fs::write(root.join("build.gradle"), "// notes").unwrap();
        assert_eq!(gradle_reports(root, &cache, &model).0.len(), 2);
        std::fs::write(root.join("build.gradle"), "dependencies { implementation 'org.a:b:3.0' }").unwrap();
        // The dependency change retires the reports to the stale fallback.
        let (fresh, stale) = gradle_reports(root, &cache, &model);
        assert!(fresh.is_empty());
        assert_eq!(stale.len(), 2);
        save_gradle_report(root, &cache, &model, &report(":", "compileClasspath", "3.0")).unwrap();
        let (fresh, stale) = gradle_reports(root, &cache, &model);
        assert_eq!(fresh, [report(":", "compileClasspath", "3.0")]);
        // The fresh analysis replaced the stale report of the same project and configuration.
        assert_eq!(stale, [report(":app", "compileClasspath", "1.0"), report(":app", "runtimeClasspath", "2.0")]);
    }

    #[cfg(unix)]
    #[test]
    fn runs_the_report_of_the_project_and_configuration() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("settings.gradle"), "include 'app'").unwrap();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let launcher = root.join("fake-gradle");
        std::fs::write(&launcher, "#!/bin/sh\necho \"$@\" > args\necho '\\--- org.a:b:1.0'\n").unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let options = SyncOptions {
            gradle_command: Some(launcher.to_string_lossy().into_owned()),
            offline: true,
            ..Default::default()
        };
        let tree = gradle_dependencies(
            root,
            &gradle::load(root).unwrap(),
            &options,
            ":app",
            "review.tools",
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(tree, vec![dep("org.a", "b", Some("1.0"))]);
        assert_eq!(
            std::fs::read_to_string(root.join("args")).unwrap().trim(),
            "--console=plain -q :app:dependencies --configuration=review.tools --offline"
        );
    }

    #[test]
    fn saved_reports_are_the_ones_the_external_libraries_reader_sees() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("settings.gradle"), "").unwrap();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let model = gradle::load(root).unwrap();
        let cache = root.join(".cache");
        std::fs::create_dir_all(&cache).unwrap();
        let report = GradleReport {
            project: ":".into(),
            configuration: "runtimeClasspath".into(),
            dependencies: parse_report("+--- com.example:resolved:2.5\n"),
        };
        save_gradle_report(root, &cache, &model, &report).unwrap();
        let seen = crate::dependency_coordinates(
            root,
            &crate::BuildModel { maven: None, gradle: vec![model.clone()], sbt: Vec::new() },
            &cache,
        );
        assert_eq!(seen.len(), 1);
        assert_eq!((seen[0].group_id.as_str(), seen[0].artifact_id.as_str()), ("com.example", "resolved"));
        // A changed build file keeps the report as the stale fallback: the new script
        // declaration is listed, and so is what the build resolved last, marked stale —
        // with its resolved version and the stale flag, not a marked-up version string.
        std::fs::write(root.join("build.gradle"), "implementation 'com.example:other:3.0'\n").unwrap();
        let stale = crate::dependency_coordinates(
            root,
            &crate::BuildModel { maven: None, gradle: vec![model.clone()], sbt: Vec::new() },
            &cache,
        );
        let listed: Vec<_> = stale
            .iter()
            .map(|c| format!("{}:{}:{}{}", c.group_id, c.artifact_id, c.version, if c.stale { "@stale" } else { "" }))
            .collect();
        assert_eq!(listed, ["com.example:other:3.0", "com.example:resolved:2.5@stale"]);

        // Re-running the same configuration without another edit replaces the kept stale
        // report: the fresh coordinates stay, no stale duplicates linger.
        let report = GradleReport {
            project: ":".into(),
            configuration: "runtimeClasspath".into(),
            dependencies: parse_report("+--- com.example:resolved:2.6\n"),
        };
        save_gradle_report(root, &cache, &model, &report).unwrap();
        let refreshed = crate::dependency_coordinates(
            root,
            &crate::BuildModel { maven: None, gradle: vec![model], sbt: Vec::new() },
            &cache,
        );
        assert_eq!(refreshed.len(), 2);
        assert!(refreshed.iter().all(|c| !c.stale), "{refreshed:?}");
        assert!(
            refreshed
                .iter()
                .any(|c| (&*c.group_id, &*c.artifact_id, &*c.version) == ("com.example", "resolved", "2.6")),
            "{refreshed:?}"
        );
    }
}
