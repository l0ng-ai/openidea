//! `build.dependencies`: the Dependency Analyzer's Maven / Gradle trees as the flat
//! list the plugin API passes (records can't nest), each module a root.

use ide_build::{BuildModel, GradleDependency, GradleReport, MavenDependency, MavenModel, MavenProject, Omission};
use ide_core::ipc_path::to_ipc;
use ide_core::settings::{ArtifactKind as SettingsArtifactKind, Settings};
use ide_plugin::{
    ArtifactInfo, ArtifactKind, ArtifactOrigin, DependencyNode, DependencyStatus, HostError, MavenDependencyNode,
    MavenPluginInfo, MavenProjectInfo, SdkInfo,
};
use ide_sdk::SdkKind;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Most nodes one call returns.
const MAX_NODES: usize = 100_000;

/// What the IDE has resolved of a project's builds, without running a build tool.
#[derive(Clone, Debug, Default)]
pub struct BuildGraph {
    /// Maven modules with their dependencies (with the transitive ones after a sync).
    pub maven: Vec<MavenProject>,
    pub gradle: Vec<GradleModule>,
}

/// A Gradle project and the reports the Dependency Analyzer read for it.
#[derive(Clone, Debug, Default)]
pub struct GradleModule {
    /// Gradle path (`:`, `:app`).
    pub path: String,
    /// One per configuration read.
    pub reports: Vec<GradleReport>,
}

/// The graph of `module` (a Maven `groupId:artifactId` or a Gradle path), or of every module.
pub fn dependency_nodes(graph: &BuildGraph, module: Option<&str>) -> Result<Vec<DependencyNode>, HostError> {
    let mut out = Nodes(Vec::new());
    let mut found = false;
    for p in graph.maven.iter().filter(|p| module.is_none_or(|m| m == p.key())) {
        found = true;
        let root = out.push(DependencyNode {
            group: p.group_id.clone(),
            artifact: p.artifact_id.clone(),
            version: p.version.clone(),
            scope: String::new(),
            status: DependencyStatus::Resolved,
            requested_version: None,
            parent: None,
        })?;
        out.maven(&p.dependencies, root)?;
    }
    for g in graph.gradle.iter().filter(|g| module.is_none_or(|m| m == g.path)) {
        found = true;
        let root = out.push(DependencyNode {
            group: String::new(),
            artifact: g.path.clone(),
            version: String::new(),
            scope: String::new(),
            status: DependencyStatus::Resolved,
            requested_version: None,
            parent: None,
        })?;
        for report in &g.reports {
            out.gradle(&report.dependencies, &report.configuration, root)?;
        }
    }
    match module {
        Some(m) if !found => Err(HostError::NotFound(format!("no Maven or Gradle module `{m}` in this project"))),
        _ => Ok(out.0),
    }
}

const ALL_SDK_KINDS: [(&str, SdkKind); 14] = [
    ("jdk", SdkKind::Jdk),
    ("maven", SdkKind::Maven),
    ("python", SdkKind::Python),
    ("node", SdkKind::Node),
    ("php", SdkKind::Php),
    ("package-manager", SdkKind::PackageManager),
    ("rust", SdkKind::Rust),
    ("go", SdkKind::Go),
    ("typescript", SdkKind::TypeScript),
    ("ruby", SdkKind::Ruby),
    ("zig", SdkKind::Zig),
    ("dotnet", SdkKind::Dotnet),
    ("flutter", SdkKind::Flutter),
    ("xcode", SdkKind::Xcode),
];

pub(super) fn parse_sdk_kind_list(kind: Option<&str>) -> Result<Vec<(&'static str, SdkKind)>, HostError> {
    match kind {
        None => Ok(ALL_SDK_KINDS.to_vec()),
        Some(raw) => ALL_SDK_KINDS
            .iter()
            .copied()
            .find(|(name, _)| *name == raw)
            .map(|pair| vec![pair])
            .ok_or_else(|| HostError::Invalid(format!("unknown SDK kind `{raw}`"))),
    }
}

fn normalized_path(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

fn active_sdk_path(root: &Path, settings: &Settings, kind: SdkKind, trusted: bool) -> Option<PathBuf> {
    match kind {
        SdkKind::Jdk => ide_sdk::apply::project_jdk(root, settings).map(|j| j.home),
        SdkKind::Maven => ide_sdk::apply::setting_path(root, &settings.languages.java.maven.home),
        SdkKind::Python => ide_sdk::apply::python_interpreter(root, settings),
        SdkKind::Node => ide_sdk::apply::setting_path(root, &settings.languages.node.interpreter),
        SdkKind::Php => ide_sdk::apply::setting_path(root, &settings.languages.php.interpreter),
        SdkKind::PackageManager => ide_sdk::apply::setting_path(root, &settings.languages.node.package_manager),
        SdkKind::Rust => ide_sdk::apply::setting_path(root, &settings.languages.rust.toolchain),
        SdkKind::Go => ide_sdk::apply::setting_path(root, &settings.languages.go.goroot),
        SdkKind::TypeScript => ide_sdk::apply::tsdk_with_trust(root, settings, trusted).or_else(|| {
            ide_sdk::apply::native_tsdk_with_trust(root, settings, trusted).map(|_| {
                match settings.languages.typescript.version.trim() {
                    "" | "auto" | "workspace" => root.join("node_modules/typescript/lib"),
                    custom => ide_sdk::apply::setting_path(root, custom)
                        .unwrap_or_else(|| root.join("node_modules/typescript/lib")),
                }
            })
        }),
        SdkKind::Ruby => ide_sdk::apply::ruby_interpreter(root, settings),
        SdkKind::Zig => ide_sdk::apply::setting_path(root, &settings.languages.zig.zig),
        SdkKind::Dotnet => None,
        SdkKind::Flutter => ide_sdk::apply::setting_path(root, &settings.languages.flutter.sdk),
        SdkKind::Xcode => ide_sdk::apply::setting_path(root, &settings.languages.swift.xcode),
    }
    .map(|p| normalized_path(&p))
}

/// Discovers installed SDKs / toolchains relevant to the project at `root`,
/// marking the active configured selection per kind.
pub fn discover_sdks(
    host: &crate::Host,
    root: &Path,
    settings: &Settings,
    kind: Option<&str>,
) -> Result<Vec<SdkInfo>, HostError> {
    let kinds = parse_sdk_kind_list(kind)?;
    if kinds.iter().any(|(_, k)| *k == SdkKind::Jdk) {
        host.apply_added_jdks();
    }
    let trusted = host.trust.window_trusted(root).unwrap_or(false);
    let mut out = Vec::new();
    for (kind_name, sdk_kind) in kinds {
        let active = active_sdk_path(root, settings, sdk_kind, trusted);
        let mut sdks = ide_sdk::detect(sdk_kind, Some(root));
        if sdk_kind == SdkKind::Python
            && let Some(py_path) = ide_sdk::apply::python_interpreter(root, settings)
            && !sdks.iter().any(|s| normalized_path(&s.path) == normalized_path(&py_path))
            && let Some(sdk) = ide_sdk::python_interpreter_sdk(&py_path, Some(root))
        {
            sdks.push(sdk);
        }
        for sdk in sdks {
            let is_active = active.as_ref().is_some_and(|act| {
                normalized_path(&sdk.path) == *act || sdk.home.as_deref().is_some_and(|h| normalized_path(h) == *act)
            });
            out.push(SdkInfo {
                kind: kind_name.to_owned(),
                name: sdk.name,
                path: to_ipc(&sdk.path),
                version: sdk.version,
                source: sdk.source,
                home: sdk.home.as_deref().map(to_ipc),
                active: is_active,
            });
        }
    }
    Ok(out)
}

/// Returns deployable WAR modules discovered from the project's build model
/// followed by user-configured `projectStructure.artifacts`.
pub fn discover_artifacts(root: &Path, model: &BuildModel, settings: &Settings) -> Vec<ArtifactInfo> {
    let mut out: Vec<ArtifactInfo> = ide_build::web::artifacts(root, model)
        .into_iter()
        .map(|a| ArtifactInfo {
            id: a.id,
            origin: ArtifactOrigin::BuildModel,
            tool: a.tool,
            name: a.name,
            kind: ArtifactKind::War,
            module: a.module,
            output_directory: String::new(),
            main_class: String::new(),
            include_libraries: Vec::new(),
        })
        .collect();
    out.extend(settings.project_structure.artifacts.iter().map(|a| ArtifactInfo {
        id: format!("project:{}", a.name),
        origin: ArtifactOrigin::ProjectStructure,
        tool: "project".into(),
        name: a.name.clone(),
        kind: match a.kind {
            SettingsArtifactKind::Jar => ArtifactKind::Jar,
            SettingsArtifactKind::War => ArtifactKind::War,
            SettingsArtifactKind::WarExploded => ArtifactKind::WarExploded,
        },
        module: a.module.clone(),
        output_directory: a.output_directory.clone(),
        main_class: a.main_class.clone(),
        include_libraries: a.include_libraries.clone(),
    }));
    out
}

struct Nodes(Vec<DependencyNode>);

impl Nodes {
    fn push(&mut self, node: DependencyNode) -> Result<u32, HostError> {
        if self.0.len() >= MAX_NODES {
            return Err(HostError::Failed(format!(
                "the dependency graph has more than {MAX_NODES} nodes; ask for one module"
            )));
        }
        self.0.push(node);
        Ok((self.0.len() - 1) as u32)
    }

    fn maven(&mut self, deps: &[MavenDependency], parent: u32) -> Result<(), HostError> {
        for d in deps {
            let version = d.version.clone().unwrap_or_default();
            let (status, version, requested) = match d.omitted {
                // `version` lost to `conflict_with`.
                Some(Omission::Conflict) => (
                    DependencyStatus::OmittedForConflict,
                    d.conflict_with.clone().unwrap_or_else(|| version.clone()),
                    Some(version),
                ),
                Some(Omission::Duplicate | Omission::Cycle) => {
                    (DependencyStatus::OmittedForDuplicate, version, d.managed_from.clone())
                }
                None if d.managed_from.is_some() => (DependencyStatus::VersionManaged, version, d.managed_from.clone()),
                None => (DependencyStatus::Resolved, version, None),
            };
            let index = self.push(DependencyNode {
                group: d.group_id.clone(),
                artifact: d.artifact_id.clone(),
                requested_version: requested.filter(|r| *r != version),
                version,
                scope: d.scope.clone(),
                status,
                parent: Some(parent),
            })?;
            self.maven(&d.children, index)?;
        }
        Ok(())
    }

    fn gradle(&mut self, deps: &[GradleDependency], configuration: &str, parent: u32) -> Result<(), HostError> {
        // A constraint is not a dependency: it occurs as one elsewhere in the tree.
        for d in deps.iter().filter(|d| !d.constraint) {
            let (status, version, requested) = if d.project || d.unresolved {
                (DependencyStatus::Resolved, String::new(), None)
            } else {
                match (&d.requested, &d.selected) {
                    (_, None) => (DependencyStatus::Resolved, d.requested.clone().unwrap_or_default(), None),
                    // A platform or a constraint supplies the version.
                    (None, Some(selected)) => (DependencyStatus::VersionManaged, selected.clone(), None),
                    // Conflict resolution picked another version than this exact request.
                    (Some(requested), Some(selected)) if exact_version(requested) => {
                        (DependencyStatus::OmittedForConflict, selected.clone(), Some(requested.clone()))
                    }
                    // A range or a rich version (`1.+`, `{strictly 2.0}`) resolved as asked.
                    (Some(requested), Some(selected)) => {
                        (DependencyStatus::Resolved, selected.clone(), Some(requested.clone()))
                    }
                }
            };
            let status = if d.repeated && status == DependencyStatus::Resolved {
                DependencyStatus::OmittedForDuplicate
            } else {
                status
            };
            let index = self.push(DependencyNode {
                group: d.group.clone(),
                artifact: d.name.clone(),
                requested_version: requested.filter(|r| *r != version),
                version,
                scope: configuration.to_owned(),
                status,
                parent: Some(parent),
            })?;
            self.gradle(&d.children, configuration, index)?;
        }
        Ok(())
    }
}

/// `1.2.3`, not a range, dynamic or rich version (`[1,2)`, `1.+`, `latest.release`, `{strictly 1}`).
fn exact_version(v: &str) -> bool {
    !v.is_empty() && !v.starts_with("latest.") && !v.contains(['[', ']', '(', ')', ',', '+', '{', '}', ' '])
}

/// All Maven modules across the loaded scopes (API 1.23).
pub fn maven_projects(models: &[MavenModel]) -> Vec<MavenProjectInfo> {
    let mut out = Vec::new();
    for m in models {
        let synced = m.synced_at.is_some();
        for p in &m.projects {
            out.push(MavenProjectInfo {
                pom: p.pom.clone(),
                dir: p.dir.clone(),
                group_id: p.group_id.clone(),
                artifact_id: p.artifact_id.clone(),
                version: p.version.clone(),
                packaging: p.packaging.clone(),
                display_name: p.display_name.clone(),
                parent: p.parent.clone(),
                modules: p.modules.clone(),
                aggregated: p.aggregated,
                plugins: p
                    .plugins
                    .iter()
                    .map(|pl| MavenPluginInfo {
                        group_id: pl.group_id.clone(),
                        artifact_id: pl.artifact_id.clone(),
                        version: pl.version.clone(),
                        prefix: pl.prefix.clone(),
                        goals: pl.goals.clone(),
                    })
                    .collect(),
                profiles: p.profiles.clone(),
                synced,
                stale: m.stale,
            });
        }
    }
    out
}

fn norm_pom_key(path: &str) -> String {
    let mut s = path.replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_owned();
    }
    s.trim_end_matches('/').to_owned()
}

/// Full dependency tree for Maven module `pom` (with classifier, type, optional, and local JAR size) (API 1.23).
pub fn maven_dependencies(
    models: &[(PathBuf, MavenModel, Option<PathBuf>)],
    pom: &str,
) -> Result<Vec<MavenDependencyNode>, HostError> {
    let wanted = norm_pom_key(pom);
    let mut found: Option<(&MavenProject, Option<&Path>)> = None;
    for (scope_root, m, repo) in models {
        if let Some(project) = m.projects.iter().find(|p| {
            let rel = norm_pom_key(&p.pom);
            if rel == wanted {
                return true;
            }
            let joined = norm_pom_key(&scope_root.join(&p.pom).to_string_lossy());
            joined == wanted
                || ide_core::canonicalize(scope_root.join(&p.pom))
                    .ok()
                    .is_some_and(|c| norm_pom_key(&c.to_string_lossy()) == wanted)
        }) {
            found = Some((project, repo.as_deref()));
            break;
        }
    }
    let Some((project, repo)) = found else {
        return Err(HostError::NotFound(format!("no Maven module `{pom}` in this project")));
    };
    let mut out = Vec::new();
    let mut size_cache = ArtifactSizeCache::new();
    let root_idx = 0u32;
    out.push(MavenDependencyNode {
        group: project.group_id.clone(),
        artifact: project.artifact_id.clone(),
        version: project.version.clone(),
        kind: project.packaging.clone(),
        classifier: None,
        scope: String::new(),
        optional: false,
        status: DependencyStatus::Resolved,
        requested_version: None,
        size_bytes: None,
        parent: None,
    });
    push_maven_deps(&mut out, &project.dependencies, root_idx, repo, &mut size_cache)?;
    Ok(out)
}

type ArtifactSizeCache = HashMap<(String, String, String, String, Option<String>), Option<u64>>;

fn push_maven_deps(
    out: &mut Vec<MavenDependencyNode>,
    deps: &[MavenDependency],
    parent: u32,
    repo: Option<&Path>,
    size_cache: &mut ArtifactSizeCache,
) -> Result<(), HostError> {
    for d in deps {
        if out.len() >= MAX_NODES {
            return Err(HostError::Failed(format!(
                "the dependency graph has more than {MAX_NODES} nodes; ask for one module"
            )));
        }
        let raw_version = d.version.clone().unwrap_or_default();
        let (status, version, requested) = match d.omitted {
            Some(Omission::Conflict) => (
                DependencyStatus::OmittedForConflict,
                d.conflict_with.clone().unwrap_or_else(|| raw_version.clone()),
                Some(raw_version.clone()),
            ),
            Some(Omission::Duplicate | Omission::Cycle) => {
                (DependencyStatus::OmittedForDuplicate, raw_version.clone(), d.managed_from.clone())
            }
            None if d.managed_from.is_some() => {
                (DependencyStatus::VersionManaged, raw_version.clone(), d.managed_from.clone())
            }
            None => (DependencyStatus::Resolved, raw_version.clone(), None),
        };
        let coord_version = if raw_version.is_empty() { &version } else { &raw_version };
        let size_bytes = repo.and_then(|r| {
            let key = (
                d.group_id.clone(),
                d.artifact_id.clone(),
                coord_version.clone(),
                d.kind.clone(),
                d.classifier.clone(),
            );
            *size_cache.entry(key).or_insert_with(|| {
                artifact_file_size(r, &d.group_id, &d.artifact_id, coord_version, &d.kind, d.classifier.as_deref())
            })
        });
        let idx = out.len() as u32;
        out.push(MavenDependencyNode {
            group: d.group_id.clone(),
            artifact: d.artifact_id.clone(),
            requested_version: requested.filter(|r| *r != version),
            version,
            kind: d.kind.clone(),
            classifier: d.classifier.clone(),
            scope: d.scope.clone(),
            optional: d.optional,
            status,
            size_bytes,
            parent: Some(parent),
        });
        push_maven_deps(out, &d.children, idx, repo, size_cache)?;
    }
    Ok(())
}

fn artifact_file_size(
    repo: &Path,
    group: &str,
    artifact: &str,
    version: &str,
    kind: &str,
    classifier: Option<&str>,
) -> Option<u64> {
    if group.is_empty() || artifact.is_empty() || version.is_empty() {
        return None;
    }
    let (ext, effective_classifier) = match kind {
        "" | "jar" | "bundle" | "maven-plugin" | "ejb" | "eclipse-plugin" => ("jar", classifier),
        "test-jar" => ("jar", classifier.or(Some("tests"))),
        other => (other, classifier),
    };
    let mut path = repo.to_path_buf();
    for seg in group.split('.') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains(['/', '\\', '\0']) {
            return None;
        }
        path.push(seg);
    }
    if artifact == "." || artifact == ".." || version == "." || version == ".." {
        return None;
    }
    path.push(artifact);
    path.push(version);
    let file_name = match effective_classifier.filter(|c| !c.is_empty()) {
        Some(c) => format!("{artifact}-{version}-{c}.{ext}"),
        None => format!("{artifact}-{version}.{ext}"),
    };
    path.push(file_name);
    std::fs::metadata(path).ok().filter(|m| m.is_file()).map(|m| m.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn maven(group: &str, artifact: &str, version: &str, scope: &str) -> MavenDependency {
        MavenDependency {
            group_id: group.into(),
            artifact_id: artifact.into(),
            version: Some(version.into()),
            kind: "jar".into(),
            scope: scope.into(),
            ..Default::default()
        }
    }

    fn gradle(group: &str, name: &str, requested: Option<&str>, selected: Option<&str>) -> GradleDependency {
        GradleDependency {
            group: group.into(),
            name: name.into(),
            requested: requested.map(Into::into),
            selected: selected.map(Into::into),
            ..Default::default()
        }
    }

    /// (group, artifact, version, scope, status, requested, parent) of every node.
    type Row<'a> = (&'a str, &'a str, &'a str, &'a str, DependencyStatus, Option<&'a str>, Option<u32>);

    fn rows(nodes: &[DependencyNode]) -> Vec<Row<'_>> {
        nodes
            .iter()
            .map(|n| {
                (
                    n.group.as_str(),
                    n.artifact.as_str(),
                    n.version.as_str(),
                    n.scope.as_str(),
                    n.status,
                    n.requested_version.as_deref(),
                    n.parent,
                )
            })
            .collect()
    }

    fn graph() -> BuildGraph {
        let mut lang3_lost = maven("org.apache.commons", "commons-lang3", "3.12.0", "compile");
        lang3_lost.omitted = Some(Omission::Conflict);
        lang3_lost.conflict_with = Some("3.14.0".into());
        let mut text = maven("org.apache.commons", "commons-text", "1.11.0", "compile");
        text.children = vec![lang3_lost];
        let mut logging = maven("commons-logging", "commons-logging", "1.3.0", "compile");
        logging.managed_from = Some("1.2".into());
        let mut junit_again = maven("junit", "junit", "4.13.2", "test");
        junit_again.omitted = Some(Omission::Duplicate);
        let mut hamcrest = maven("org.hamcrest", "hamcrest", "2.2", "test");
        hamcrest.children = vec![junit_again];
        let app = MavenProject {
            group_id: "com.example".into(),
            artifact_id: "app".into(),
            version: "1.0".into(),
            dependencies: vec![
                maven("org.apache.commons", "commons-lang3", "3.14.0", "compile"),
                text,
                logging,
                hamcrest,
            ],
            ..Default::default()
        };
        let mut databind = gradle("com.fasterxml.jackson.core", "jackson-databind", Some("2.15.0"), Some("2.15.3"));
        databind.repeated = true;
        let mut web = gradle("org.springframework.boot", "spring-boot-starter-web", None, Some("3.2.0"));
        web.children = vec![databind];
        let mut constraint = gradle("com.google.guava", "guava", Some("32.1.3-jre"), None);
        constraint.constraint = true;
        let mut core = gradle("", ":core", None, None);
        core.project = true;
        core.children = vec![constraint];
        let mut failed = gradle("org.missing", "gone", Some("9"), None);
        failed.unresolved = true;
        let report = GradleReport {
            project: ":web".into(),
            configuration: "runtimeClasspath".into(),
            dependencies: vec![
                web,
                core,
                gradle("org.slf4j", "slf4j-api", Some("2.+"), Some("2.0.13")),
                gradle("org.yaml", "snakeyaml", Some("2.2"), None),
                failed,
            ],
        };
        BuildGraph {
            maven: vec![app],
            gradle: vec![
                GradleModule { path: ":web".into(), reports: vec![report] },
                GradleModule { path: ":".into(), reports: Vec::new() },
            ],
        }
    }

    #[test]
    fn modules_are_roots_with_their_trees_flattened_under_them() {
        use DependencyStatus::*;
        let nodes = dependency_nodes(&graph(), None).unwrap();
        assert_eq!(
            rows(&nodes),
            [
                ("com.example", "app", "1.0", "", Resolved, None, None),
                ("org.apache.commons", "commons-lang3", "3.14.0", "compile", Resolved, None, Some(0)),
                ("org.apache.commons", "commons-text", "1.11.0", "compile", Resolved, None, Some(0)),
                (
                    "org.apache.commons",
                    "commons-lang3",
                    "3.14.0",
                    "compile",
                    OmittedForConflict,
                    Some("3.12.0"),
                    Some(2)
                ),
                ("commons-logging", "commons-logging", "1.3.0", "compile", VersionManaged, Some("1.2"), Some(0)),
                ("org.hamcrest", "hamcrest", "2.2", "test", Resolved, None, Some(0)),
                ("junit", "junit", "4.13.2", "test", OmittedForDuplicate, None, Some(5)),
                ("", ":web", "", "", Resolved, None, None),
                (
                    "org.springframework.boot",
                    "spring-boot-starter-web",
                    "3.2.0",
                    "runtimeClasspath",
                    VersionManaged,
                    None,
                    Some(7)
                ),
                (
                    "com.fasterxml.jackson.core",
                    "jackson-databind",
                    "2.15.3",
                    "runtimeClasspath",
                    OmittedForConflict,
                    Some("2.15.0"),
                    Some(8)
                ),
                ("", ":core", "", "runtimeClasspath", Resolved, None, Some(7)),
                ("org.slf4j", "slf4j-api", "2.0.13", "runtimeClasspath", Resolved, Some("2.+"), Some(7)),
                ("org.yaml", "snakeyaml", "2.2", "runtimeClasspath", Resolved, None, Some(7)),
                ("org.missing", "gone", "", "runtimeClasspath", Resolved, None, Some(7)),
                ("", ":", "", "", Resolved, None, None),
            ]
        );
    }

    #[test]
    fn one_module_by_its_maven_key_or_gradle_path() {
        let maven = dependency_nodes(&graph(), Some("com.example:app")).unwrap();
        assert_eq!((maven.len(), maven[0].artifact.as_str()), (7, "app"));
        let gradle = dependency_nodes(&graph(), Some(":web")).unwrap();
        assert_eq!((gradle.len(), gradle[0].artifact.as_str(), gradle[1].parent), (7, ":web", Some(0)));
        // A Gradle project with no report read yet is known, with nothing under it.
        assert_eq!(dependency_nodes(&graph(), Some(":")).unwrap().len(), 1);
        let err = dependency_nodes(&graph(), Some("app")).unwrap_err();
        assert!(matches!(err, HostError::NotFound(_)), "{err:?}");
        assert!(dependency_nodes(&BuildGraph::default(), None).unwrap().is_empty());
    }

    #[test]
    fn a_graph_too_large_for_one_call_fails() {
        let app = MavenProject {
            group_id: "g".into(),
            artifact_id: "a".into(),
            dependencies: vec![maven("g", "d", "1", "compile"); MAX_NODES],
            ..Default::default()
        };
        let graph = BuildGraph { maven: vec![app], gradle: Vec::new() };
        assert!(matches!(dependency_nodes(&graph, None), Err(HostError::Failed(_))));
    }

    #[test]
    fn exact_versions() {
        for v in ["1.0", "32.1.3-jre", "2.15.0"] {
            assert!(exact_version(v), "{v}");
        }
        for v in ["", "1.+", "[1.0,2.0)", "latest.release", "{strictly 1.0}"] {
            assert!(!exact_version(v), "{v}");
        }
    }

    #[test]
    fn sdk_kinds_and_artifacts() {
        assert_eq!(parse_sdk_kind_list(None).unwrap().len(), 14);
        assert_eq!(parse_sdk_kind_list(Some("jdk")).unwrap(), vec![("jdk", SdkKind::Jdk)]);
        assert!(matches!(parse_sdk_kind_list(Some("unknown")), Err(HostError::Invalid(_))));

        let mut maven = ide_build::MavenModel::default();
        maven.projects = vec![
            MavenProject {
                pom: "app/pom.xml".into(),
                dir: "app".into(),
                artifact_id: "demo-app".into(),
                packaging: "war".into(),
                ..Default::default()
            },
            MavenProject {
                pom: "core/pom.xml".into(),
                dir: "core".into(),
                artifact_id: "core".into(),
                packaging: "jar".into(),
                ..Default::default()
            },
        ];
        let model = BuildModel {
            maven: Some(maven),
            gradle: vec![ide_build::GradleModel {
                projects: vec![ide_build::GradleProject {
                    path: ":web".into(),
                    name: "web".into(),
                    dir: "web".into(),
                    tasks: vec![ide_build::GradleTask { name: "war".into(), group: "build".into(), description: None }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
            sbt: Vec::new(),
        };
        let mut settings = Settings::default();
        settings.project_structure.artifacts.push(ide_core::settings::ArtifactConfig {
            name: "app:war exploded".into(),
            kind: SettingsArtifactKind::WarExploded,
            module: "web".into(),
            output_directory: "web/target/app".into(),
            main_class: String::new(),
            include_libraries: vec!["spring".into()],
        });
        assert_eq!(
            discover_artifacts(Path::new("/project"), &model, &settings),
            vec![
                ArtifactInfo {
                    id: "maven:app/pom.xml".into(),
                    origin: ArtifactOrigin::BuildModel,
                    tool: "maven".into(),
                    name: "demo-app".into(),
                    kind: ArtifactKind::War,
                    module: "app".into(),
                    output_directory: String::new(),
                    main_class: String::new(),
                    include_libraries: Vec::new(),
                },
                ArtifactInfo {
                    id: "gradle::web".into(),
                    origin: ArtifactOrigin::BuildModel,
                    tool: "gradle".into(),
                    name: "web".into(),
                    kind: ArtifactKind::War,
                    module: "web".into(),
                    output_directory: String::new(),
                    main_class: String::new(),
                    include_libraries: Vec::new(),
                },
                ArtifactInfo {
                    id: "project:app:war exploded".into(),
                    origin: ArtifactOrigin::ProjectStructure,
                    tool: "project".into(),
                    name: "app:war exploded".into(),
                    kind: ArtifactKind::WarExploded,
                    module: "web".into(),
                    output_directory: "web/target/app".into(),
                    main_class: String::new(),
                    include_libraries: vec!["spring".into()],
                },
            ]
        );
    }

    #[test]
    fn maven_projects_and_dependencies_include_sizes_and_omissions() {
        let dir = tempfile::tempdir().unwrap();
        let jar_path = dir.path().join("org/apache/commons/commons-lang3/3.14.0/commons-lang3-3.14.0.jar");
        std::fs::create_dir_all(jar_path.parent().unwrap()).unwrap();
        std::fs::write(&jar_path, vec![0u8; 2048]).unwrap();

        let test_jar_path = dir.path().join("com/example/shared/1.0.0/shared-1.0.0-tests.jar");
        std::fs::create_dir_all(test_jar_path.parent().unwrap()).unwrap();
        std::fs::write(&test_jar_path, vec![0u8; 512]).unwrap();

        let mut conflict = maven("org.apache.commons", "commons-lang3", "3.12.0", "compile");
        conflict.omitted = Some(Omission::Conflict);
        conflict.conflict_with = Some("3.14.0".into());

        let mut shared = maven("com.example", "shared", "1.0.0", "test");
        shared.kind = "test-jar".into();
        shared.optional = true;
        shared.children = vec![conflict];

        let mut app = MavenProject {
            pom: "app/pom.xml".into(),
            dir: "app".into(),
            group_id: "com.example".into(),
            artifact_id: "app".into(),
            version: "1.0".into(),
            packaging: "jar".into(),
            display_name: "app".into(),
            dependencies: vec![maven("org.apache.commons", "commons-lang3", "3.14.0", "compile"), shared],
            ..Default::default()
        };
        app.plugins.push(ide_build::MavenPlugin {
            group_id: "org.springframework.boot".into(),
            artifact_id: "spring-boot-maven-plugin".into(),
            version: Some("3.2.0".into()),
            prefix: "spring-boot".into(),
            goals: vec!["run".into()],
        });

        let mut model = ide_build::MavenModel::default();
        model.projects = vec![app];
        model.synced_at = Some(1234.0);
        model.stale = false;
        let projects = maven_projects(std::slice::from_ref(&model));
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].pom, "app/pom.xml");
        assert!(projects[0].synced);
        assert_eq!(projects[0].plugins[0].prefix, "spring-boot");

        let scope_root = dir.path().join("workspace");
        let models = vec![(scope_root.clone(), model, Some(dir.path().to_path_buf()))];
        let deps = maven_dependencies(&models, "app/pom.xml").unwrap();
        assert_eq!(deps.len(), 4);
        assert_eq!(deps[0].parent, None);
        assert_eq!(deps[1].size_bytes, Some(2048));
        assert_eq!(deps[2].kind, "test-jar");
        assert!(deps[2].optional);
        assert_eq!(deps[2].size_bytes, Some(512));
        assert_eq!(deps[3].status, DependencyStatus::OmittedForConflict);
        assert_eq!(deps[3].version, "3.14.0");
        assert_eq!(deps[3].requested_version.as_deref(), Some("3.12.0"));
        assert_eq!(deps[3].parent, Some(2));
        let abs_pom = scope_root.join("app/pom.xml");
        let deps_abs = maven_dependencies(&models, &abs_pom.to_string_lossy()).unwrap();
        assert_eq!(deps_abs.len(), 4);
        assert!(matches!(maven_dependencies(&[], "missing/pom.xml"), Err(HostError::NotFound(_))));
    }

    #[tokio::test]
    async fn discover_sdks_marks_workspace_typescript_active_only_when_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let host = crate::Host::new(crate::HostConfig::for_test(dir.path()));

        // TypeScript 6 (`tsserver.js`)
        let ts6 = dir.path().join("ts6");
        let lib6 = ts6.join("node_modules/typescript/lib");
        std::fs::create_dir_all(&lib6).unwrap();
        std::fs::write(ts6.join("node_modules/typescript/package.json"), r#"{"name":"typescript","version":"6.0.3"}"#)
            .unwrap();
        std::fs::write(lib6.join("tsserver.js"), "").unwrap();
        std::fs::write(lib6.join("typescript.js"), "").unwrap();

        let defaults = Settings::default();
        let untrusted = discover_sdks(&host, &ts6, &defaults, Some("typescript")).unwrap();
        assert_eq!(untrusted.len(), 1);
        assert!(!untrusted[0].active, "untrusted project must not activate workspace TypeScript");

        host.trust.decide(&ts6, true, false).unwrap();
        let trusted = discover_sdks(&host, &ts6, &defaults, Some("typescript")).unwrap();
        assert_eq!(trusted.len(), 1);
        assert!(trusted[0].active, "trusted project activates workspace TypeScript 6 by default");

        let mut bundled = Settings::default();
        bundled.languages.typescript.version = "bundled".into();
        let explicit_bundled = discover_sdks(&host, &ts6, &bundled, Some("typescript")).unwrap();
        assert!(!explicit_bundled[0].active, "explicit bundled keeps workspace TypeScript inactive");

        // TypeScript 7 (native `tsc` binary)
        let ts7 = dir.path().join("ts7");
        let os = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            os => os,
        };
        let arch = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            arch => arch,
        };
        let modules = ts7.join("node_modules");
        std::fs::create_dir_all(modules.join("typescript/lib")).unwrap();
        std::fs::write(modules.join("typescript/package.json"), r#"{"name":"typescript","version":"7.0.2"}"#).unwrap();
        let exe = if cfg!(windows) { "tsc.exe" } else { "tsc" };
        let native = modules.join(format!("@typescript/typescript-{os}-{arch}/lib")).join(exe);
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, "").unwrap();

        let untrusted7 = discover_sdks(&host, &ts7, &defaults, Some("typescript")).unwrap();
        assert_eq!(untrusted7.len(), 1);
        assert!(!untrusted7[0].active);

        host.trust.decide(&ts7, true, false).unwrap();
        let trusted7 = discover_sdks(&host, &ts7, &defaults, Some("typescript")).unwrap();
        assert_eq!(trusted7.len(), 1);
        assert!(trusted7[0].active, "trusted project activates workspace TypeScript 7 by default");
    }
}
