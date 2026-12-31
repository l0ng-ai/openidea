//! Maven projects for the Maven tool window, read straight from `pom.xml`:
//! coordinates, `<modules>` (aggregators), profiles, plugins (declared plus
//! the default lifecycle bindings of the packaging) and direct dependencies.
//!
//! `${properties}` are resolved through the parent chain, which is followed
//! into the local repository (`~/.m2/repository`) when the parent is not in the
//! project, together with imported BOMs. Nothing here runs Maven: [`crate::sync`]
//! later replaces plugins and dependencies with the effective build.

use crate::xml::{self, Element};
pub(crate) use ide_core::maven_config::interpolate;
use ide_core::{Pos, Range};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

mod activation;
pub mod completion;
/// Policy for IDE-owned public metadata requests, independent of Maven execution.
pub mod metadata_policy;
mod schema;
pub mod sources;
pub mod wrapper;

pub use activation::ProfileActivation;
use activation::{Activation, Env, MavenConfig};

/// Lets the IDE's own Maven runs (Reload, Build) use what the local repository already
/// has. Maven 3.9 re-resolves an artifact whose recorded origin repository (`_remote.repositories`)
/// isn't declared in the build, such as a vendor jar downloaded through another project or
/// installed by hand, and fails when no declared repository has it. Tracking under another
/// file name makes such artifacts count as locally installed. Maven goals the user runs keep
/// plain Maven's behaviour.
pub const LOCAL_REPO_TRACKING_ARG: &str = "-Daether.enhancedLocalRepository.trackingFilename=openidea.repositories";

/// Phases shown under "Lifecycle" (IDEA's default list).
pub const LIFECYCLE: &[&str] =
    &["clean", "validate", "compile", "test", "package", "verify", "install", "site", "deploy"];

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MavenModel {
    /// Members to reload after an external change. `None` for an unscoped reload.
    #[specta(optional)]
    pub stale_roots: Option<Vec<String>>,
    /// Those of `stale_roots` whose hashed build files changed since their sync: a follow-up
    /// reload runs only these.
    #[specta(optional)]
    pub changed_roots: Option<Vec<String>>,
    /// The sync hash only covers retained projects. Another POM can change their effective model.
    #[serde(skip)]
    #[specta(skip)]
    pub untracked_inputs: bool,
    /// Pre-order: every aggregator comes before its modules.
    pub projects: Vec<MavenProject>,
    /// Profiles declared by any project, first declaration wins.
    pub profiles: Vec<MavenProfile>,
    /// When the effective build was last read (Unix ms); `None` = only the static POM parse.
    pub synced_at: Option<f64>,
    /// Build files changed since that sync.
    pub stale: bool,
    pub sync_error: Option<String>,
    /// Dependencies whose POM the last sync didn't find. The sync worked: only their own
    /// dependencies are unknown.
    #[serde(default)]
    #[specta(optional)]
    pub missing_poms: Vec<crate::sync::MissingPom>,
    /// By project POM, the parent POMs Maven reads through `relativePath` above it, each with
    /// the project POM it is, if it is one.
    #[serde(skip)]
    #[specta(skip)]
    pub(crate) parent_poms: HashMap<String, Vec<(PathBuf, Option<String>)>>,
    /// Those parents of the projects that are not themselves a project. Recompute with
    /// [`MavenModel::refresh_parent_files`] after removing projects.
    #[serde(skip)]
    #[specta(skip)]
    pub(crate) parent_files: Vec<PathBuf>,
    /// The `.mvn` option files Maven reads for the projects (`maven.config`, `jvm.config`,
    /// `extensions.xml`) that exist: creating, editing or deleting one makes the sync stale.
    /// Hashed apart from [`build_files`] so caches from before keep their hash.
    #[serde(skip)]
    #[specta(skip)]
    pub(crate) option_files: Vec<PathBuf>,
    /// The `<activation><jdk>` values of the projects' own POMs that the JDK matches.
    #[serde(skip)]
    #[specta(skip)]
    pub(crate) jdk_activations: std::collections::BTreeSet<String>,
}

/// Non-Java JVM compiler configuration statically inferred from a Maven POM and its parent chain.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NonJavaCompilers {
    pub kotlin: bool,
    pub groovy: bool,
    pub scala: bool,
    /// Parent POMs were unreadable, build/core extensions are present, `maven-compiler-plugin`
    /// uses a non-`javac` `<compilerId>`, or packaging is non-standard: treat any non-Java
    /// source extension conservatively as compiled.
    pub unknown: bool,
}

impl NonJavaCompilers {
    pub(crate) const fn all() -> Self {
        Self { kotlin: true, groovy: true, scala: true, unknown: true }
    }

    pub(crate) const fn any(self) -> bool {
        self.kotlin || self.groovy || self.scala || self.unknown
    }

    pub(crate) fn matches_ext(self, ext: &str) -> bool {
        if self.unknown {
            matches!(ext, "kt" | "groovy" | "scala")
        } else {
            (self.kotlin && ext == "kt") || (self.groovy && ext == "groovy") || (self.scala && ext == "scala")
        }
    }

    pub(crate) fn record_plugin(&mut self, group_id: &str, artifact_id: &str) {
        let g = group_id.to_ascii_lowercase();
        let a = artifact_id.to_ascii_lowercase();
        if g.contains("kotlin") || a.contains("kotlin") {
            self.kotlin = true;
        }
        if g.contains("groovy") || a.contains("groovy") || g.contains("gmaven") || a.contains("gmaven") {
            self.groovy = true;
        }
        if g.contains("scala") || a.contains("scala") || a.contains("scalor") || a.contains("sbt-compiler") {
            self.scala = true;
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MavenProject {
    /// Owning project folder when displayed in a workspace.
    #[specta(optional)]
    pub project_root: Option<String>,
    /// Project-relative, `/`-separated (`pom.xml`, `core/pom.xml`).
    pub pom: String,
    /// Project-relative directory; `""` = the project root.
    pub dir: String,
    pub group_id: String,
    pub artifact_id: String,
    pub version: String,
    pub packaging: String,
    /// `<name>` (resolved), else the artifactId.
    pub display_name: String,
    /// `groupId:artifactId:version` of the parent POM.
    pub parent: Option<String>,
    /// Version managed by a Spring Boot parent or imported BOM in this POM.
    #[specta(optional)]
    pub spring_boot_version: Option<String>,
    /// `pom` paths of this aggregator's modules.
    pub modules: Vec<String>,
    /// Listed as a module of another project here.
    pub aggregated: bool,
    pub plugins: Vec<MavenPlugin>,
    pub dependencies: Vec<MavenDependency>,
    /// Last complete sync, independent of verbose tree diagnostics and the sync time.
    #[serde(skip)]
    #[specta(skip)]
    pub resolution: Option<u64>,
    /// Exclusions by dependency management key. A sync replaces the dependency tree
    /// but its output does not include the exclusions declared on each edge.
    #[serde(skip)]
    #[specta(skip)]
    pub dependency_exclusions: HashMap<String, Vec<(String, String)>>,
    /// Local classpath entries from the POM. The synced dependency tree has coordinates only.
    #[serde(skip)]
    pub system_paths: Vec<PathBuf>,
    /// A system-scope dependency may be missing from `system_paths`: its path needs a property
    /// only Maven knows (`${java.home}`), or its profile may be on for the JDK of a run.
    #[serde(skip)]
    pub maven_system_paths: bool,
    /// The parent POMs above this one that Maven looks for in the repositories only, but which are
    /// here, with the parents that only Maven 3 finds through `relativePath` from them:
    /// `groupId:artifactId:version` and the POM.
    #[serde(skip)]
    pub local_parents: Vec<(String, PathBuf)>,
    /// Non-Java compiler configuration inferred from this POM and its parent chain.
    /// `None` on manually constructed `MavenProject::default()` values (treated as unknown).
    #[serde(skip)]
    #[specta(skip)]
    pub non_java_compilers: Option<NonJavaCompilers>,
    /// Profile ids declared in this POM.
    pub profiles: Vec<String>,
    /// Java feature version the project compiles for (`maven.compiler.release`, `java.version`…).
    pub java_version: Option<u32>,
    /// `project.build.sourceEncoding` as the POM spells it (a Java charset name such as `ISO-8859-15`).
    pub source_encoding: Option<String>,
    /// Maven launcher: the nearest `mvnw` (absolute), else `mvn`. Inside the opened
    /// project the search stops at its root; outside it, the search stops before
    /// that root so a linked project keeps its own wrapper.
    pub command: String,
    /// Options before the goals (`-s`, `-Dmaven.repo.local=`); filled in by the shell from settings.
    pub options: Vec<String>,
    /// Environment for runs (`JAVA_HOME` of the matching JDK); filled in by the shell.
    pub env: BTreeMap<String, String>,
}

impl MavenProject {
    pub(crate) fn exclusions_for(&self, dep: &MavenDependency) -> &[(String, String)] {
        if self.dependency_exclusions.is_empty() {
            return &[];
        }
        let key =
            format!("{}:{}:{}:{}", dep.group_id, dep.artifact_id, dep.kind, dep.classifier.as_deref().unwrap_or(""));
        self.dependency_exclusions.get(&key).map_or(&[], Vec::as_slice)
    }

    pub fn key(&self) -> String {
        format!("{}:{}", self.group_id, self.artifact_id)
    }

    pub(crate) fn pom_args(&self) -> Option<[&str; 2]> {
        let file = self.pom.rsplit('/').next()?;
        (!file.is_empty() && !file.eq_ignore_ascii_case("pom.xml")).then_some(["-f", file])
    }

    /// What names the reactor of this top project in the IDE's build state.
    pub fn reactor_cache_key(&self) -> String {
        match self.pom_args() {
            Some(_) => format!("_alternate-pom-{}", blake3::hash(self.pom.as_bytes())),
            None => self.dir.clone(),
        }
    }
}

/// All projects belonging to the Maven reactor rooted at `top`, traversed through `<modules>`.
pub(crate) fn reactor_projects<'a>(m: &'a MavenModel, top: &'a MavenProject) -> Vec<&'a MavenProject> {
    reactor_projects_among(|| m.projects.iter(), top)
}

fn reactor_projects_among<'a, I: Iterator<Item = &'a MavenProject>>(
    all: impl Fn() -> I,
    top: &'a MavenProject,
) -> Vec<&'a MavenProject> {
    let mut projects = Vec::new();
    let mut pending = vec![top];
    let mut seen = HashSet::new();
    while let Some(p) = pending.pop() {
        if !seen.insert(&p.pom) {
            continue;
        }
        projects.push(p);
        pending.extend(all().filter(|child| p.modules.contains(&child.pom)));
    }
    projects
}

fn reactor_for<'a>(m: &'a MavenModel, target: &'a MavenProject) -> &'a MavenProject {
    if !target.aggregated {
        return target;
    }
    let matches =
        m.projects.iter().filter(|top| !top.aggregated && reactor_projects(m, top).iter().any(|p| p.pom == target.pom));
    nearest_top(target, matches).unwrap_or(target)
}

/// Of the reactor roots `matches` listing `target`: the nearest one above it, else the first.
fn nearest_top<'a>(
    target: &MavenProject,
    mut matches: impl Iterator<Item = &'a MavenProject>,
) -> Option<&'a MavenProject> {
    let first = matches.next();
    let ancestor = first
        .into_iter()
        .chain(matches)
        .filter(|top| top.dir.is_empty() || target.dir == top.dir || target.dir.starts_with(&format!("{}/", top.dir)))
        .max_by_key(|top| top.dir.len());
    ancestor.or(first)
}

/// Where Maven runs for the POMs of `m`, the model of the window at `root`: the folder of the
/// reactor root owning each one, by the folder of the opened or attached project and the POM, as
/// the model spells it and its real path. Empty when every reactor is in its project's own folder.
pub fn reactor_dirs(m: &MavenModel, root: &Path) -> HashMap<(PathBuf, PathBuf), PathBuf> {
    let owner = |p: &MavenProject| p.project_root.as_ref().map_or_else(|| root.to_path_buf(), PathBuf::from);
    let tops: Vec<_> = m.projects.iter().filter(|p| !p.aggregated).collect();
    // The usual project has nothing to walk for.
    if tops.iter().all(|top| root.join(&top.dir) == owner(top)) {
        return HashMap::new();
    }
    let mut out = HashMap::new();
    let owners: HashSet<PathBuf> = tops.iter().map(|top| owner(top)).collect();
    for of in owners {
        // Attached projects can hold the same POM with other modules unlinked.
        let own: Vec<_> = m.projects.iter().filter(|p| owner(p) == of).collect();
        let mut listed: HashMap<&str, (&MavenProject, Vec<&MavenProject>)> = HashMap::new();
        for top in own.iter().copied().filter(|p| !p.aggregated) {
            for p in reactor_projects_among(|| own.iter().copied(), top) {
                listed.entry(&p.pom).or_insert_with(|| (p, Vec::new())).1.push(top);
            }
        }
        for (pom, (p, tops)) in listed {
            let Some(top) = nearest_top(p, tops.into_iter()) else { continue };
            // A linked POM keeps the spelling of the settings (`../tools/pom.xml`).
            let path = root.join(pom);
            for path in ide_core::canonicalize(&path).ok().into_iter().chain([path]) {
                out.insert((of.clone(), path), root.join(&top.dir));
            }
        }
    }
    out
}

/// The linked reactor root owning the project at `pom` (project-relative).
pub(crate) fn reactor_for_pom<'a>(m: &'a MavenModel, pom: &str) -> Option<&'a MavenProject> {
    m.projects.iter().find(|p| p.pom == pom).map(|target| reactor_for(m, target))
}

/// The linked reactor root owning the project at `dir` (project-relative).
pub(crate) fn reactor_for_dir<'a>(m: &'a MavenModel, dir: &str) -> Option<&'a MavenProject> {
    m.projects.iter().find(|p| p.dir == dir).map(|target| reactor_for(m, target))
}

/// `/`-separated relative path from `from` to `to`, supporting sibling (`../app`) and parent (`..`)
/// module layouts. Returns `None` when the paths do not share a root/drive.
pub(crate) fn relative_module_path(from: &Path, to: &Path) -> Option<String> {
    use std::path::Component;
    let from = crate::gradle::normalize(from);
    let to = crate::gradle::normalize(to);
    let from_comps: Vec<_> = from.components().collect();
    let to_comps: Vec<_> = to.components().collect();
    let common = from_comps.iter().zip(&to_comps).take_while(|(a, b)| a == b).count();
    let mut parts = Vec::new();
    for comp in &from_comps[common..] {
        match comp {
            Component::Normal(_) => parts.push("..".into()),
            Component::CurDir => {}
            Component::ParentDir | Component::Prefix(_) | Component::RootDir => return None,
        }
    }
    for comp in &to_comps[common..] {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::ParentDir => parts.push("..".into()),
            Component::CurDir => {}
            Component::Prefix(_) | Component::RootDir => return None,
        }
    }
    Some(parts.join("/"))
}

/// Maven `-pl` selector for `module` when invoked from reactor `top` (`None` when `module` is `top`).
pub(crate) fn module_selector(root: &Path, top: &MavenProject, module: &MavenProject) -> Option<String> {
    if top.pom == module.pom {
        return None;
    }
    let base = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let resolve_dir = |dir: &str| {
        let raw = if dir.is_empty() { base.clone() } else { base.join(dir) };
        ide_core::canonicalize(&raw).unwrap_or(raw)
    };
    let from = resolve_dir(&top.dir);
    let to = resolve_dir(&module.dir);
    if let Some(rel) = relative_module_path(&from, &to)
        && !rel.is_empty()
    {
        return Some(rel);
    }
    if !module.group_id.is_empty() && !module.artifact_id.is_empty() {
        Some(format!("{}:{}", module.group_id, module.artifact_id))
    } else if !module.artifact_id.is_empty() {
        Some(format!(":{}", module.artifact_id))
    } else {
        None
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MavenPlugin {
    pub group_id: String,
    pub artifact_id: String,
    pub version: Option<String>,
    /// Goal prefix (`clean`, `spring-boot`): goals run as `<prefix>:<goal>`.
    pub prefix: String,
    /// Sorted goal names.
    pub goals: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MavenDependency {
    pub group_id: String,
    pub artifact_id: String,
    pub version: Option<String>,
    /// `jar`, `pom`, `test-jar`…
    #[serde(rename = "type")]
    pub kind: String,
    pub classifier: Option<String>,
    pub scope: String,
    pub optional: bool,
    /// Transitive dependencies (only after a sync).
    pub children: Vec<MavenDependency>,
    /// Why Maven left this occurrence out of the resolved graph (`dependency:tree -Dverbose`).
    #[serde(default)]
    #[specta(optional)]
    pub omitted: Option<Omission>,
    /// The version that won when `omitted` is `Conflict`.
    #[serde(default)]
    #[specta(optional)]
    pub conflict_with: Option<String>,
    /// The version requested before `<dependencyManagement>` replaced it.
    #[serde(default)]
    #[specta(optional)]
    pub managed_from: Option<String>,
}

impl MavenDependency {
    /// Part of the resolved graph (not a verbose-tree placeholder for an omitted occurrence).
    pub fn resolved(&self) -> bool {
        self.omitted.is_none()
    }
}

/// Where the local repository `repo` keeps an artifact, whether it is there or not.
pub fn artifact_file(
    repo: &Path,
    group: &str,
    artifact: &str,
    version: &str,
    kind: &str,
    classifier: Option<&str>,
) -> Option<PathBuf> {
    if group.is_empty() || artifact.is_empty() || version.is_empty() {
        return None;
    }
    let (ext, effective_classifier) = match kind {
        "" | "jar" | "bundle" | "maven-plugin" | "ejb" | "eclipse-plugin" => ("jar", classifier),
        "test-jar" => ("jar", classifier.or(Some("tests"))),
        "java-source" => ("jar", classifier.or(Some("sources"))),
        "javadoc" => ("jar", classifier.or(Some("javadoc"))),
        "ejb-client" => ("jar", classifier.or(Some("client"))),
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
    Some(path)
}

/// Why a dependency occurrence is not part of the resolved graph.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Omission {
    /// Another occurrence of the same version is nearer the root.
    Duplicate,
    /// Another version is nearer the root (or declared first) and wins.
    Conflict,
    /// The artifact depends on itself through this path.
    Cycle,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MavenProfile {
    /// Owning project folder when displayed in a workspace.
    #[specta(optional)]
    pub project_root: Option<String>,
    pub id: String,
    /// On unless the Maven tool window turns it off: `activeByDefault` while no other profile of
    /// its POM is on, its `<activation>` holds, or `.mvn/maven.config`, Settings or `settings.xml`
    /// turn it on. Unticking such a profile passes `-P !id`.
    pub active_by_default: bool,
}

// ---------------------------------------------------------------- raw POM

#[derive(Clone, Debug, Default)]
struct ParentRef {
    group_id: String,
    artifact_id: String,
    version: String,
    relative_path: Option<String>,
}

impl ParentRef {
    fn coordinates(&self) -> String {
        format!("{}:{}:{}", self.group_id, self.artifact_id, self.version)
    }
}

#[derive(Clone, Debug, Default)]
struct RawDep {
    group_id: String,
    artifact_id: String,
    version: Option<String>,
    kind: Option<String>,
    classifier: Option<String>,
    scope: Option<String>,
    system_path: Option<String>,
    optional: Option<String>,
    exclusions: Vec<(String, String)>,
}

impl RawDep {
    fn resolved_exclusions(&self, props: &HashMap<String, String>) -> Vec<(String, String)> {
        self.exclusions.iter().map(|(g, a)| (interpolate(g, props), interpolate(a, props))).collect()
    }

    /// Inheritance uses raw keys. Dependency management matches after property expansion.
    fn resolved_key(&self, props: &HashMap<String, String>) -> String {
        let key = self.key();
        if key.contains("${") { interpolate(&key, props) } else { key }
    }

    fn key(&self) -> String {
        format!(
            "{}:{}:{}:{}",
            self.group_id,
            self.artifact_id,
            self.kind.as_deref().unwrap_or("jar"),
            self.classifier.as_deref().unwrap_or("")
        )
    }
}

#[derive(Clone, Debug, Default)]
struct RawPlugin {
    group_id: String,
    artifact_id: String,
    version: Option<String>,
    /// Goals bound by `<executions>`.
    goals: Vec<String>,
}

impl RawPlugin {
    fn key(&self) -> String {
        format!("{}:{}", self.group_id, self.artifact_id)
    }
}

#[derive(Clone, Debug, Default)]
struct RawProfile {
    id: String,
    activation: Activation,
    modules: Vec<String>,
    properties: Vec<(String, String)>,
    deps: Vec<RawDep>,
    managed: Vec<RawDep>,
    plugins: Vec<RawPlugin>,
    managed_plugins: Vec<RawPlugin>,
    compiler: CompilerLevel,
    managed_compiler: CompilerLevel,
    has_extensions: bool,
}

#[derive(Clone, Debug, Default)]
struct RawPom {
    group_id: Option<String>,
    artifact_id: String,
    version: Option<String>,
    packaging: Option<String>,
    name: Option<String>,
    parent: Option<ParentRef>,
    properties: Vec<(String, String)>,
    modules: Vec<String>,
    deps: Vec<RawDep>,
    managed: Vec<RawDep>,
    plugins: Vec<RawPlugin>,
    managed_plugins: Vec<RawPlugin>,
    profiles: Vec<RawProfile>,
    /// Of `<build><plugins>`.
    compiler: CompilerLevel,
    /// Of `<pluginManagement>`.
    managed_compiler: CompilerLevel,
    has_extensions: bool,
}

impl RawPom {
    fn packaging(&self) -> &str {
        self.packaging.as_deref().unwrap_or("jar")
    }

    /// Whether this POM is the `<parent>` that `parent` declares; `version` also compares the
    /// version. A range may select this local parent, so conservatively fingerprint it
    /// without reimplementing Maven's version ordering.
    fn is(&self, parent: &ParentRef, version: bool) -> bool {
        let group = self.group_id.as_ref().or(self.parent.as_ref().map(|p| &p.group_id));
        let own = self.version.as_ref().or(self.parent.as_ref().map(|p| &p.version));
        self.artifact_id == parent.artifact_id
            && group == Some(&parent.group_id)
            && (!version || own == Some(&parent.version) || parent.version.starts_with(['[', '(']))
    }

    /// The coordinates under which Maven takes this POM as a parent from outside the reactor, which it
    /// compares as they are written.
    fn parent_coordinates(&self) -> Option<String> {
        let group = self.group_id.as_ref().or(self.parent.as_ref().map(|p| &p.group_id))?;
        let version = self.version.as_ref().or(self.parent.as_ref().map(|p| &p.version))?;
        (self.packaging() == "pom").then(|| format!("{group}:{}:{version}", self.artifact_id))
    }
}

/// The Java level and `<compilerId>` of a `maven-compiler-plugin` `<configuration>`.
#[derive(Clone, Debug, Default)]
struct CompilerLevel {
    release: Option<String>,
    source: Option<String>,
    target: Option<String>,
    compiler_id: Option<String>,
}

impl CompilerLevel {
    /// The configuration of the compiler plugin among the plugins at `path` of `e`.
    fn read(e: &Element, path: &str) -> Self {
        let plugin = e
            .list(path, "plugin")
            .into_iter()
            .find(|p| p.text_of("artifactId").as_deref() == Some("maven-compiler-plugin"));
        let config = plugin.and_then(|p| p.child("configuration"));
        let value = |name: &str| config.and_then(|c| c.text_of(name));
        // An execution may override `<compilerId>` (e.g. `groovy-eclipse-compiler`) even when
        // plugin-level `<configuration>` leaves it at default `javac`.
        let exec_compiler_id = plugin.into_iter().flat_map(|p| p.list("executions", "execution")).find_map(|exec| {
            exec.child("configuration")
                .and_then(|c| c.text_of("compilerId"))
                .filter(|id| !id.trim().eq_ignore_ascii_case("javac"))
        });
        let compiler_id = exec_compiler_id.or_else(|| value("compilerId"));
        Self { release: value("release"), source: value("source"), target: value("target"), compiler_id }
    }

    /// Maven merges a plugin's configuration element by element: what `own` sets wins.
    fn merge(&mut self, own: &Self) {
        for (value, own) in [
            (&mut self.release, &own.release),
            (&mut self.source, &own.source),
            (&mut self.target, &own.target),
            (&mut self.compiler_id, &own.compiler_id),
        ] {
            if own.is_some() {
                value.clone_from(own);
            }
        }
    }

    /// The configuration the plugin runs with: its own, then what `<pluginManagement>` adds.
    fn with_managed(&self, managed: &Self) -> Self {
        let mut config = managed.clone();
        config.merge(self);
        config
    }
}

fn read_dep(e: &Element) -> Option<RawDep> {
    Some(RawDep {
        group_id: e.text_of("groupId")?,
        artifact_id: e.text_of("artifactId")?,
        version: e.text_of("version"),
        kind: e.text_of("type"),
        classifier: e.text_of("classifier"),
        scope: e.text_of("scope"),
        system_path: e.text_of("systemPath"),
        optional: e.text_of("optional"),
        exclusions: e
            .list("exclusions", "exclusion")
            .into_iter()
            .filter_map(|x| Some((x.text_of("groupId")?, x.text_of("artifactId")?)))
            .collect(),
    })
}

fn read_plugin(e: &Element) -> Option<RawPlugin> {
    let mut goals: Vec<String> = Vec::new();
    for exec in e.list("executions", "execution") {
        for g in exec.list("goals", "goal") {
            let g = g.text.trim();
            if !g.is_empty() && !goals.iter().any(|x| x == g) {
                goals.push(g.to_owned());
            }
        }
    }
    Some(RawPlugin {
        group_id: e.text_of("groupId").unwrap_or_else(|| "org.apache.maven.plugins".into()),
        artifact_id: e.text_of("artifactId")?,
        version: e.text_of("version"),
        goals,
    })
}

pub(crate) fn read_properties(e: Option<&Element>) -> Vec<(String, String)> {
    e.map(|p| p.children.iter().map(|c| (c.name.clone(), c.text.trim().to_owned())).collect()).unwrap_or_default()
}

fn texts(e: &Element, path: &str, item: &str) -> Vec<String> {
    e.list(path, item).iter().map(|m| m.text.trim().to_owned()).filter(|m| !m.is_empty()).collect()
}

/// Child modules of a project or profile: `<modules>` (model 4.0.0) plus `<subprojects>`,
/// which Maven 4 (model 4.1.0) uses instead.
fn module_names(e: &Element) -> Vec<String> {
    let mut names = texts(e, "modules", "module");
    names.extend(texts(e, "subprojects", "subproject"));
    names
}

fn build_has_extensions(e: &Element) -> bool {
    e.child("build").and_then(|b| b.child("extensions")).is_some()
        || e.list("build/plugins", "plugin")
            .into_iter()
            .any(|p| p.text_of("extensions").is_some_and(|v| v.trim().eq_ignore_ascii_case("true")))
}

fn read_build(e: &Element, plugins: &mut Vec<RawPlugin>, managed: &mut Vec<RawPlugin>) {
    plugins.extend(e.list("build/plugins", "plugin").into_iter().filter_map(read_plugin));
    managed.extend(e.list("build/pluginManagement/plugins", "plugin").into_iter().filter_map(read_plugin));
}

impl RawPom {
    fn spring_boot_version(&self) -> Option<String> {
        let parent = self
            .parent
            .as_ref()
            .filter(|p| p.group_id == "org.springframework.boot" && p.artifact_id == "spring-boot-starter-parent");
        let imports = self.managed.iter().filter(|dep| {
            dep.group_id == "org.springframework.boot"
                && dep.artifact_id == "spring-boot-dependencies"
                && dep.kind.as_deref() == Some("pom")
                && dep.scope.as_deref() == Some("import")
        });
        let mut versions = parent
            .into_iter()
            .map(|p| p.version.as_str())
            .chain(imports.map(|dep| dep.version.as_deref().unwrap_or_default()));
        let mut version = versions.next()?;
        if versions.next().is_some() {
            return None;
        }
        // Only local, literal properties may supply a version sent to Initializr.
        for _ in 0..10 {
            let Some(key) = version.strip_prefix("${").and_then(|s| s.strip_suffix('}')) else { break };
            let mut values = self.properties.iter().filter(|(k, _)| k == key);
            version = &values.next()?.1;
            if values.next().is_some() {
                return None;
            }
        }
        let valid = version.len() <= 64
            && version.as_bytes().first().is_some_and(u8::is_ascii_digit)
            && version.bytes().all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b));
        valid.then(|| version.to_owned())
    }
}

pub(crate) fn spring_boot_version(project: &Element) -> Option<String> {
    read_raw(project).spring_boot_version()
}

fn read_raw(project: &Element) -> RawPom {
    let parent = project.child("parent").and_then(|p| {
        Some(ParentRef {
            group_id: p.text_of("groupId")?,
            artifact_id: p.text_of("artifactId")?,
            version: p.text_of("version").unwrap_or_default(),
            // `<relativePath/>` (empty) means "look it up in the repository".
            relative_path: p.child("relativePath").map(|r| r.text.trim().to_owned()),
        })
    });
    let mut pom = RawPom {
        group_id: project.text_of("groupId"),
        artifact_id: project.text_of("artifactId").unwrap_or_default(),
        version: project.text_of("version"),
        packaging: project.text_of("packaging"),
        name: project.text_of("name"),
        parent,
        properties: read_properties(project.child("properties")),
        modules: module_names(project),
        deps: project.list("dependencies", "dependency").into_iter().filter_map(read_dep).collect(),
        managed: project
            .list("dependencyManagement/dependencies", "dependency")
            .into_iter()
            .filter_map(read_dep)
            .collect(),
        ..RawPom::default()
    };
    read_build(project, &mut pom.plugins, &mut pom.managed_plugins);
    pom.compiler = CompilerLevel::read(project, "build/plugins");
    pom.managed_compiler = CompilerLevel::read(project, "build/pluginManagement/plugins");
    pom.has_extensions = build_has_extensions(project);
    for p in project.list("profiles", "profile") {
        let mut profile = RawProfile {
            id: p.text_of("id").unwrap_or_else(|| "default".into()),
            activation: Activation::read(p),
            modules: module_names(p),
            properties: read_properties(p.child("properties")),
            deps: p.list("dependencies", "dependency").into_iter().filter_map(read_dep).collect(),
            managed: p
                .list("dependencyManagement/dependencies", "dependency")
                .into_iter()
                .filter_map(read_dep)
                .collect(),
            compiler: CompilerLevel::read(p, "build/plugins"),
            managed_compiler: CompilerLevel::read(p, "build/pluginManagement/plugins"),
            has_extensions: build_has_extensions(p),
            ..RawProfile::default()
        };
        read_build(p, &mut profile.plugins, &mut profile.managed_plugins);
        pom.profiles.push(profile);
    }
    pom
}

fn parse_pom(text: &str) -> Option<RawPom> {
    let root = xml::parse(text)?;
    (root.name == "project").then(|| read_raw(&root))
}

// ---------------------------------------------------------------- inheritance

/// Everything a POM inherits, with raw (uninterpolated) values: Maven interpolates
/// after inheritance, so `${project.version}` in a parent means the child's version.
#[derive(Clone, Debug, Default)]
struct Inherited {
    group_id: Option<String>,
    version: Option<String>,
    properties: HashMap<String, String>,
    deps: Vec<RawDep>,
    /// Copy-on-write so modules that add no `<dependencyManagement>` share their parent's table.
    managed: std::rc::Rc<Vec<RawDep>>,
    plugins: Vec<RawPlugin>,
    managed_plugins: Vec<RawPlugin>,
    /// A module usually inherits its compiler level from the parent's (managed) plugin
    /// configuration.
    compiler: CompilerLevel,
    managed_compiler: CompilerLevel,
    /// `<id>` and whether it is on unless the Maven tool window turns it off: profiles of the POM
    /// and its ancestors — Maven lets a child enable a parent's profiles with `-P`.
    profiles: Vec<(String, bool)>,
    /// A profile of the POM or an ancestor has a file condition, which looks at the folder of
    /// the project being built.
    per_project: bool,
    /// The POM or an ancestor names a parent that is neither in the project nor in the local
    /// repository, so what it sets is unknown.
    parent_missing: bool,
    /// The POM or an ancestor declares `<build><extensions>` or `<plugin><extensions>true</extensions>`.
    has_extensions: bool,
    /// A profile that is off declares a system-scope dependency.
    inactive_system_deps: bool,
}

fn merge_by<T: Clone>(base: &mut Vec<T>, own: &[T], key: impl Fn(&T) -> String) {
    if own.is_empty() {
        return;
    }
    let mut index: HashMap<String, usize> = base.iter().enumerate().map(|(i, b)| (key(b), i)).collect();
    for item in own {
        match index.get(&key(item)) {
            Some(&i) => base[i] = item.clone(),
            None => {
                index.insert(key(item), base.len());
                base.push(item.clone());
            }
        }
    }
}

fn merge_plugins(base: &mut Vec<RawPlugin>, own: &[RawPlugin]) {
    for p in own {
        match base.iter_mut().find(|b| b.key() == p.key()) {
            Some(b) => {
                if p.version.is_some() {
                    b.version = p.version.clone();
                }
                for g in &p.goals {
                    if !b.goals.contains(g) {
                        b.goals.push(g.clone());
                    }
                }
            }
            None => base.push(p.clone()),
        }
    }
}

const MAX_PARENT_DEPTH: usize = 10;

/// What scopes a cached [`Inherited`] context beyond its POM path and module packaging.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum ContextScope {
    /// No `-P`/`-D` options from `.mvn/maven.config` and no file-activated profiles.
    Default,
    /// Shared across every module reading this `.mvn/maven.config`.
    Config(PathBuf),
    /// Depends on a specific project folder ([`Inherited::per_project`]).
    Project(PathBuf),
}

struct Resolver {
    local_repo: Option<PathBuf>,
    activation: ProfileActivation,
    /// The `.mvn/maven.config` of each project folder.
    configs: HashMap<PathBuf, (PathBuf, std::rc::Rc<MavenConfig>)>,
    poms: HashMap<PathBuf, Option<RawPom>>,
    /// A parent's active profiles can differ by module packaging even with the same
    /// `maven.config` (or project folder when [`Inherited::per_project`]).
    contexts: HashMap<(PathBuf, ContextScope, String), Inherited>,
    /// Managed dependencies of an imported BOM, already interpolated with the BOM's own properties.
    resolved_boms: HashMap<PathBuf, std::rc::Rc<Vec<RawDep>>>,
    /// By POM, the parent Maven reads through `relativePath` ([`Resolver::maven_parent`]).
    maven_parents: HashMap<PathBuf, Option<PathBuf>>,
    /// Maven may import a BOM the resolver couldn't read or identify.
    untracked_import: bool,
    /// A project is [`Inherited::per_project`], or its parents go too deep to follow.
    incomplete: bool,
    /// The coordinates of every BOM imported.
    imported: HashSet<(String, String, String)>,
    /// The projects of the reactor, by coordinates: Maven imports a BOM from them before it looks
    /// in the repositories. Empty until they are known ([`read_reactor`]).
    own: HashMap<(String, String, String), PathBuf>,
    /// The BOMs being read, to break workspace and repository import cycles.
    importing: Vec<PathBuf>,
    /// The open POMs that stand in for a parent Maven looks for in the repositories only, by
    /// coordinates; none for those of several POMs.
    parents: HashMap<String, Option<PathBuf>>,
    /// Maven looks for a parent in the repositories only.
    parent_sought: bool,
    /// The local repository doesn't have a parent that Maven looks for there.
    parent_missing: bool,
}

/// `~/.m2/repository`, or `<localRepository>` from `~/.m2/settings.xml`.
pub fn default_local_repo() -> Option<PathBuf> {
    let m2 = dirs::home_dir()?.join(".m2");
    local_repository_of(&m2.join("settings.xml")).or(Some(m2.join("repository")))
}

/// The user `settings.xml` a build reads: the configured one (`~/` and project-relative
/// paths allowed), else the one `-s` in `.mvn/maven.config` names, else `~/.m2/settings.xml`.
pub fn user_settings_file(root: &Path, settings: &ide_core::settings::MavenSettings) -> Option<PathBuf> {
    let configured = settings.user_settings.trim();
    if configured.is_empty() {
        return MavenConfig::user_settings_in(root)
            .or_else(|| Some(dirs::home_dir()?.join(".m2").join("settings.xml")));
    }
    let path = match configured.strip_prefix("~/") {
        Some(rest) => dirs::home_dir()?.join(rest),
        None => PathBuf::from(configured),
    };
    Some(if path.is_absolute() { path } else { root.join(path) })
}

/// The profiles a `settings.xml` defines, for the Profiles list beside the POMs' own (as
/// IDEA lists them): checked by default when `<activeProfiles>` names them or they are
/// `activeByDefault`.
pub fn settings_profiles(settings: &Path) -> Vec<MavenProfile> {
    let Some(root) = xml::read_text(settings).as_deref().and_then(xml::parse) else {
        return Vec::new();
    };
    let active: Vec<String> =
        root.list("activeProfiles", "activeProfile").iter().map(|e| e.text.trim().to_owned()).collect();
    let mut profiles: Vec<MavenProfile> = Vec::new();
    for profile in root.list("profiles", "profile") {
        let Some(id) = profile.text_of("id") else { continue };
        if profiles.iter().any(|p| p.id == id) {
            continue;
        }
        let by_default =
            profile.at("activation/activeByDefault").is_some_and(|e| e.text.trim().eq_ignore_ascii_case("true"));
        profiles.push(MavenProfile { active_by_default: by_default || active.contains(&id), id, ..Default::default() });
    }
    profiles
}

/// Profile IDs listed under `<activeProfiles>` in `settings.xml` (may refer to profiles defined in POMs).
pub fn settings_active_profiles(settings: &Path) -> Vec<String> {
    let Some(root) = xml::read_text(settings).as_deref().and_then(xml::parse) else {
        return Vec::new();
    };
    root.list("activeProfiles", "activeProfile")
        .iter()
        .map(|e| e.text.trim().to_owned())
        .filter(|id| !id.is_empty())
        .collect()
}

/// Whether a file turns on a profile of this `settings.xml`, or it exists and can't be read.
pub(crate) fn settings_check_files(settings: &Path) -> bool {
    settings.exists()
        && xml::read_text(settings).as_deref().and_then(xml::parse).is_none_or(|root| {
            root.list("profiles", "profile").iter().any(|profile| Activation::read(profile).checks_files())
        })
}

/// `<localRepository>` of a settings file, when it names one: the repository a build
/// with `-s <file>` resolves into, which is not necessarily the user's default.
pub fn local_repository_of(settings: &Path) -> Option<PathBuf> {
    let repo = local_repository_text(settings)?;
    let repo = ide_core::maven_config::expand_local_repository(&repo, &dirs::home_dir().unwrap_or_default());
    (!repo.is_empty()).then(|| PathBuf::from(repo))
}

/// The same as it is written, variables included.
pub(crate) fn local_repository_text(settings: &Path) -> Option<String> {
    xml::parse(&xml::read_text(settings)?)?.text_of("localRepository")
}

/// The local repository a Maven run with these options resolves into: `-Dmaven.repo.local=`
/// first, then `<localRepository>` of the `-s` settings, then the user's default.
pub fn local_repository_for(options: &[String]) -> Option<PathBuf> {
    if let Some(repo) = ide_core::maven_config::local_repository_option(options) {
        return Some(PathBuf::from(repo));
    }
    let mut args = options.iter();
    while let Some(arg) = args.next() {
        let path = match arg.as_str() {
            "-s" | "--settings" => args.next().map(String::as_str),
            _ => arg.strip_prefix("-s=").or_else(|| arg.strip_prefix("--settings=")),
        };
        if let Some(path) = path {
            return local_repository_of(Path::new(path)).or_else(default_local_repo);
        }
    }
    default_local_repo()
}

/// A goal of the IDE's own (`help:evaluate`, `dependency:build-classpath`, …) by its plugin's
/// coordinates rather than its prefix: offline, Maven resolves a prefix only from group metadata
/// in the local repository, which a repository filled from a private mirror often lacks even when
/// the plugin itself is there. Uses the newest 3.x version already in `repo` that `maven` (the
/// version of the Maven that runs it, when known) can load, so nothing is downloaded, else a
/// pinned one for that Maven.
pub fn plugin_goal(goal: &str, repo: Option<&Path>, maven: Option<MavenVersion>) -> String {
    let (prefix, goal) = goal.split_once(':').expect("prefix:goal");
    let artifact = match prefix {
        "help" => "maven-help-plugin",
        "dependency" => "maven-dependency-plugin",
        "wrapper" => "maven-wrapper-plugin",
        _ => unreachable!("not a goal of the IDE's own: {prefix}"),
    };
    let version = repo
        .and_then(|repo| newest_local_plugin(repo, artifact, 3, maven))
        .unwrap_or_else(|| pinned_plugin(artifact, maven).to_owned());
    format!("org.apache.maven.plugins:{artifact}:{version}:{goal}")
}

/// The version of the IDE's own plugin `artifact` to download for `maven`: the current one,
/// or the newest that still loads in an older Maven (their `requiredMavenVersion`).
pub(crate) fn pinned_plugin(artifact: &str, maven: Option<MavenVersion>) -> &'static str {
    let at_least = |v: MavenVersion| maven.is_none_or(|m| m >= v);
    match artifact {
        "maven-help-plugin" if at_least((3, 6, 3)) => "3.5.1",
        "maven-help-plugin" if at_least((3, 2, 5)) => "3.3.0",
        "maven-help-plugin" => "3.2.0",
        "maven-dependency-plugin" if at_least((3, 6, 3)) => "3.8.1",
        "maven-dependency-plugin" if at_least((3, 2, 5)) => "3.6.1",
        "maven-dependency-plugin" => "3.1.2",
        "maven-wrapper-plugin" if at_least((3, 6, 3)) => "3.3.4",
        "maven-wrapper-plugin" if at_least((3, 2, 5)) => "3.2.0",
        "maven-wrapper-plugin" => "3.1.1",
        _ => unreachable!("not a plugin of the IDE's own: {artifact}"),
    }
}

/// A Maven version as `(major, minor, patch)`.
pub type MavenVersion = (u64, u64, u64);

fn parse_maven_version(v: &str) -> Option<MavenVersion> {
    let mut parts = v.trim().split(['.', '-']).map(str::parse::<u64>);
    let major = parts.next()?.ok()?;
    let minor = parts.next().and_then(Result::ok).unwrap_or(0);
    let patch = parts.next().and_then(Result::ok).unwrap_or(0);
    Some((major, minor, patch))
}

/// True when `command` launches mvnd (the Maven daemon) rather than plain mvn.
/// Matches the launcher's file name: `mvnd`, `mvnd.cmd`, `mvnd.sh`, `mvnd.exe`, or a `mvnd`
/// wrapper script anywhere on the path. Unknown names count as plain Maven,
/// which is the safe default: plain mvn is serial already, so a missed daemon
/// only loses the `-T1` pin, while flagging mvn as mvnd would crash its
/// multi-threaded builder (issue #9099).
pub fn is_mvnd_command(command: &str) -> bool {
    let name = Path::new(command).file_name().and_then(|n| n.to_str()).unwrap_or(command).to_ascii_lowercase();
    let stem = [".cmd", ".sh", ".exe"].iter().find_map(|ext| name.strip_suffix(ext)).unwrap_or(&name);
    stem == "mvnd" || stem == "mvnd-debug"
}

/// The version of the Maven that `command` starts: a wrapper's `distributionUrl`, else the
/// `maven-core` jar of the installation the launcher belongs to (`<home>/lib`, or
/// `<home>/libexec/lib` for Homebrew's layout). `None` when it can't be told (mvnd, another
/// layout); callers then keep their defaults.
pub fn maven_version(command: &str) -> Option<MavenVersion> {
    let path = Path::new(command);
    let name = path.file_name()?.to_str()?;
    if name.eq_ignore_ascii_case("mvnw") || name.eq_ignore_ascii_case("mvnw.cmd") {
        let props = path.parent()?.join(".mvn").join("wrapper").join("maven-wrapper.properties");
        let text = std::fs::read_to_string(props).ok()?;
        let url = text.lines().find_map(|l| l.trim().strip_prefix("distributionUrl"))?;
        let archive = url.split(['?', '#']).next()?.rsplit('/').next()?;
        let (_, version) = archive.split_once("apache-maven-")?;
        return parse_maven_version(version);
    }
    let launcher = if path.components().count() > 1 {
        path.to_path_buf()
    } else {
        ide_core::process::find_executable(command, &ide_core::tool_path::search_path())?
    };
    let launcher = ide_core::canonicalize(launcher).ok()?;
    let home = launcher.parent()?.parent()?;
    [home.join("lib"), home.join("libexec").join("lib")].iter().find_map(|lib| {
        std::fs::read_dir(lib).ok()?.flatten().find_map(|e| {
            let name = e.file_name().into_string().ok()?;
            parse_maven_version(name.strip_prefix("maven-core-")?.strip_suffix(".jar")?)
        })
    })
}

/// The newest release of `org.apache.maven.plugins:<artifact>` whose jar is in `repo`,
/// from major version `min_major` up, that `maven` can load (when it is known).
pub(crate) fn newest_local_plugin(
    repo: &Path,
    artifact: &str,
    min_major: u64,
    maven: Option<MavenVersion>,
) -> Option<String> {
    let dir = repo.join("org/apache/maven/plugins").join(artifact);
    let parse = |v: &str| v.split('.').map(|n| n.parse::<u64>().ok()).collect::<Option<Vec<u64>>>();
    let mut versions: Vec<(Vec<u64>, String)> = std::fs::read_dir(&dir)
        .ok()?
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter_map(|v| parse(&v).map(|n| (n, v)))
        .filter(|(n, v)| {
            n.first().is_some_and(|&major| major >= min_major)
                && dir.join(v).join(format!("{artifact}-{v}.jar")).is_file()
        })
        .collect();
    versions.sort();
    versions.into_iter().rev().map(|(_, v)| v).find(|v| {
        maven.is_none_or(|maven| {
            required_maven_version(&dir.join(v).join(format!("{artifact}-{v}.jar")), artifact)
                .is_none_or(|need| maven >= need)
        })
    })
}

/// Newer plugins record their Maven prerequisite in the descriptor. Older ones such as
/// maven-help-plugin 3.4.0 only declare it in the POM embedded in the jar.
fn required_maven_version(jar: &Path, artifact: &str) -> Option<MavenVersion> {
    let file = std::fs::File::open(jar).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let mut read_xml = |path: &str| {
        let mut text = String::new();
        archive.by_name(path).ok()?.read_to_string(&mut text).ok()?;
        xml::parse(&text)
    };
    if let Some(version) = read_xml("META-INF/maven/plugin.xml")
        .and_then(|descriptor| descriptor.text_of("requiredMavenVersion"))
        .and_then(|text| parse_maven_version(&text))
    {
        return Some(version);
    }
    let pom = read_xml(&format!("META-INF/maven/org.apache.maven.plugins/{artifact}/pom.xml"))?;
    let required = pom.child("prerequisites")?.text_of("maven")?;
    let properties = read_properties(pom.child("properties")).into_iter().collect();
    parse_maven_version(&interpolate(&required, &properties))
}

impl Resolver {
    fn new(local_repo: Option<PathBuf>, activation: ProfileActivation) -> Self {
        Self {
            local_repo,
            activation,
            configs: HashMap::new(),
            poms: HashMap::new(),
            contexts: HashMap::new(),
            resolved_boms: HashMap::new(),
            maven_parents: HashMap::new(),
            untracked_import: false,
            imported: HashSet::new(),
            own: HashMap::new(),
            importing: Vec::new(),
            parents: HashMap::new(),
            parent_sought: false,
            parent_missing: false,
            incomplete: false,
        }
    }

    /// The `maven.config` file of a Maven run in project folder `dir`, and what it sets.
    fn config(&mut self, dir: &Path) -> (PathBuf, std::rc::Rc<MavenConfig>) {
        self.configs
            .entry(dir.to_path_buf())
            .or_insert_with(|| {
                let file = MavenConfig::file(dir);
                let config = MavenConfig::read(&file);
                (file, std::rc::Rc::new(config))
            })
            .clone()
    }

    /// Which profiles of `pom` are on for the project in `project_dir`, and which of them are
    /// on unless the Maven tool window turns them off.
    fn selection(&mut self, pom: &RawPom, project_dir: &Path, packaging: &str) -> (Vec<bool>, Vec<bool>) {
        let (_, config) = self.config(project_dir);
        let env = Env { activation: &self.activation, config: &config, basedir: project_dir, packaging };
        let conditions = env.conditions(&pom.profiles, &pom.properties, &mut Vec::new());
        (env.select(&pom.profiles, &conditions, None), env.implicit(&pom.profiles, &conditions))
    }

    fn active<'a>(&mut self, pom: &'a RawPom, project_dir: &Path, packaging: &str) -> Vec<&'a RawProfile> {
        let (on, _) = self.selection(pom, project_dir, packaging);
        pom.profiles.iter().zip(on).filter_map(|(p, on)| on.then_some(p)).collect()
    }

    fn pom(&mut self, path: &Path) -> Option<RawPom> {
        self.pom_ref(path).cloned()
    }

    fn pom_ref(&mut self, path: &Path) -> Option<&RawPom> {
        self.poms
            .entry(path.to_path_buf())
            .or_insert_with(|| xml::read_text(path).as_deref().and_then(parse_pom))
            .as_ref()
    }

    fn repo_pom(&self, group: &str, artifact: &str, version: &str) -> Option<PathBuf> {
        self.repo_pom_path(group, artifact, version).filter(|p| p.is_file())
    }

    /// Where the local repository has the POM once it is there.
    fn repo_pom_path(&self, group: &str, artifact: &str, version: &str) -> Option<PathBuf> {
        if version.is_empty() || version.contains("${") {
            return None;
        }
        let mut p = self.local_repo.clone()?;
        p.extend(group.split('.'));
        p.push(artifact);
        p.push(version);
        p.push(format!("{artifact}-{version}.pom"));
        Some(p)
    }

    /// The parent POM file of the POM in `dir`: in the project via `relativePath`
    /// (default `../pom.xml`), else in the local repository, else [`Resolver::local_parent`],
    /// else the one `relativePath` leads to with another version.
    fn parent_path(&mut self, dir: &Path, parent: &ParentRef) -> Option<PathBuf> {
        if let Some(path) = self.maven_parent(dir, parent) {
            return Some(path);
        }
        self.parent_sought = true;
        if let Some(path) = self.repo_pom(&parent.group_id, &parent.artifact_id, &parent.version) {
            return Some(path);
        }
        self.parent_missing = true;
        if let Some(path) = self.local_parent(dir, parent) {
            return Some(path);
        }
        let mut other = pom_path(dir, parent.relative_path.as_deref().unwrap_or("../pom.xml"));
        if other.is_dir() {
            other.push("pom.xml");
        }
        (parent.relative_path.as_deref() != Some("") && self.pom_ref(&other).is_some_and(|p| p.is(parent, false)))
            .then_some(other)
    }

    /// The open POM with exactly the coordinates of a parent that `relativePath` doesn't lead to.
    fn local_parent(&self, dir: &Path, parent: &ParentRef) -> Option<PathBuf> {
        // Like Maven, a POM of the repository takes its parent from there too.
        if self.local_repo.as_ref().is_some_and(|repo| dir.starts_with(repo)) {
            return None;
        }
        self.parents.get(&parent.coordinates()).cloned().flatten()
    }

    /// The open POMs that Maven can take as a parent, by coordinates: the only linked project with
    /// them, else a POM above the opened folder.
    fn open_parents(
        &mut self,
        root: &Path,
        model: &MavenModel,
        settings: &ide_core::settings::MavenSettings,
    ) -> HashMap<String, Option<PathBuf>> {
        let unlinked = UnlinkedProjects::from_model(model, settings);
        // Two copies: nothing says which one is meant, and Maven takes one POM per coordinates.
        let mut found: HashMap<String, Option<PathBuf>> = HashMap::new();
        for p in model.projects.iter().filter(|p| p.packaging == "pom" && !unlinked.contains(&p.pom)) {
            let path = root.join(&p.pom);
            if let Some(coordinates) = self.pom_ref(&path).and_then(RawPom::parent_coordinates) {
                found.entry(coordinates).and_modify(|other| *other = None).or_insert(Some(path));
            }
        }
        let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        for dir in canonical_root.ancestors().skip(1) {
            let path = dir.join("pom.xml");
            let Some(pom) = self.pom_ref(&path) else { continue };
            if let Some(coordinates) = pom.parent_coordinates()
                && !unlinked.contains(&project_rel(&canonical_root, &path))
            {
                found.entry(coordinates).or_insert(Some(path));
            }
        }
        found
    }

    /// Takes the parents above `pom` that neither its project nor the local repository has from the
    /// `others` open, also in place of a POM above the project that one of them hides.
    fn add_other_parents(&mut self, root: &Path, pom: &Path, others: &OpenParents) {
        let mut path = pom.to_path_buf();
        let mut seen = HashSet::new();
        loop {
            path = self.maven_parents(&path).pop().unwrap_or(path);
            if !seen.insert(path.clone()) {
                return;
            }
            let Some(parent) = self.pom_ref(&path).and_then(|p| p.parent.clone()) else { return };
            if self.repo_pom(&parent.group_id, &parent.artifact_id, &parent.version).is_some() {
                return;
            }
            let coordinates = parent.coordinates();
            if let Some(Some(above)) = self.parents.get(&coordinates)
                && others.hides(root, above)
            {
                self.parents.remove(&coordinates);
            }
            // A property can have another value in the other project.
            if !coordinates.contains("${") && !self.parents.contains_key(&coordinates) {
                let found = others.find(root, &coordinates);
                self.parents.insert(coordinates, found);
            }
            let Some(next) = self.local_parent(path.parent().unwrap_or(Path::new("")), &parent) else { return };
            path = crate::gradle::normalize(&next);
        }
    }

    /// The parents above `pom` from the first one that only [`Resolver::local_parent`] finds, and all
    /// POMs up to them.
    fn local_parents(&mut self, pom: &Path) -> (Vec<(String, PathBuf)>, Vec<PathBuf>) {
        let (mut found, mut chain) = (Vec::new(), Vec::new());
        let mut path = pom.to_path_buf();
        loop {
            for next in self.maven_parents(&path) {
                if next == pom || chain.contains(&next) {
                    return (found, chain);
                }
                // Maven 4 looks for the parents of such a parent in the repositories only.
                if !found.is_empty() {
                    let sought = self.pom_ref(&path).and_then(|p| p.parent.as_ref()).map(ParentRef::coordinates);
                    let own = self.pom_ref(&next).and_then(RawPom::parent_coordinates);
                    found.extend(own.filter(|own| sought.as_ref() == Some(own)).map(|own| (own, next.clone())));
                }
                chain.push(next.clone());
                path = next;
            }
            let Some(parent) = self.pom_ref(&path).and_then(|p| p.parent.clone()) else { break };
            let Some(next) = self.local_parent(path.parent().unwrap_or(Path::new("")), &parent) else { break };
            path = crate::gradle::normalize(&next);
            if path == pom || chain.contains(&path) {
                break;
            }
            found.push((parent.coordinates(), path.clone()));
            chain.push(path.clone());
        }
        (found, chain)
    }

    /// The parent POM Maven itself reads through `relativePath`: the file must exist as the
    /// OS resolves the path and is then read with `..` resolved lexically (a module reached
    /// through a symlink takes the parent next to the link), and it must be the declared
    /// version. Otherwise Maven takes the parent from the local repository.
    fn maven_parent(&mut self, dir: &Path, parent: &ParentRef) -> Option<PathBuf> {
        let rel = parent.relative_path.clone().unwrap_or_else(|| "../pom.xml".into());
        if rel.is_empty() {
            return None;
        }
        let mut raw = pom_path(dir, &rel);
        // A POM the model already read at this path is a file there.
        if !matches!(self.poms.get(&raw), Some(Some(_))) {
            let meta = std::fs::metadata(&raw).ok()?;
            if meta.is_dir() {
                raw.push("pom.xml");
                if !raw.is_file() {
                    return None;
                }
            } else if !meta.is_file() {
                return None;
            }
        }
        let lexical = crate::gradle::normalize(&raw);
        // Maven reads the lexical path, which need not be the file checked above.
        if !self.poms.contains_key(&lexical) && !lexical.is_file() {
            return None;
        }
        self.pom_ref(&lexical).is_some_and(|p| p.is(parent, true)).then_some(lexical)
    }

    /// The parent POMs Maven reads through `relativePath` above `pom`, up to the first one
    /// it takes from the local repository. Unlike the model, this is not cut at
    /// `MAX_PARENT_DEPTH`: the cached Maven output it guards reads the whole chain.
    fn maven_parents(&mut self, pom: &Path) -> Vec<PathBuf> {
        // Only guards against a directory symlink that keeps lengthening a cyclic path.
        const MAX_CHAIN: usize = 64;
        let mut chain = Vec::new();
        let mut path = pom.to_path_buf();
        while chain.len() < MAX_CHAIN {
            let next = match self.maven_parents.get(&path) {
                Some(next) => next.clone(),
                None => {
                    let parent = self.pom_ref(&path).and_then(|p| p.parent.clone());
                    let dir = path.parent().unwrap_or(Path::new(""));
                    let next = parent.and_then(|parent| self.maven_parent(dir, &parent));
                    self.maven_parents.insert(path.clone(), next.clone());
                    next
                }
            };
            let Some(next) = next else { break };
            // Chains are short, so a scan is cheaper than a set per project.
            if next == pom || chain.contains(&next) {
                break;
            }
            chain.push(next.clone());
            path = next;
        }
        chain
    }

    /// What the POM at `path` hands down to its children (its parents' plus its own) when the
    /// project in `project_dir` is built.
    fn context(&mut self, path: &Path, project_dir: &Path, packaging: &str, depth: usize) -> Inherited {
        let (config, options) = self.config(project_dir);
        // Modules with no `-P`/`-D` options in `.mvn/maven.config` (including reactors without a
        // `.mvn` directory) share one scope instead of keying on each module's own nonexistent path.
        let shared = if options.profiles.is_empty() && options.properties.is_empty() {
            ContextScope::Default
        } else {
            ContextScope::Config(config)
        };
        let per_project = ContextScope::Project(project_dir.to_path_buf());
        for scope in [&shared, &per_project] {
            if let Some(c) = self.contexts.get(&(path.to_path_buf(), scope.clone(), packaging.to_owned())) {
                return c.clone();
            }
        }
        let Some(pom) = self.pom(path) else { return Inherited::default() };
        let dir = path.parent().unwrap_or(Path::new("")).to_path_buf();
        let mut ctx = match &pom.parent {
            Some(parent) if depth < MAX_PARENT_DEPTH => match self.parent_path(&dir, parent) {
                Some(pp) => self.context(&pp, project_dir, packaging, depth + 1),
                None => Inherited { parent_missing: true, ..Inherited::default() },
            },
            _ => {
                let parent_missing = pom.parent.is_some();
                self.incomplete |= parent_missing;
                Inherited { parent_missing, ..Inherited::default() }
            }
        };
        let parent_ref = pom.parent.clone().unwrap_or_default();
        ctx.group_id = pom.group_id.clone().or(ctx.group_id).or(Some(parent_ref.group_id.clone()));
        ctx.version = pom.version.clone().or(ctx.version).or(Some(parent_ref.version.clone()));
        ctx.properties.extend(pom.properties.iter().cloned());
        merge_by(&mut ctx.deps, &pom.deps, RawDep::key);
        merge_plugins(&mut ctx.plugins, &pom.plugins);
        merge_plugins(&mut ctx.managed_plugins, &pom.managed_plugins);
        ctx.compiler.merge(&pom.compiler);
        ctx.managed_compiler.merge(&pom.managed_compiler);
        ctx.has_extensions |= pom.has_extensions;
        let (on, implicit) = self.selection(&pom, project_dir, packaging);
        let active: Vec<&RawProfile> = pom.profiles.iter().zip(on).filter_map(|(p, on)| on.then_some(p)).collect();
        for p in &active {
            ctx.properties.extend(p.properties.iter().cloned());
            merge_by(&mut ctx.deps, &p.deps, RawDep::key);
            merge_plugins(&mut ctx.plugins, &p.plugins);
            merge_plugins(&mut ctx.managed_plugins, &p.managed_plugins);
            ctx.compiler.merge(&p.compiler);
            ctx.managed_compiler.merge(&p.managed_compiler);
            ctx.has_extensions |= p.has_extensions;
        }
        // User properties take precedence over the POM and its active profiles during interpolation.
        options.apply_properties(&mut ctx.properties);
        // A parent and a child declaring the same id are two profiles; `-Pid` turns on both.
        for (p, on) in pom.profiles.iter().zip(implicit) {
            match ctx.profiles.iter_mut().find(|(id, _)| *id == p.id) {
                Some((_, known)) => *known |= on,
                None => ctx.profiles.push((p.id.clone(), on)),
            }
        }
        ctx.per_project |= pom.profiles.iter().any(|p| p.activation.checks_files());
        ctx.inactive_system_deps |= pom
            .profiles
            .iter()
            .filter(|p| !active.iter().any(|on| std::ptr::eq(*on, *p)))
            .any(|p| p.deps.iter().any(|d| d.scope.as_deref() == Some("system")));
        // Managed dependencies: own entries win; imported BOMs fill the gaps.
        let props = self.properties_for(&pom, &ctx, &dir);
        let mut local_managed = pom.managed.clone();
        for p in &active {
            merge_by(&mut local_managed, &p.managed, RawDep::key);
        }
        let mut imported: Vec<RawDep> = Vec::new();
        for m in &local_managed {
            if m.scope.as_deref() == Some("import") && depth < MAX_PARENT_DEPTH {
                let (g, a) = (interpolate(&m.group_id, &props), interpolate(&m.artifact_id, &props));
                let v = interpolate(m.version.as_deref().unwrap_or_default(), &props);
                let id = (g, a, v);
                if let Some(bom) = self.own.get(&id).cloned().or_else(|| self.repo_pom(&id.0, &id.1, &id.2)) {
                    if self.importing.contains(&bom) {
                        // Maven rejects a BOM that imports itself.
                        self.incomplete = true;
                    } else {
                        self.importing.push(bom.clone());
                        imported.extend(self.resolved_managed(&bom, depth + 1).iter().cloned());
                        self.importing.pop();
                    }
                } else {
                    self.untracked_import = true;
                }
                self.imported.insert(id);
            } else if m.scope.as_deref().is_some_and(|scope| scope.contains("${")) {
                // Maven can interpolate this to "import" using properties outside the hashed POMs.
                self.untracked_import = true;
            } else {
                self.incomplete |= m.scope.as_deref() == Some("import");
            }
        }
        let own: Vec<RawDep> = local_managed.iter().filter(|m| m.scope.as_deref() != Some("import")).cloned().collect();
        if !own.is_empty() {
            merge_by(std::rc::Rc::make_mut(&mut ctx.managed), &own, RawDep::key);
        }
        if !imported.is_empty() {
            let managed = std::rc::Rc::make_mut(&mut ctx.managed);
            let mut known: HashSet<String> = managed.iter().map(|d| d.resolved_key(&props)).collect();
            for d in imported {
                if known.insert(d.key()) {
                    managed.push(d);
                }
            }
        }
        // Only parent or `pom`-packaging contexts can be inherited; skip caching leaf modules so
        // large reactors do not retain a full managed-dependency table per module.
        if depth > 0 || pom.packaging() == "pom" {
            let scope = if ctx.per_project { per_project } else { shared };
            self.contexts.insert((path.to_path_buf(), scope, packaging.to_owned()), ctx.clone());
        }
        ctx
    }

    /// Managed dependencies of a BOM, interpolated with the BOM's own properties.
    fn resolved_managed(&mut self, bom: &Path, depth: usize) -> std::rc::Rc<Vec<RawDep>> {
        if let Some(cached) = self.resolved_boms.get(bom) {
            return cached.clone();
        }
        let dir = bom.parent().unwrap_or(Path::new("")).to_path_buf();
        let Some(pom) = self.pom(bom) else { return std::rc::Rc::new(Vec::new()) };
        let prev_incomplete = std::mem::replace(&mut self.incomplete, false);
        let ctx = self.context(bom, &dir, pom.packaging(), depth);
        let bom_incomplete = self.incomplete;
        self.incomplete |= prev_incomplete;
        let props = self.properties_for(&pom, &ctx, &dir);
        let managed: Vec<RawDep> = ctx
            .managed
            .iter()
            .map(|d| RawDep {
                group_id: interpolate(&d.group_id, &props),
                artifact_id: interpolate(&d.artifact_id, &props),
                kind: d.kind.as_deref().map(|v| interpolate(v, &props)),
                classifier: d.classifier.as_deref().map(|v| interpolate(v, &props)),
                version: d.version.as_deref().map(|v| interpolate(v, &props)),
                scope: d.scope.as_deref().map(|v| interpolate(v, &props)),
                exclusions: d.resolved_exclusions(&props),
                ..d.clone()
            })
            .collect();
        let managed = std::rc::Rc::new(managed);
        if !bom_incomplete {
            self.resolved_boms.insert(bom.to_path_buf(), managed.clone());
        }
        managed
    }

    /// Inherited groupId, version and `<properties>` (including active profiles and
    /// `.mvn/maven.config`), without resolving imported BOMs (BOM imports never contribute
    /// `<properties>` in Maven).
    fn inherited_properties(
        &mut self,
        path: &Path,
        project_dir: &Path,
        packaging: &str,
        depth: usize,
    ) -> (Option<String>, Option<String>, HashMap<String, String>) {
        let Some(pom) = self.pom(path) else {
            return (None, None, HashMap::new());
        };
        let dir = path.parent().unwrap_or(Path::new("")).to_path_buf();
        let (mut group_id, mut version, mut props) = match &pom.parent {
            Some(parent) if depth < MAX_PARENT_DEPTH => match self.parent_path(&dir, parent) {
                Some(pp) => self.inherited_properties(&pp, project_dir, packaging, depth + 1),
                None => (None, None, HashMap::new()),
            },
            _ => (None, None, HashMap::new()),
        };
        group_id = pom.group_id.clone().or(group_id).or_else(|| pom.parent.as_ref().map(|p| p.group_id.clone()));
        version = pom.version.clone().or(version).or_else(|| pom.parent.as_ref().map(|p| p.version.clone()));
        props.extend(pom.properties.iter().cloned());
        let (on, _) = self.selection(&pom, project_dir, packaging);
        for (profile, active) in pom.profiles.iter().zip(on) {
            if active {
                props.extend(profile.properties.iter().cloned());
            }
        }
        let (_, options) = self.config(project_dir);
        options.apply_properties(&mut props);
        (group_id, version, props)
    }

    /// Properties visible in `pom`: inherited and own `<properties>` plus `project.*` built-ins.
    fn properties_for(&self, pom: &RawPom, ctx: &Inherited, dir: &Path) -> HashMap<String, String> {
        let mut props = ctx.properties.clone();
        let group = pom.group_id.clone().or(ctx.group_id.clone()).unwrap_or_default();
        let version = pom.version.clone().or(ctx.version.clone()).unwrap_or_default();
        let basedir = dir.to_string_lossy().into_owned();
        let mut set = |k: &str, v: &str| {
            props.insert(k.to_owned(), v.to_owned());
        };
        set("project.groupId", &group);
        set("project.artifactId", &pom.artifact_id);
        set("project.version", &version);
        set("project.packaging", pom.packaging());
        set("project.basedir", &basedir);
        set("basedir", &basedir);
        set("project.build.directory", &format!("{basedir}/target"));
        if let Some(name) = &pom.name {
            set("project.name", name);
        }
        if let Some(p) = &pom.parent {
            set("project.parent.groupId", &p.group_id);
            set("project.parent.artifactId", &p.artifact_id);
            set("project.parent.version", &p.version);
            // Maven falls back to the legacy parent.* aliases after explicit properties.
            props.entry("parent.groupId".into()).or_insert_with(|| p.group_id.clone());
            props.entry("parent.artifactId".into()).or_insert_with(|| p.artifact_id.clone());
            props.entry("parent.version".into()).or_insert_with(|| p.version.clone());
        }
        props
    }
}

/// Files and source/resource trees consumed by a launch build. Unresolved custom
/// roots disable reuse rather than silently omitting an input.
pub(crate) fn launch_inputs(
    root: &Path,
    projects: &[&MavenProject],
    local_repo: Option<PathBuf>,
) -> Option<Vec<PathBuf>> {
    project_inputs(root, projects, local_repo, true)
}

/// The POM chains (with imported BOMs) of `projects` and the files their profiles activate
/// on: what Maven's model of them is built from, without their sources.
pub(crate) fn model_inputs(
    root: &Path,
    projects: &[&MavenProject],
    local_repo: Option<PathBuf>,
) -> Option<Vec<PathBuf>> {
    project_inputs(root, projects, local_repo, false)
}

fn project_inputs(
    root: &Path,
    projects: &[&MavenProject],
    local_repo: Option<PathBuf>,
    sources: bool,
) -> Option<Vec<PathBuf>> {
    fn roots(el: &Element, parent: &str, dir: &Path, sources: bool, out: &mut Vec<PathBuf>) -> Option<()> {
        let input =
            matches!(el.name.as_str(), "sourceDirectory" | "testSourceDirectory" | "sourceDir" | "testSourceDir")
                || (matches!(parent, "sources" | "sourceDirs" | "testSources" | "testSourceDirs")
                    && matches!(el.name.as_str(), "source" | "sourceDir" | "testSourceDir"))
                || (matches!(parent, "resource" | "testResource" | "source" | "testSource") && el.name == "directory")
                || (parent == "filters" && el.name == "filter");
        // Profile activation may depend on the presence of an otherwise unrelated file.
        let activation = parent == "file" && matches!(el.name.as_str(), "exists" | "missing");
        let input = input && sources;
        if input || activation {
            // A source root under Maven's build directory is generated by the build itself.
            // Skip it without resolving the property: `<build><directory>` may be custom, and
            // hashing its rewritten files would make every launch look changed.
            if !(input && el.text.contains("${project.build.directory}")) {
                // `user.home` is machine-level, not overridable by project settings, and
                // profile activation resolves it the same way, so expand it like `${basedir}`.
                // Other properties can be overridden by -D, profiles or settings. Without
                // Maven's effective model, leave them unresolved to conservatively disable reuse.
                let mut value = el
                    .text
                    .trim()
                    .replace("${project.basedir}", &dir.to_string_lossy())
                    .replace("${basedir}", &dir.to_string_lossy());
                if value.contains("${user.home}") {
                    let home = dirs::home_dir()?;
                    value = value.replace("${user.home}", &home.to_string_lossy());
                }
                if value.contains("${") {
                    return None;
                }
                if !value.is_empty() {
                    let path = dir.join(value);
                    // Conventional generated sources under target are also build outputs.
                    if !(input && path.starts_with(dir.join("target"))) {
                        out.push(path);
                    }
                }
            }
        }
        for child in &el.children {
            roots(child, &el.name, dir, sources, out)?;
        }
        Some(())
    }
    let mut resolver = Resolver::new(local_repo.or_else(default_local_repo), ProfileActivation::default());
    let mut out = Vec::new();
    for project in projects {
        let dir = root.join(&project.dir);
        // Include all conventional language/resource roots, including nonstandard files under src.
        if sources {
            out.push(dir.join("src"));
        }
        let pom = root.join(&project.pom);
        resolver.context(&pom, &dir, &project.packaging, 0);
        let mut path = pom;
        let mut seen = HashSet::new();
        loop {
            let canonical = ide_core::canonicalize(&path).ok()?;
            if !seen.insert(canonical) || seen.len() > MAX_PARENT_DEPTH {
                return None;
            }
            out.push(path.clone());
            let text = xml::read_text(&path)?;
            roots(&xml::parse(&text)?, "", &dir, sources, &mut out)?;
            let raw = resolver.pom(&path)?;
            let Some(parent) = raw.parent else { break };
            path = resolver.parent_path(path.parent()?, &parent)?;
        }
    }
    // Also track imported BOMs read while resolving inheritance.
    out.extend(resolver.poms.into_keys());
    out.sort();
    out.dedup();
    Some(out)
}

// ---------------------------------------------------------------- plugins

/// `maven-clean-plugin` → `clean`, `spring-boot-maven-plugin` → `spring-boot`.
pub fn goal_prefix(artifact_id: &str) -> String {
    if let Some(p) = artifact_id.strip_prefix("maven-").and_then(|r| r.strip_suffix("-plugin")) {
        return p.to_owned();
    }
    if let Some(p) = artifact_id.strip_suffix("-maven-plugin") {
        return p.to_owned();
    }
    artifact_id.strip_suffix("-plugin").unwrap_or(artifact_id).to_owned()
}

#[derive(Clone)]
struct PluginDescriptor {
    prefix: Option<String>,
    goals: Vec<String>,
}

/// Maven can reinstall a SNAPSHOT at the same path during an IDE session.
type DescriptorCache = HashMap<PathBuf, (FileStamp, PluginDescriptor)>;
static DESCRIPTOR: OnceLock<Mutex<DescriptorCache>> = OnceLock::new();

/// The prefix and goals Maven reads from `META-INF/maven/plugin.xml` in the plugin jar.
fn plugin_descriptor(repo: &Path, group_id: &str, artifact_id: &str, version: &str) -> Option<PluginDescriptor> {
    // Keyed by the jar itself, not by its coordinates: a repository can be replaced
    // between runs, and a test's empty repository must not answer for another's.
    // One `push` per group segment: the layout is `<repo>/<group as directories>/…` on
    // every platform, Windows' separator included.
    let mut dir = repo.to_path_buf();
    dir.extend(group_id.split('.'));
    dir.push(artifact_id);
    dir.push(version);
    let jar = plugin_jar(&dir, artifact_id, version)?;
    let stamp = file_stamp(&jar);
    if stamp.is_none() {
        return read_descriptor(&jar);
    }
    let cache = DESCRIPTOR.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((saved, cached)) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&jar)
        && *saved == stamp
    {
        return Some(cached.clone());
    }
    // A failed read is not remembered: the jar may be half written by Maven right now.
    let descriptor = read_descriptor(&jar)?;
    cache.lock().unwrap_or_else(|e| e.into_inner()).insert(jar, (stamp, descriptor.clone()));
    Some(descriptor)
}

/// The plugin's jar in its version directory: `<artifactId>-<version>.jar`, or — for a
/// SNAPSHOT installed from a repository, whose file name carries a timestamp — the newest
/// `<artifactId>-*.jar` that is neither sources nor javadoc.
fn plugin_jar(dir: &Path, artifact_id: &str, version: &str) -> Option<PathBuf> {
    let exact = dir.join(format!("{artifact_id}-{version}.jar"));
    if exact.is_file() {
        return Some(exact);
    }
    let prefix = format!("{artifact_id}-");
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if !name.starts_with(&prefix) || !name.ends_with(".jar") || name.ends_with("-sources.jar") {
            continue;
        }
        if name.ends_with("-javadoc.jar") {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|m| m.modified()) else { continue };
        if best.as_ref().is_none_or(|(at, _)| modified > *at) {
            best = Some((modified, path));
        }
    }
    best.map(|(_, p)| p)
}

fn read_descriptor(jar: &Path) -> Option<PluginDescriptor> {
    let file = std::fs::File::open(jar).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let mut entry = archive.by_name("META-INF/maven/plugin.xml").ok()?;
    let mut text = String::new();
    entry.read_to_string(&mut text).ok()?;
    let root = xml::parse(&text)?;
    let mut goals: Vec<String> =
        root.list("mojos", "mojo").iter().filter_map(|m| m.text_of("goal")).map(|g| g.trim().to_owned()).collect();
    goals.retain(|g| !g.is_empty());
    goals.sort();
    goals.dedup();
    Some(PluginDescriptor { prefix: root.text_of("goalPrefix"), goals })
}

/// Goals of well-known plugins, for a jar that is not in the local repository yet.
fn known_goals(artifact_id: &str) -> &'static [&'static str] {
    match artifact_id {
        "maven-clean-plugin" => &["clean", "help"],
        "maven-resources-plugin" => &["copy-resources", "help", "resources", "testResources"],
        "maven-compiler-plugin" => &["compile", "help", "testCompile"],
        "maven-surefire-plugin" => &["help", "test"],
        "maven-failsafe-plugin" => &["help", "integration-test", "verify"],
        "maven-jar-plugin" => &["help", "jar", "test-jar"],
        "maven-war-plugin" => &["exploded", "help", "inplace", "war"],
        "maven-ear-plugin" => &["ear", "generate-application-xml", "help"],
        "maven-install-plugin" => &["help", "install", "install-file"],
        "maven-deploy-plugin" => &["deploy", "deploy-file", "help"],
        "maven-site-plugin" => {
            &["attach-descriptor", "deploy", "effective-site", "help", "jar", "run", "site", "stage", "stage-deploy"]
        }
        "maven-source-plugin" => &["aggregate", "help", "jar", "jar-no-fork", "test-jar", "test-jar-no-fork"],
        "maven-javadoc-plugin" => {
            &["aggregate", "aggregate-jar", "fix", "help", "jar", "javadoc", "test-jar", "test-javadoc"]
        }
        "maven-dependency-plugin" => &[
            "analyze",
            "analyze-dep-mgt",
            "build-classpath",
            "copy",
            "copy-dependencies",
            "get",
            "go-offline",
            "help",
            "list",
            "properties",
            "purge-local-repository",
            "resolve",
            "resolve-plugins",
            "sources",
            "tree",
            "unpack",
            "unpack-dependencies",
        ],
        "maven-help-plugin" => &[
            "active-profiles",
            "all-profiles",
            "describe",
            "effective-pom",
            "effective-settings",
            "evaluate",
            "help",
            "system",
        ],
        "maven-enforcer-plugin" => &["display-info", "enforce", "help"],
        "maven-shade-plugin" => &["help", "shade"],
        "maven-assembly-plugin" => &["help", "single"],
        "maven-antrun-plugin" => &["help", "run"],
        "maven-release-plugin" => {
            &["branch", "clean", "help", "perform", "prepare", "rollback", "stage", "update-versions"]
        }
        "maven-plugin-plugin" => &["addPluginArtifactMetadata", "descriptor", "help", "helpmojo", "report"],
        "maven-gpg-plugin" => &["help", "sign", "sign-and-deploy-file"],
        "spring-boot-maven-plugin" => &[
            "build-image",
            "build-image-no-fork",
            "build-info",
            "help",
            "process-aot",
            "process-test-aot",
            "repackage",
            "run",
            "start",
            "stop",
            "test-run",
        ],
        "exec-maven-plugin" => &["exec", "help", "java"],
        "jacoco-maven-plugin" => &[
            "check",
            "dump",
            "help",
            "instrument",
            "merge",
            "prepare-agent",
            "prepare-agent-integration",
            "report",
            "restore-instrumented-classes",
        ],
        "build-helper-maven-plugin" => &[
            "add-resource",
            "add-source",
            "add-test-resource",
            "add-test-source",
            "attach-artifact",
            "help",
            "parse-version",
            "regex-property",
            "reserve-network-port",
            "timestamp-property",
        ],
        "versions-maven-plugin" => &[
            "display-dependency-updates",
            "display-plugin-updates",
            "display-property-updates",
            "help",
            "set",
            "update-parent",
            "update-properties",
            "use-latest-releases",
        ],
        "kotlin-maven-plugin" => &["compile", "help", "kapt", "test-compile", "test-kapt"],
        "flatten-maven-plugin" => &["clean", "flatten", "help"],
        "native-maven-plugin" => {
            &["add-reachability-metadata", "compile", "compile-no-fork", "generate-metadata", "help", "test"]
        }
        _ => &[],
    }
}

/// Plugins Maven binds to the default lifecycle of `packaging` (plus clean and site).
fn lifecycle_plugins(packaging: &str) -> &'static [&'static str] {
    match packaging {
        "pom" => &["maven-clean-plugin", "maven-install-plugin", "maven-deploy-plugin", "maven-site-plugin"],
        "war" => &[
            "maven-clean-plugin",
            "maven-resources-plugin",
            "maven-compiler-plugin",
            "maven-surefire-plugin",
            "maven-war-plugin",
            "maven-install-plugin",
            "maven-deploy-plugin",
            "maven-site-plugin",
        ],
        "maven-plugin" => &[
            "maven-clean-plugin",
            "maven-resources-plugin",
            "maven-compiler-plugin",
            "maven-plugin-plugin",
            "maven-surefire-plugin",
            "maven-jar-plugin",
            "maven-install-plugin",
            "maven-deploy-plugin",
            "maven-site-plugin",
        ],
        _ => &[
            "maven-clean-plugin",
            "maven-resources-plugin",
            "maven-compiler-plugin",
            "maven-surefire-plugin",
            "maven-jar-plugin",
            "maven-install-plugin",
            "maven-deploy-plugin",
            "maven-site-plugin",
        ],
    }
}

/// A plugin as shown in the tree: the goals its jar declares, the ones known by name for
/// the common plugins, and the ones the project binds in `<executions>`, sorted. IDEA lists
/// a plugin's goals the same way, which is why a plugin outside the table (checkstyle, say)
/// still shows every goal it offers instead of only the bound one.
pub(crate) fn plugin(
    group_id: &str,
    artifact_id: &str,
    version: Option<String>,
    goals: &[String],
    local_repo: Option<&Path>,
) -> MavenPlugin {
    let mut all: Vec<String> = known_goals(artifact_id).iter().map(|g| (*g).to_owned()).collect();
    let mut prefix = None;
    let repo = local_repo.map(Path::to_path_buf).or_else(default_local_repo);
    // An unresolved `${…}` version names no jar: the table and the bound goals stand in.
    if let (Some(repo), Some(version)) = (repo.as_deref(), version.as_deref().filter(|v| !v.contains("${")))
        && let Some(descriptor) = plugin_descriptor(repo, group_id, artifact_id, version)
    {
        prefix = descriptor.prefix;
        for g in descriptor.goals {
            if !all.contains(&g) {
                all.push(g);
            }
        }
    }
    for g in goals {
        if !all.contains(g) {
            all.push(g.clone());
        }
    }
    all.sort();
    MavenPlugin {
        group_id: group_id.to_owned(),
        artifact_id: artifact_id.to_owned(),
        version,
        prefix: prefix.unwrap_or_else(|| goal_prefix(artifact_id)),
        goals: all,
    }
}

// ---------------------------------------------------------------- loading

const MAX_PROJECTS: usize = 1000;

/// The POMs that are not modules of another one: the root `pom.xml`, else the
/// shallowest `pom.xml` of each branch (a folder holding several builds). An
/// aggregate POM directly inside `src/` counts too (issue #1001: `src/pom.xml`
/// with its modules beside it, `src/app/pom.xml` and so on).
fn top_level_poms(root: &Path, skip_dir: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
    ide_core::project_roots::discover_jvm(root, &["pom.xml"], skip_dir)
        .into_iter()
        .map(|dir| dir.join("pom.xml"))
        .collect()
}

/// Whether `root` holds a Maven build (cheap: the same search as [`load`] without parsing).
pub fn is_maven_project(root: &Path) -> bool {
    !top_level_poms(root, |_| false).is_empty()
}

/// The `mvnw` nearest to `dir`. Inside `root` the walk stops at `root`. Outside it,
/// the walk stops before entering `root` or any ancestor of `root`: a sibling project
/// keeps its own wrapper, and the search does not continue to the filesystem root.
fn wrapper(root: &Path, dir: &Path) -> String {
    let name = if cfg!(windows) { "mvnw.cmd" } else { "mvnw" };
    let root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let dir = ide_core::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let external = !dir.starts_with(&root);
    let mut cur = Some(dir.as_path());
    while let Some(d) = cur {
        if d.join(name).is_file() {
            return d.join(name).to_string_lossy().into_owned();
        }
        if !external && d == root {
            break;
        }
        let Some(parent) = d.parent() else { break };
        // `parent` inside the opened project, or an ancestor of it (the common parent,
        // then the filesystem root). Stop before inspecting those.
        if external && (parent.starts_with(&root) || root.starts_with(parent)) {
            break;
        }
        cur = Some(parent);
    }
    if cfg!(windows) { "mvn.cmd".into() } else { "mvn".into() }
}

fn java_version(v: &str) -> Option<u32> {
    let v = v.trim();
    let mut parts = v.split('.');
    let first: u32 = parts.next()?.trim().parse().ok()?;
    if first == 1 { parts.next()?.trim().parse().ok() } else { Some(first) }
}

/// Reads every Maven project under `root` from its POMs (no Maven run).
pub fn load(root: &Path) -> MavenModel {
    load_with_repo(root, default_local_repo())
}

/// [`load`] with the POMs `settings` link (Add Maven Projects).
pub fn load_linked(root: &Path, settings: &ide_core::settings::MavenSettings) -> MavenModel {
    load_linked_skipping(root, settings, |_| false)
}

/// As in the tool window, exclusions apply only to automatic discovery.
pub fn load_linked_skipping(
    root: &Path,
    settings: &ide_core::settings::MavenSettings,
    skip_dir: impl Fn(&Path) -> bool,
) -> MavenModel {
    let activation = ProfileActivation::new(root, settings, &[], None);
    let poms = project_poms(root, &settings.linked_projects, settings.auto_discover, skip_dir);
    load_from_poms(root, default_local_repo(), &activation, settings, poms, &OpenParents::default())
}

pub(crate) fn load_with_repo(root: &Path, local_repo: Option<PathBuf>) -> MavenModel {
    load_with(root, local_repo, &[])
}

/// Maven matches prefixes against the full JDK version and compares the first three numeric components for ranges.
fn jdk_matches(spec: &str, jdk_version: Option<&str>) -> bool {
    let Some(jdk) = jdk_version else { return false };
    let spec = spec.trim();
    // After `!`, Maven treats even a range expression as a literal prefix.
    if let Some(prefix) = spec.strip_prefix('!') {
        return !jdk.starts_with(prefix);
    }

    let Some(range) = spec.strip_prefix(['[', '(']).and_then(|s| s.strip_suffix([']', ')'])) else {
        return jdk.starts_with(spec);
    };
    let Some((lower, upper)) = range.split_once(',') else { return false };
    let Some(version) = jdk_range_version(jdk) else { return false };
    let (lower, upper) = (lower.trim(), upper.trim());
    let lower_ok = lower.is_empty()
        || jdk_range_version(lower).is_some_and(|v| if spec.starts_with('[') { version >= v } else { version > v });
    let upper_ok = upper.is_empty()
        || jdk_range_version(upper).is_some_and(|v| if spec.ends_with(']') { version <= v } else { version < v });
    lower_ok && upper_ok
}

fn jdk_range_version(value: &str) -> Option<[u32; 3]> {
    let mut version = [0; 3];
    for (slot, part) in version.iter_mut().zip(value.split(['-', '+']).next()?.split(['.', '_'])) {
        *slot = part.parse().ok()?;
    }
    Some(version)
}

pub(crate) fn load_with(root: &Path, local_repo: Option<PathBuf>, profiles: &[String]) -> MavenModel {
    load_with_linked(root, local_repo, profiles, &[])
}

/// The Maven POMs explicitly named in `linked`, including alternate `pom-*.xml` files.
/// Each path is canonicalized. Missing files are skipped without scanning directories.
fn linked_poms(root: &Path, linked: &[String]) -> Vec<PathBuf> {
    let base = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut out: Vec<PathBuf> = Vec::new();
    for pom in linked {
        let Some(path) = ide_core::canonicalize(base.join(pom.trim())).ok() else { continue };
        if is_linked_pom_file(&path) && !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

fn is_pom_file(path: &Path) -> bool {
    path.is_file()
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| if cfg!(windows) { name.eq_ignore_ascii_case("pom.xml") } else { name == "pom.xml" })
}

fn is_linked_pom_file(path: &Path) -> bool {
    path.is_file() && path.file_name().and_then(|name| name.to_str()).is_some_and(pom_name_ok)
}

/// Identity of `path` (both canonical) within `root`: project-relative inside it,
/// otherwise the absolute path with forward slashes.
fn project_rel(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

/// Canonical POM paths named by `linked`, keyed by the spelling to store and to
/// show so unlink removes the same entry settings hold. The first spelling wins.
fn linked_identities(root: &Path, linked: &[String]) -> HashMap<PathBuf, String> {
    let mut out = HashMap::new();
    for entry in linked {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let Some(path) = ide_core::canonicalize(root.join(entry)).ok() else { continue };
        if is_linked_pom_file(&path) {
            out.entry(path).or_insert_with(|| entry.replace('\\', "/"));
        }
    }
    out
}

/// Stable, deduplicated form of `poms` for `languages.java.maven.linkedProjects`.
/// An existing POM inside `root` is project-relative; one outside it is the canonical
/// absolute path. Spellings of the same file collapse to one entry. Unresolved POM
/// paths are kept, so a link survives an offline volume.
pub fn normalize_linked_poms(root: &Path, poms: &[String]) -> Vec<String> {
    let Some(root) = ide_core::canonicalize(root).ok() else {
        let mut out = Vec::new();
        for pom in poms {
            let pom = normalized_pom(pom);
            if !pom.is_empty() && pom_name_ok(&pom) && !out.contains(&pom) {
                out.push(pom);
            }
        }
        return out;
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for pom in poms {
        let pom = pom.trim();
        if pom.is_empty() {
            continue;
        }
        let key = match ide_core::canonicalize(root.join(pom)) {
            Ok(path) if is_linked_pom_file(&path) => project_rel(&root, &path),
            Ok(_) => continue,
            Err(_) => {
                let fallback = normalized_pom(pom);
                let joined = root.join(pom);
                if !pom_name_ok(&fallback) || (joined.exists() && !is_linked_pom_file(&joined)) {
                    continue;
                }
                fallback
            }
        };
        if key.is_empty() || !seen.insert(key.clone()) {
            continue;
        }
        out.push(key);
    }
    out
}

pub fn pom_name_ok(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let lowercase;
    let name = if cfg!(windows) {
        lowercase = name.to_ascii_lowercase();
        lowercase.as_str()
    } else {
        name
    };
    name == "pom.xml"
        || name.strip_prefix("pom-").and_then(|name| name.strip_suffix(".xml")).is_some_and(|stem| !stem.is_empty())
}

/// Directories of linked `pom.xml` files inside `root` (canonical), each Maven project the
/// user linked in the opened folder.
pub fn internal_pom_dirs(root: &Path, linked: &[String]) -> Vec<PathBuf> {
    let base = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let linked: Vec<String> =
        linked.iter().filter(|pom| crate::may_be_inside(&base, &base.join(pom.trim()))).cloned().collect();
    let mut out = Vec::new();
    for pom in linked_poms(root, &linked) {
        let Some(dir) = pom.parent() else { continue };
        if dir.starts_with(&base) && !out.iter().any(|have| have == dir) {
            out.push(dir.to_path_buf());
        }
    }
    out
}

/// Directories of the Maven projects inside `root` (canonical): the linked ones and, with
/// automatic discovery, the top-level ones found in it that are not unlinked. Exclusions
/// (`skip_dir`) apply only to discovery.
pub fn internal_build_dirs(
    root: &Path,
    settings: &ide_core::settings::MavenSettings,
    skip_dir: impl Fn(&Path) -> bool,
) -> Vec<PathBuf> {
    let mut out = internal_pom_dirs(root, &settings.linked_projects);
    if !settings.auto_discover {
        return out;
    }
    let base = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let unlinked: Vec<String> = settings.unlinked_projects.iter().map(|pom| normalized_pom(pom)).collect();
    for pom in top_level_poms(root, skip_dir) {
        let Ok(pom) = ide_core::canonicalize(&pom) else { continue };
        let Some(dir) = pom.parent() else { continue };
        if !dir.starts_with(&base)
            || out.iter().any(|have| have == dir)
            || unlinked.contains(&normalized_pom(&project_rel(&base, &pom)))
            || unlinked.contains(&normalized_pom(&pom.to_string_lossy()))
        {
            continue;
        }
        out.push(dir.to_path_buf());
    }
    out
}

/// Whether a project of one of the independent builds inside `root` ([`internal_build_dirs`])
/// depends on a project of another one, in the version it has there.
pub fn builds_use_each_other(
    root: &Path,
    settings: &ide_core::settings::MavenSettings,
    skip_dir: impl Fn(&Path) -> bool,
) -> bool {
    // The usual project is one build, and needs no model.
    if internal_build_dirs(root, settings, &skip_dir).len() < 2 {
        return false;
    }
    let model = load_linked_skipping(root, settings, skip_dir);
    let inside = |p: &&MavenProject| !p.aggregated && !p.dir.starts_with("..") && !Path::new(&p.dir).is_absolute();
    // By POM, the builds listing it: a module of two builds is no link between them.
    let mut builds: HashMap<&str, HashSet<&str>> = HashMap::new();
    let mut artifacts: HashMap<(&str, &str, &str), &str> = HashMap::new();
    for top in model.projects.iter().filter(inside) {
        for p in reactor_projects(&model, top) {
            builds.entry(&p.pom).or_default().insert(&top.pom);
            artifacts.insert((&p.group_id, &p.artifact_id, &p.version), &p.pom);
        }
    }
    model.projects.iter().filter_map(|p| Some((p, builds.get(p.pom.as_str())?))).any(|(p, own)| {
        p.dependencies.iter().any(|d| {
            let Some(version) = d.version.as_deref() else { return false };
            artifacts
                .get(&(d.group_id.as_str(), d.artifact_id.as_str(), version))
                .is_some_and(|pom| builds[pom].is_disjoint(own))
        })
    })
}

/// Directories of linked `pom.xml` files that sit outside `root` (the opened project
/// stays the root). Callers keep the outermost directory only. Modules a POM declares
/// outside its own directory are not included: a linked file cannot widen the indexed
/// tree to an arbitrary path.
pub fn external_pom_dirs(root: &Path, linked: &[String]) -> Vec<PathBuf> {
    let base = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut out = Vec::new();
    for pom in linked_poms(root, linked) {
        let Some(dir) = pom.parent() else { continue };
        if dir.starts_with(&base) || out.iter().any(|have| have == dir) {
            continue;
        }
        out.push(dir.to_path_buf());
    }
    out
}

/// Linked POMs inside the opened root that a folder scan doesn't reach: it stops at the
/// first folder with a `pom.xml` and follows only that project's modules, so a POM linked
/// below another Maven project's folder (a deployable module its parent doesn't list) is
/// never found. jdtls imports this way.
pub fn linked_poms_below_projects(root: &Path, linked: &[String]) -> Vec<PathBuf> {
    let base = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    linked_poms(root, linked)
        .into_iter()
        .filter(|pom| {
            let Some(dir) = pom.parent() else { return false };
            dir.starts_with(&base)
                && dir.ancestors().skip(1).take_while(|d| d.starts_with(&base)).any(|d| is_pom_file(&d.join("pom.xml")))
        })
        .collect()
}

type FileStamp = Option<(Option<std::time::SystemTime>, u64)>;

fn file_stamp(path: &Path) -> FileStamp {
    std::fs::metadata(path).ok().map(|m| (m.modified().ok(), m.len()))
}

/// The files a reactor walk read or looked for (POMs, `maven.config`, files of profile
/// conditions), the module folders it found outside the root, and the folders and POMs of every
/// project in the reactor (canonical, the first POM's first).
#[derive(Clone)]
struct ReactorScan {
    stamps: Vec<(PathBuf, FileStamp)>,
    dirs: Vec<PathBuf>,
    members: Vec<PathBuf>,
    poms: Vec<PathBuf>,
    /// Those of `poms` that can be a parent, by coordinates.
    parents: Vec<(String, PathBuf)>,
}

/// Folders of the modules that the reactor of `root/pom.xml` lists outside `root`
/// (`<module>../service-a</module>`), with their own modules in turn, including those of
/// the active profiles. An `unlinked` POM leaves out its modules too. A folder that
/// holds `root` (`<module>..</module>`) is not a module beside the project and is skipped.
/// Callers keep the outermost directory only. Memoized on the modification times and sizes of
/// the files it read: content roots are read on hot paths (every references search, Find in Files).
pub fn reactor_external_dirs(root: &Path, activation: &ProfileActivation, unlinked: &[String]) -> Vec<PathBuf> {
    reactor(root, &root.join("pom.xml"), activation, unlinked).dirs
}

/// Folders of every project in the reactor of `root/pom.xml` (canonical): `root` itself and its
/// modules, theirs in turn, including those of the active profiles. A POM elsewhere below `root`
/// that no `<module>` reaches is a separate build.
pub fn reactor_member_dirs(root: &Path, activation: &ProfileActivation) -> Vec<PathBuf> {
    reactor(root, &root.join("pom.xml"), activation, &[]).members
}

/// The reactor of the POM `first` in the project `root`.
fn reactor(root: &Path, first: &Path, activation: &ProfileActivation, unlinked: &[String]) -> ReactorScan {
    type Memo = HashMap<(PathBuf, PathBuf, ProfileActivation, Vec<String>), ReactorScan>;
    static MEMO: std::sync::LazyLock<Mutex<Memo>> = std::sync::LazyLock::new(Default::default);
    let key = (root.to_path_buf(), first.to_path_buf(), activation.clone(), unlinked.to_vec());
    if let Some(scan) = MEMO.lock().unwrap_or_else(|e| e.into_inner()).get(&key)
        && scan.stamps.iter().all(|(path, stamp)| file_stamp(path) == *stamp)
    {
        return scan.clone();
    }
    let scan = scan_reactor(root, first, activation, unlinked);
    MEMO.lock().unwrap_or_else(|e| e.into_inner()).insert(key, scan.clone());
    scan
}

/// Reads only the POMs the reactor lists (no parent resolution and no directory walk).
fn scan_reactor(root: &Path, first: &Path, activation: &ProfileActivation, unlinked: &[String]) -> ReactorScan {
    let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut resolver = Resolver::new(None, activation.clone());
    let unlinked: HashSet<String> = unlinked.iter().map(|p| normalized_pom(p.trim())).collect();
    let mut scan = ReactorScan {
        stamps: vec![(first.to_path_buf(), file_stamp(first))],
        dirs: Vec::new(),
        members: Vec::new(),
        poms: Vec::new(),
        parents: Vec::new(),
    };
    let mut stamped: HashSet<PathBuf> = HashSet::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut pending = vec![first.to_path_buf()];
    while let Some(path) = pending.pop() {
        if seen.len() >= MAX_PROJECTS {
            break;
        }
        let canonical = ide_core::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if !seen.insert(canonical.clone()) || unlinked.contains(&project_rel(&canonical_root, &canonical)) {
            continue;
        }
        let Some(pom) = xml::read_text(&path).as_deref().and_then(parse_pom) else { continue };
        let dir = path.parent().unwrap_or(root).to_path_buf();
        let dir_canon = ide_core::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        scan.members.push(dir_canon.clone());
        scan.parents.extend(pom.parent_coordinates().map(|coordinates| (coordinates, canonical.clone())));
        scan.poms.push(canonical);
        if !dir_canon.starts_with(&canonical_root) {
            if canonical_root.starts_with(&dir_canon) {
                continue;
            }
            scan.dirs.push(dir_canon);
        }
        let (config_file, config) = resolver.config(&dir);
        let env = Env { activation, config: &config, basedir: &dir, packaging: pom.packaging() };
        let mut files = vec![config_file];
        let conditions = env.conditions(&pom.profiles, &pom.properties, &mut files);
        let on = env.select(&pom.profiles, &conditions, None);
        for file in files {
            if stamped.insert(file.clone()) {
                let stamp = file_stamp(&file);
                scan.stamps.push((file, stamp));
            }
        }
        let active: Vec<&RawProfile> = pom.profiles.iter().zip(on).filter_map(|(p, on)| on.then_some(p)).collect();
        let mut props: HashMap<String, String> =
            pom.properties.iter().chain(active.iter().flat_map(|p| &p.properties)).cloned().collect();
        config.apply_properties(&mut props);
        for module in pom.modules.iter().chain(active.iter().flat_map(|p| &p.modules)) {
            let module = interpolate(module, &props);
            if module.contains("${") {
                continue;
            }
            let mp = module_pom(&dir, &module);
            scan.stamps.push((mp.clone(), file_stamp(&mp)));
            if mp.is_file() {
                pending.push(mp);
            }
        }
    }
    scan
}

/// Whether `root` holds a Maven build or the settings link one inside it.
pub fn has_projects(root: &Path, settings: &ide_core::settings::MavenSettings) -> bool {
    has_projects_skipping(root, settings, |_| false)
}

/// Check for Maven projects without parsing POMs in the project model.
pub fn has_projects_skipping(
    root: &Path,
    settings: &ide_core::settings::MavenSettings,
    skip_dir: impl Fn(&Path) -> bool,
) -> bool {
    (settings.auto_discover && !top_level_poms(root, skip_dir).is_empty())
        || !linked_poms(root, &settings.linked_projects).is_empty()
}

/// Exclusions apply only to the walk. Explicit links and declared modules are read by path.
pub(crate) fn project_poms(
    root: &Path,
    linked: &[String],
    auto_discover: bool,
    skip_dir: impl Fn(&Path) -> bool,
) -> Vec<PathBuf> {
    let mut tops = if auto_discover { top_level_poms(root, skip_dir) } else { Vec::new() };
    for pom in linked_poms(root, linked) {
        if !tops.contains(&pom) {
            tops.push(pom);
        }
    }
    tops
}

/// The model with the chosen `profiles` (`-P` entries; `!id` deactivates: their modules,
/// dependencies and properties are part of the model, those turned off are not) and the
/// `linked` POMs (Add Maven Projects): builds that no reactor lists, shown as independent
/// top-level projects, including a `pom.xml` outside the opened root. A linked POM that
/// turns out to be a module of the root reactor stays that module. The same canonical file
/// is loaded once, so a cycle or a second spelling does not duplicate it or edit either POM.
pub fn load_with_linked(
    root: &Path,
    local_repo: Option<PathBuf>,
    profiles: &[String],
    linked: &[String],
) -> MavenModel {
    load_with_linked_jdk(root, local_repo, profiles, None, linked)
}

/// [`load_with_linked`] with the JDK Maven runs on, so `<activation><jdk>`
/// profiles contribute the same modules, properties and management as the build.
pub fn load_with_linked_jdk(
    root: &Path,
    local_repo: Option<PathBuf>,
    profiles: &[String],
    jdk_version: Option<&str>,
    linked: &[String],
) -> MavenModel {
    let activation =
        ProfileActivation { profiles: profiles.to_vec(), choices: Vec::new(), jdk: jdk_version.map(str::to_owned) };
    load_with_activation(root, local_repo, &activation, linked)
}

/// [`load_with_linked`] with the profiles Maven turns on as it would build the projects: those
/// `activation` and `.mvn/maven.config` choose, and those whose conditions hold.
pub fn load_with_activation(
    root: &Path,
    local_repo: Option<PathBuf>,
    activation: &ProfileActivation,
    linked: &[String],
) -> MavenModel {
    let settings = ide_core::settings::MavenSettings { linked_projects: linked.to_vec(), ..Default::default() };
    let poms = project_poms(root, linked, true, |_| false);
    load_from_poms(root, local_repo, activation, &settings, poms, &OpenParents::default())
}

/// The POMs of the project at `root` that can be a parent, by coordinates.
pub fn parent_candidates(
    root: &Path,
    settings: &ide_core::settings::MavenSettings,
    activation: &ProfileActivation,
    skip_dir: impl Fn(&Path) -> bool,
) -> Vec<(String, PathBuf)> {
    let unlinked = UnlinkedProjects::load(root, settings);
    let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    project_poms(root, &settings.linked_projects, settings.auto_discover, skip_dir)
        .iter()
        .flat_map(|pom| reactor(root, pom, activation, &[]).parents)
        .filter(|(_, pom)| !unlinked.contains(&project_rel(&canonical_root, pom)))
        .collect()
}

/// A project open in the window and its [`parent_candidates`].
pub type OpenProject = (PathBuf, Vec<(String, PathBuf)>);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum OpenParentsKey {
    Empty,
    Scope { root: PathBuf, cache: PathBuf },
    Unique(u64),
}

static NEXT_OPEN_PARENTS_ID: AtomicU64 = AtomicU64::new(1);

/// The projects open in a window, read once a project looks for a parent that neither it nor the
/// local repository has. The loads of one operation share it.
#[derive(Debug)]
pub struct OpenParents {
    key: OpenParentsKey,
    projects: std::sync::LazyLock<Vec<OpenProject>, Box<dyn FnOnce() -> Vec<OpenProject> + Send>>,
}

impl Default for OpenParents {
    fn default() -> Self {
        Self { key: OpenParentsKey::Empty, projects: std::sync::LazyLock::new(Box::new(Vec::new)) }
    }
}

impl OpenParents {
    pub fn new(read: impl FnOnce() -> Vec<OpenProject> + Send + 'static) -> Self {
        let id = NEXT_OPEN_PARENTS_ID.fetch_add(1, Ordering::Relaxed);
        Self { key: OpenParentsKey::Unique(id), projects: std::sync::LazyLock::new(Box::new(read)) }
    }

    /// [`Self::new`] tagged with the window scope (`root`, `cache`) so concurrent loads in the
    /// same window can coalesce without forcing the lazy lookup.
    pub fn for_scope(root: PathBuf, cache: PathBuf, read: impl FnOnce() -> Vec<OpenProject> + Send + 'static) -> Self {
        Self { key: OpenParentsKey::Scope { root, cache }, projects: std::sync::LazyLock::new(Box::new(read)) }
    }

    /// The innermost open project `pom` is in.
    fn owner(&self, pom: &Path) -> Option<&OpenProject> {
        self.projects.iter().filter(|(dir, _)| pom.starts_with(dir)).max_by_key(|(dir, _)| dir.components().count())
    }

    /// The only POM with these coordinates in the projects other than `root`.
    fn find(&self, root: &Path, coordinates: &str) -> Option<PathBuf> {
        let mut found = BTreeSet::new();
        for (dir, parents) in self.projects.iter().filter(|(dir, _)| dir != root) {
            let same = parents.iter().filter(|(c, _)| c == coordinates).map(|(_, pom)| pom);
            found.extend(same.filter(|pom| self.owner(pom).is_none_or(|(owner, _)| owner == dir)));
        }
        if found.len() == 1 { found.pop_first().cloned() } else { None }
    }

    /// Whether `pom`, above the project `root`, is in another open project that doesn't list it.
    fn hides(&self, root: &Path, pom: &Path) -> bool {
        if !pom.parent().is_some_and(|dir| dir != root && root.starts_with(dir)) {
            return false;
        }
        let real = ide_core::canonicalize(pom).unwrap_or_else(|_| pom.to_path_buf());
        self.owner(pom).is_some_and(|(_, parents)| parents.iter().all(|(_, listed)| *listed != real))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct LoadKey {
    root: PathBuf,
    local_repo: Option<PathBuf>,
    activation: ProfileActivation,
    linked_projects: Vec<String>,
    unlinked_projects: Vec<String>,
    tops: Vec<PathBuf>,
    others: OpenParentsKey,
}

impl LoadKey {
    fn matches_root(&self, path: &Path) -> bool {
        paths_overlap(&self.root, path)
            || matches!(&self.others, OpenParentsKey::Scope { root, .. } if paths_overlap(root, path))
    }
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

struct LoadFlight {
    invalidated: AtomicBool,
    state: Mutex<FlightState>,
    done: Condvar,
}

enum FlightOutcome {
    Running,
    Done(Box<MavenModel>),
    Aborted,
}

struct FlightState {
    outcome: FlightOutcome,
    #[cfg(test)]
    waiters: usize,
}

static LOAD_FLIGHTS: OnceLock<Mutex<HashMap<LoadKey, Arc<LoadFlight>>>> = OnceLock::new();

fn load_flights() -> &'static Mutex<HashMap<LoadKey, Arc<LoadFlight>>> {
    LOAD_FLIGHTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remove_flight(key: &LoadKey, flight: &Arc<LoadFlight>) {
    let mut flights = load_flights().lock().unwrap_or_else(|e| e.into_inner());
    if flights.get(key).is_some_and(|current| Arc::ptr_eq(current, flight)) {
        flights.remove(key);
    }
}

struct LoadLeaderGuard {
    key: LoadKey,
    flight: Arc<LoadFlight>,
    finished: bool,
}

impl LoadLeaderGuard {
    fn finish(mut self, model: MavenModel) -> MavenModel {
        self.finished = true;
        remove_flight(&self.key, &self.flight);
        if Arc::strong_count(&self.flight) > 1 {
            {
                let mut state = self.flight.state.lock().unwrap_or_else(|e| e.into_inner());
                state.outcome = FlightOutcome::Done(Box::new(model.clone()));
            }
            self.flight.done.notify_all();
        }
        model
    }
}

impl Drop for LoadLeaderGuard {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        remove_flight(&self.key, &self.flight);
        {
            let mut state = self.flight.state.lock().unwrap_or_else(|e| e.into_inner());
            state.outcome = FlightOutcome::Aborted;
        }
        self.flight.done.notify_all();
    }
}

/// Marks active [`load_from_poms`] flights covering `root` so callers arriving after this point
/// will not join an in-flight read started before a file, settings, or workspace change.
pub fn invalidate_loads(root: &Path) {
    let flights = load_flights().lock().unwrap_or_else(|e| e.into_inner());
    for (key, flight) in flights.iter() {
        if key.matches_root(root) {
            flight.invalidated.store(true, Ordering::Release);
        }
    }
}

/// Whether modifying `path` can affect a Maven model loaded by [`load_from_poms`].
pub fn is_load_input_path(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    name.eq_ignore_ascii_case("pom.xml")
        || name.eq_ignore_ascii_case("maven.config")
        || name.eq_ignore_ascii_case("settings.xml")
        || name.eq_ignore_ascii_case(".mvn")
        || ext.eq_ignore_ascii_case("pom")
        || ext.eq_ignore_ascii_case("xml")
}

fn coalesce_load(key: LoadKey, run: impl FnOnce() -> MavenModel) -> MavenModel {
    enum Action {
        Join { flight: Arc<LoadFlight>, joinable: bool },
        Lead(Arc<LoadFlight>),
    }

    let mut run = Some(run);
    loop {
        let action = {
            let mut flights = load_flights().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(flight) = flights.get(&key) {
                let joinable = !flight.invalidated.load(Ordering::Acquire);
                Action::Join { flight: flight.clone(), joinable }
            } else {
                let flight = Arc::new(LoadFlight {
                    invalidated: AtomicBool::new(false),
                    state: Mutex::new(FlightState {
                        outcome: FlightOutcome::Running,
                        #[cfg(test)]
                        waiters: 0,
                    }),
                    done: Condvar::new(),
                });
                flights.insert(key.clone(), flight.clone());
                Action::Lead(flight)
            }
        };
        match action {
            Action::Lead(flight) => {
                let guard = LoadLeaderGuard { key, flight, finished: false };
                let model = run.take().expect("leader runs at most once")();
                return guard.finish(model);
            }
            Action::Join { flight, joinable } => {
                let mut state = flight.state.lock().unwrap_or_else(|e| e.into_inner());
                #[cfg(test)]
                {
                    state.waiters += 1;
                }
                while matches!(state.outcome, FlightOutcome::Running) {
                    state = flight.done.wait(state).unwrap_or_else(|e| e.into_inner());
                }
                #[cfg(test)]
                {
                    state.waiters -= 1;
                }
                if joinable && let FlightOutcome::Done(model) = &state.outcome {
                    return model.as_ref().clone();
                }
            }
        }
    }
}

pub(crate) fn load_from_poms(
    root: &Path,
    local_repo: Option<PathBuf>,
    activation: &ProfileActivation,
    settings: &ide_core::settings::MavenSettings,
    tops: Vec<PathBuf>,
    others: &OpenParents,
) -> MavenModel {
    let key = LoadKey {
        root: root.to_path_buf(),
        local_repo: local_repo.clone(),
        activation: activation.clone(),
        linked_projects: settings.linked_projects.clone(),
        unlinked_projects: settings.unlinked_projects.clone(),
        tops: tops.clone(),
        others: others.key.clone(),
    };
    coalesce_load(key, || load_from_poms_uncached(root, local_repo, activation, settings, tops, others))
}

fn load_from_poms_uncached(
    root: &Path,
    local_repo: Option<PathBuf>,
    activation: &ProfileActivation,
    settings: &ide_core::settings::MavenSettings,
    tops: Vec<PathBuf>,
    others: &OpenParents,
) -> MavenModel {
    let linked = &settings.linked_projects;
    let mut resolver = Resolver::new(local_repo.clone(), activation.clone());
    let model = load_resolving(&mut resolver, root, linked, tops.clone());
    if !resolver.parent_sought {
        return model;
    }
    let missing = resolver.parent_missing;
    resolver.parents = resolver.open_parents(root, &model, settings);
    let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let poms: Vec<PathBuf> = model.projects.iter().map(|p| root.join(&p.pom)).collect();
    if missing {
        for pom in &poms {
            resolver.add_other_parents(&canonical_root, pom, others);
        }
    }
    if poms.iter().all(|pom| resolver.local_parents(pom).0.is_empty()) {
        return model;
    }
    let mut resolver = Resolver { parents: resolver.parents, ..Resolver::new(local_repo, activation.clone()) };
    load_resolving(&mut resolver, root, linked, tops)
}

fn load_resolving(resolver: &mut Resolver, root: &Path, linked: &[String], tops: Vec<PathBuf>) -> MavenModel {
    let mut model = MavenModel::default();
    // Canonical POM → its project, for a module listed again by a later aggregator.
    let mut seen: HashMap<PathBuf, Option<usize>> = HashMap::new();
    let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let linked_ids = linked_identities(&canonical_root, linked);
    // Each project's POM as the model reaches it, which is how the parent chains spell it.
    let mut project_paths: HashMap<PathBuf, String> = HashMap::new();
    let mut paths: Vec<PathBuf> = Vec::new();
    // (pom, aggregated); the root reactor and its modules come before linked POMs.
    // (pom, listed by): a module carries the top-level project its chain started from and
    // whether the aggregator listing it lies inside the opened root.
    let mut stack: Vec<(PathBuf, Option<(usize, bool)>)> = tops.into_iter().rev().map(|p| (p, None)).collect();
    while let Some((path, listed_by)) = stack.pop() {
        let aggregated = listed_by.is_some();
        if model.projects.len() >= MAX_PROJECTS {
            break;
        }
        let canonical = ide_core::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if let Some(known) = seen.get(&canonical) {
            // Found as a top-level POM first, then listed by an aggregator elsewhere
            // (`<module>../</module>` of `parent/pom.xml`): it is that aggregator's module.
            // Not when the chain leads back to where it started (a cycle), and not for an
            // aggregator outside the opened root: a linked sibling does not take it over.
            if let (Some(known), Some((origin, true))) = (*known, listed_by)
                && known != origin
            {
                model.projects[known].aggregated = true;
            }
            continue;
        }
        seen.insert(canonical.clone(), None);
        let Some(pom) = resolver.pom(&path) else { continue };
        let dir = path.parent().unwrap_or(root).to_path_buf();
        let dir_canon = ide_core::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        let ctx = resolver.context(&path, &dir, pom.packaging(), 0);
        let props = resolver.properties_for(&pom, &ctx, &dir);
        let i = |s: &str| interpolate(s, &props);

        let mut module_names: Vec<String> = pom.modules.clone();
        for p in resolver.active(&pom, &dir, pom.packaging()) {
            module_names.extend(p.modules.iter().cloned());
        }
        let (_, config) = resolver.config(&dir);
        let env = Env { activation: &resolver.activation, config: &config, basedir: &dir, packaging: pom.packaging() };
        model.jdk_activations.extend(env.matching_jdks(&pom));
        let mut modules: Vec<PathBuf> = Vec::new();
        for m in module_names {
            let mp = module_pom(&dir, &i(&m));
            if mp.is_file() && !modules.contains(&mp) {
                modules.push(mp);
            }
        }

        let packaging = i(pom.packaging());
        let managed: HashMap<String, &RawDep> = if ctx.deps.is_empty() {
            HashMap::new()
        } else {
            ctx.managed.iter().map(|m| (m.resolved_key(&props), m)).collect()
        };
        let management = |d: &RawDep| managed.get(&d.resolved_key(&props));
        let scope = |d: &RawDep| {
            d.scope
                .as_deref()
                .or_else(|| management(d).and_then(|m| m.scope.as_deref()))
                .map(i)
                .unwrap_or_else(|| "compile".into())
        };
        let dependencies = ctx
            .deps
            .iter()
            .map(|d| MavenDependency {
                group_id: i(&d.group_id),
                artifact_id: i(&d.artifact_id),
                version: d.version.as_deref().or_else(|| management(d).and_then(|m| m.version.as_deref())).map(i),
                kind: d.kind.as_deref().map(i).unwrap_or_else(|| "jar".into()),
                classifier: d.classifier.as_deref().map(i),
                scope: scope(d),
                optional: d.optional.as_deref().is_some_and(|v| i(v).eq_ignore_ascii_case("true")),
                ..MavenDependency::default()
            })
            .collect();
        let dependency_exclusions = ctx
            .deps
            .iter()
            .filter_map(|dep| {
                let source = if dep.exclusions.is_empty() { management(dep)? } else { dep };
                (!source.exclusions.is_empty()).then(|| (dep.resolved_key(&props), source.resolved_exclusions(&props)))
            })
            .collect();
        let system_paths: Vec<PathBuf> = ctx
            .deps
            .iter()
            .filter(|d| scope(d) == "system")
            .filter_map(|d| {
                let path = d.system_path.as_deref().or_else(|| management(d).and_then(|m| m.system_path.as_deref()))?;
                let path = i(path);
                // Rebuilt from its components: `${pom.basedir}/lib/x.jar` on Windows mixes `\\` and `/`.
                (!path.contains("${") && Path::new(&path).is_absolute())
                    .then(|| Path::new(&path).components().collect::<PathBuf>())
            })
            .collect();
        let maven_system_paths =
            ctx.inactive_system_deps || ctx.deps.iter().filter(|d| scope(d) == "system").count() > system_paths.len();

        let mut plugins: Vec<RawPlugin> = ctx.plugins.clone();
        for a in lifecycle_plugins(&packaging) {
            if !plugins.iter().any(|p| p.artifact_id == *a) {
                plugins.push(RawPlugin {
                    group_id: "org.apache.maven.plugins".into(),
                    artifact_id: (*a).into(),
                    ..RawPlugin::default()
                });
            }
        }
        let plugins: Vec<MavenPlugin> = plugins
            .iter()
            .map(|p| {
                let version = p
                    .version
                    .clone()
                    .or_else(|| ctx.managed_plugins.iter().find(|m| m.key() == p.key()).and_then(|m| m.version.clone()))
                    .map(|v| i(&v))
                    .filter(|v| !v.contains("${"));
                plugin(&i(&p.group_id), &i(&p.artifact_id), version, &p.goals, resolver.local_repo.as_deref())
            })
            .collect();

        // As maven-compiler-plugin hands it to javac: `release` wins over `source` and `target`, and
        // the plugin's configuration over the `maven.compiler.*` property it defaults to.
        let compiler = ctx.compiler.with_managed(&ctx.managed_compiler);
        let compiler_id = compiler.compiler_id.as_deref().map(|v| i(v).trim().to_owned()).filter(|v| !v.is_empty());
        let non_standard_packaging =
            !matches!(packaging.as_str(), "jar" | "war" | "ear" | "ejb" | "pom" | "maven-plugin" | "bundle");
        let mut non_java_compilers = NonJavaCompilers {
            unknown: ctx.parent_missing
                || ctx.has_extensions
                || non_standard_packaging
                || compiler_id.as_deref().is_some_and(|id| !id.eq_ignore_ascii_case("javac")),
            ..NonJavaCompilers::default()
        };
        for p in &plugins {
            non_java_compilers.record_plugin(&p.group_id, &p.artifact_id);
        }
        let mut levels = vec![
            compiler.release,
            props.get("maven.compiler.release").cloned(),
            compiler.source,
            props.get("maven.compiler.source").cloned(),
            compiler.target,
            props.get("maven.compiler.target").cloned(),
        ];
        // A profile turned on by whether some file exists reads a file the sync hash skips.
        model.untracked_inputs |= ctx.per_project;
        resolver.incomplete |= ctx.per_project;
        // `java.version` reaches the compiler only through a parent such as spring-boot-starter-parent,
        // which is unknown until it is in the local repository.
        if ctx.parent_missing {
            model.untracked_inputs = true;
            levels.push(props.get("java.version").cloned());
        }
        let jv = levels.into_iter().flatten().find_map(|v| java_version(&i(&v)));
        let source_encoding = props
            .get("project.build.sourceEncoding")
            .map(|v| i(v).trim().to_owned())
            .filter(|v| !v.is_empty() && !v.contains("${"));

        // The project can activate the profiles of its own POM and its ancestors'. One Maven
        // turns on by itself (its `<os>`, say) is unticked with an explicit `-P !id`: only that
        // keeps it out of the build (#8171).
        for (id, implicit) in &ctx.profiles {
            if let Some(existing) = model.profiles.iter_mut().find(|x| x.id == *id) {
                existing.active_by_default |= *implicit;
            } else {
                model.profiles.push(MavenProfile {
                    id: id.clone(),
                    active_by_default: *implicit,
                    ..Default::default()
                });
            }
        }
        let artifact_id = i(&pom.artifact_id);
        let module_ids: Vec<String> = modules
            .iter()
            .map(|m| {
                let canonical = ide_core::canonicalize(m).unwrap_or_else(|_| m.clone());
                linked_ids.get(&canonical).cloned().unwrap_or_else(|| project_rel(&canonical_root, &canonical))
            })
            .collect();
        model.projects.push(MavenProject {
            project_root: None,
            pom: linked_ids.get(&canonical).cloned().unwrap_or_else(|| project_rel(&canonical_root, &canonical)),
            dir: project_rel(&canonical_root, &dir_canon),
            group_id: i(props.get("project.groupId").map(String::as_str).unwrap_or_default()),
            version: i(props.get("project.version").map(String::as_str).unwrap_or_default()),
            display_name: pom.name.as_deref().map(i).filter(|n| !n.is_empty()).unwrap_or_else(|| artifact_id.clone()),
            artifact_id,
            packaging,
            spring_boot_version: pom.spring_boot_version(),
            parent: pom.parent.as_ref().map(|p| format!("{}:{}:{}", p.group_id, p.artifact_id, i(&p.version))),
            modules: module_ids,
            aggregated,
            plugins,
            dependencies,
            resolution: None,
            dependency_exclusions,
            system_paths,
            maven_system_paths,
            local_parents: Vec::new(),
            non_java_compilers: Some(non_java_compilers),
            profiles: ctx.profiles.iter().map(|(id, ..)| id.clone()).collect(),
            java_version: jv,
            source_encoding,
            command: wrapper(&canonical_root, &dir_canon),
            options: Vec::new(),
            env: BTreeMap::new(),
        });
        let index = model.projects.len() - 1;
        let pom_id = model.projects[index].pom.clone();
        project_paths.insert(crate::gradle::normalize(&path), pom_id.clone());
        paths.push(path.clone());
        let parents = resolver.maven_parents(&path);
        // Maven takes the parent above the chain from the local repository, which the sync hash skips.
        let top = parents.last().unwrap_or(&path).clone();
        model.untracked_inputs |= resolver.pom_ref(&top).is_some_and(|p| p.parent.is_some());
        if !parents.is_empty() {
            model.parent_poms.insert(pom_id, parents.into_iter().map(|p| (p, None)).collect());
        }
        seen.insert(canonical, Some(index));
        let origin = listed_by.map_or(index, |(origin, _)| origin);
        let inside = dir_canon.starts_with(&canonical_root);
        for m in modules.into_iter().rev() {
            stack.push((m, Some((origin, inside))));
        }
    }
    for (p, path) in model.projects.iter_mut().zip(&paths) {
        let (found, chain) = resolver.local_parents(path);
        if !found.is_empty() {
            p.local_parents = found;
            model.parent_poms.insert(p.pom.clone(), chain.into_iter().map(|p| (p, None)).collect());
        }
    }
    // Check the actual inputs rather than coordinates: two local parents
    // can have the same group and artifact but different relative paths.
    // The relative parents Maven reads are hashed with the projects (`build_files`).
    let hashed: HashSet<&PathBuf> = model.parent_poms.values().flatten().map(|(p, _)| p).collect();
    model.untracked_inputs |= resolver.untracked_import;
    // `.mvn` options (profiles, properties, extensions) change what Maven resolves but are not hashed.
    let mvn_dirs: BTreeSet<&Path> = resolver.configs.values().filter_map(|(file, _)| file.parent()).collect();
    model.option_files = mvn_dirs
        .into_iter()
        .filter(|mvn| mvn.is_dir())
        .flat_map(|mvn| ["extensions.xml", "jvm.config", "maven.config"].map(|name| mvn.join(name)))
        .filter(|file| file.is_file())
        .collect();
    model.untracked_inputs |= resolver.poms.keys().any(|path| {
        !seen.contains_key(path)
            && !hashed.contains(&crate::gradle::normalize(path))
            && !ide_core::canonicalize(path).is_ok_and(|p| seen.contains_key(&p))
    });
    for (path, owner) in model.parent_poms.values_mut().flatten() {
        *owner = project_paths.get(path).cloned();
    }
    model.refresh_parent_files();
    model
}

/// A top-level project and its modules, as read at one moment.
pub(crate) struct Reactor {
    pub(crate) projects: Vec<MavenProject>,
    /// What the model was read from, POMs in the local repository included.
    pub(crate) files: Vec<PathBuf>,
    /// The files that turn on profiles of imported BOMs, and whether each exists.
    pub(crate) conditions: Vec<(PathBuf, bool)>,
}

/// Reads the reactor of `pom`. The reason when Maven can build other projects from the same files, or
/// the model may have read other files than Maven does.
pub(crate) fn read_reactor(
    root: &Path,
    local_repo: Option<PathBuf>,
    activation: &ProfileActivation,
    pom: PathBuf,
) -> Result<Reactor, &'static str> {
    const MISSING: &str = "a parent POM wasn't found or couldn't be read";
    let base = pom.parent().ok_or(MISSING)?.to_path_buf();
    let mut resolver = Resolver::new(local_repo.clone(), activation.clone());
    let mut model = load_resolving(&mut resolver, root, &[], vec![pom.clone()]);
    let mut own = HashMap::new();
    for p in &model.projects {
        let id = (p.group_id.clone(), p.artifact_id.clone(), p.version.clone());
        if resolver.imported.contains(&id) && own.insert(id, root.join(&p.pom)).is_some() {
            return Err("two modules have the same coordinates");
        }
    }
    // The copies in the repository, should Maven read one after all.
    let installed: Vec<PathBuf> = own.keys().filter_map(|(g, a, v)| resolver.repo_pom_path(g, a, v)).collect();
    if !own.is_empty() {
        resolver = Resolver { own, ..Resolver::new(local_repo, activation.clone()) };
        model = load_resolving(&mut resolver, root, &[], vec![pom]);
        let known = |id| model.projects.iter().any(|p| (&p.group_id, &p.artifact_id, &p.version) == id);
        if !resolver.own.keys().all(|(g, a, v)| known((g, a, v))) {
            return Err("a BOM among the modules changes which modules there are");
        }
    }
    // An extension can take versions from the Git branch.
    let extensions = model.option_files.iter().any(|f| f.ends_with("extensions.xml"));
    if extensions {
        return Err(".mvn/extensions.xml can change versions");
    }
    if resolver.untracked_import {
        return Err("an imported BOM wasn't in the local repository, or a property gives its scope");
    }
    if resolver.incomplete {
        return Err("a file turns on a profile of the POMs, or their parents and BOMs can't be followed");
    }
    let read: HashMap<PathBuf, RawPom> =
        resolver.poms.iter().filter_map(|(path, pom)| Some((path.clone(), pom.clone()?))).collect();
    let mut conditions = Vec::new();
    for (path, pom) in &read {
        let in_repo = resolver.local_repo.as_ref().is_some_and(|repo| path.starts_with(repo));
        if in_repo && path.parent().is_some_and(|dir| dir.to_string_lossy().ends_with("SNAPSHOT")) {
            return Err("a parent or BOM is a SNAPSHOT from a repository");
        }
        for profile in &pom.profiles {
            // Only a BOM can have one here: `incomplete` covers the parents.
            let Some(file) = profile.activation.file() else { continue };
            let file =
                file.replace("${user.home}", &dirs::home_dir().ok_or("the home folder is unknown")?.to_string_lossy());
            if !file.contains("${") {
                let file = base.join(file);
                conditions.push((file.clone(), file.exists()));
            } else if pom.profiles.iter().any(|p| {
                // Turning on another profile turns off those active by default.
                (std::ptr::eq(p, profile) || p.activation.by_default) && sets_versions(p, &read)
            }) {
                return Err("a file turns on a profile of a BOM that sets versions");
            }
        }
        let (mut child, mut inheritors) = (path.clone(), vec![pom]);
        while let Some(parent) = &read.get(&child).ok_or(MISSING)?.parent {
            let dir = child.parent().ok_or(MISSING)?;
            // The model accepts a local parent of another version, which Maven doesn't.
            let modelled = resolver.parent_path(dir, parent).ok_or(MISSING)?;
            let maven = resolver
                .maven_parent(dir, parent)
                .or_else(|| resolver.repo_pom(&parent.group_id, &parent.artifact_id, &parent.version))
                .ok_or(MISSING)?;
            let same = ide_core::canonicalize(&modelled).ok().zip(ide_core::canonicalize(maven).ok());
            if parent.version.starts_with(['[', '('])
                || same.is_none_or(|(modelled, maven)| modelled != maven)
                || inheritors.len() > MAX_PARENT_DEPTH
            {
                return Err("a parent POM can't be followed");
            }
            let pom = read.get(&modelled).ok_or(MISSING)?;
            if imports_vary(pom, &inheritors) {
                return Err("modules can import other versions of a BOM than their parent");
            }
            inheritors.push(pom);
            child = modelled;
        }
    }
    let mut files: Vec<PathBuf> = resolver.poms.into_keys().collect();
    files.extend(installed);
    files.sort();
    files.extend(model.option_files);
    conditions.sort();
    Ok(Reactor { projects: model.projects, files, conditions })
}

/// Whether `profile` can change the versions its POM gives to those importing it.
fn sets_versions(profile: &RawProfile, read: &HashMap<PathBuf, RawPom>) -> bool {
    let mut texts = read.values().flat_map(|pom| {
        let profiles = &pom.profiles;
        let managed = pom.managed.iter().chain(profiles.iter().flat_map(|p| &p.managed));
        let properties = pom.properties.iter().chain(profiles.iter().flat_map(|p| &p.properties));
        managed
            .flat_map(|d| [Some(&d.group_id), Some(&d.artifact_id), d.version.as_ref(), d.scope.as_ref()])
            .flatten()
            .chain(properties.map(|(_, value)| value))
    });
    !profile.deps.is_empty()
        || !profile.managed.is_empty()
        || texts.any(|text| profile.properties.iter().any(|(name, _)| text.contains(&format!("${{{name}}}"))))
}

/// Whether a BOM that `parent` imports can be another one for its `inheritors`: the model reads the
/// parent's own.
fn imports_vary(parent: &RawPom, inheritors: &[&RawPom]) -> bool {
    let managed = parent.managed.iter().chain(parent.profiles.iter().flat_map(|p| &p.managed));
    let imports = managed.filter(|m| m.scope.as_deref() == Some("import"));
    let mut named: Vec<&str> = imports
        .flat_map(|m| [Some(&m.group_id), Some(&m.artifact_id), m.version.as_ref()])
        .flatten()
        .map(String::as_str)
        .filter(|text| text.contains("${"))
        .collect();
    let mut next = 0;
    while let Some(&text) = named.get(next) {
        next += 1;
        let mut names = text.split("${").skip(1).filter_map(|rest| Some(rest.split_once('}')?.0));
        if names.any(|name| !parent.properties.iter().any(|(own, _)| own == name)) {
            return true;
        }
        let uses = |(name, _): &&(String, String)| text.contains(&format!("${{{name}}}"));
        let set = |pom: &&RawPom| {
            pom.properties.iter().chain(pom.profiles.iter().flat_map(|p| &p.properties)).any(|p| uses(&p))
        };
        if inheritors.iter().any(set) {
            return true;
        }
        for (_, value) in parent.properties.iter().filter(uses) {
            if value.contains("${") && !named.contains(&value.as_str()) {
                named.push(value);
            }
        }
    }
    false
}

/// Shared linkage decision for every Maven consumer, including modules outside a reactor directory.
#[derive(Default)]
pub struct UnlinkedProjects {
    poms: std::collections::BTreeSet<String>,
}

impl UnlinkedProjects {
    /// Reads only the unlinked POMs and their modules, not every POM of the project: the roots of a
    /// project need them on hot paths (every Find in Files).
    pub fn load(root: &Path, settings: &ide_core::settings::MavenSettings) -> Self {
        let mut result = Self::default();
        if settings.unlinked_projects.is_empty() {
            return result;
        }
        let activation = ProfileActivation::new(root, settings, &[], None);
        let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        for pom in &settings.unlinked_projects {
            let pom = normalized_pom(pom);
            let modules = reactor(root, &canonical_root.join(&pom), &activation, &[]).poms;
            result.poms.extend(modules.iter().map(|pom| normalized_pom(&project_rel(&canonical_root, pom))));
            result.poms.insert(pom);
        }
        result
    }

    pub fn from_model(model: &MavenModel, settings: &ide_core::settings::MavenSettings) -> Self {
        let mut result = Self::default();
        let mut pending = settings.unlinked_projects.clone();
        while let Some(pom) = pending.pop() {
            let pom = normalized_pom(&pom);
            if !result.poms.insert(pom.clone()) {
                continue;
            }
            if let Some(project) = model.projects.iter().find(|p| normalized_pom(&p.pom) == pom) {
                pending.extend(project.modules.iter().cloned());
            }
        }
        result
    }

    pub fn contains(&self, pom: &str) -> bool {
        self.poms.contains(&normalized_pom(pom))
    }

    pub fn poms(&self) -> impl Iterator<Item = &str> {
        self.poms.iter().map(String::as_str)
    }

    /// The POMs the Java language server should import when an unlinked POM is a module of a
    /// linked reactor, else `None` (excluding the unlinked directories is enough then).
    ///
    /// jdtls imports an aggregator together with all of its modules, whatever its import
    /// exclusions say, so a reactor keeping an unlinked module is left out; its other linked
    /// modules are listed on their own. Such an aggregator (`pom` packaging) has no sources.
    pub fn import_poms(&self, model: &MavenModel) -> Option<Vec<String>> {
        let linked: Vec<&MavenProject> = model.projects.iter().filter(|p| !self.contains(&p.pom)).collect();
        if !linked.iter().any(|p| p.modules.iter().any(|m| self.contains(m))) {
            return None;
        }
        let by_pom: std::collections::HashMap<String, &MavenProject> =
            model.projects.iter().map(|p| (normalized_pom(&p.pom), p)).collect();
        // Whether `pom`'s module tree reaches an unlinked POM.
        let reaches_unlinked = |pom: &str| {
            let mut seen = std::collections::HashSet::new();
            let mut pending = vec![normalized_pom(pom)];
            while let Some(pom) = pending.pop() {
                if !seen.insert(pom.clone()) {
                    continue;
                }
                let Some(project) = by_pom.get(&pom) else { continue };
                for module in &project.modules {
                    if self.contains(module) {
                        return true;
                    }
                    pending.push(normalized_pom(module));
                }
            }
            false
        };
        Some(linked.into_iter().filter(|p| !reaches_unlinked(&p.pom)).map(|p| normalized_pom(&p.pom)).collect())
    }

    pub fn filter(&self, model: &mut MavenModel) {
        let original = model.projects.len();
        model.projects.retain(|p| !self.contains(&p.pom));
        model.untracked_inputs |= original != model.projects.len();
        for project in &mut model.projects {
            project.modules.retain(|p| !self.contains(p));
        }
        model.profiles.retain(|p| model.projects.iter().any(|project| project.profiles.contains(&p.id)));
        model.refresh_parent_files();
    }
}

fn normalized_pom(pom: &str) -> String {
    let pom = pom.replace('\\', "/");
    let unc = pom.starts_with("//");
    let absolute = pom.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in pom.split('/') {
        match part {
            "" | "." => {}
            // Keep a drive letter (`C:`) and a leading `..` that has nothing to climb.
            ".." if parts.last().is_some_and(|p| *p != ".." && !p.ends_with(':')) => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    let joined = parts.join("/");
    if unc {
        format!("//{joined}")
    } else if absolute {
        format!("/{joined}")
    } else {
        joined
    }
}

impl MavenModel {
    /// Lists the parents of the kept projects that are not a kept project themselves, once each.
    pub(crate) fn refresh_parent_files(&mut self) {
        let kept: HashSet<&str> = self.projects.iter().map(|p| p.pom.as_str()).collect();
        let mut files = BTreeSet::new();
        for project in &self.projects {
            for (path, owner) in self.parent_poms.get(&project.pom).into_iter().flatten() {
                if owner.as_deref().is_none_or(|o| !kept.contains(o)) {
                    files.insert(path.clone());
                }
            }
        }
        self.parent_files = files.into_iter().collect();
    }
}

/// Every POM of the model (for change detection).
pub fn build_files(root: &Path, model: &MavenModel) -> Vec<PathBuf> {
    let mut files = Vec::with_capacity(model.projects.len() + model.parent_files.len());
    files.extend(model.projects.iter().map(|p| root.join(&p.pom)));
    // A parent outside the reactor still supplies the cached effective model.
    files.extend(model.parent_files.iter().cloned());
    files
}

/// Projects and their plugins / dependencies from `mvn help:effective-pom` output
/// (`<project>` or `<projects>`), keyed `groupId:artifactId`.
pub fn parse_effective_pom(text: &str) -> Vec<(String, Vec<MavenPlugin>, Vec<MavenDependency>)> {
    parse_effective_pom_in(text, None)
}

/// The same, with the local repository the project actually builds against (a
/// `-Dmaven.repo.local` of the build, say): the plugin goals come from jars there,
/// rather than from the user's default one.
pub fn parse_effective_pom_in(
    text: &str,
    local_repo: Option<&Path>,
) -> Vec<(String, Vec<MavenPlugin>, Vec<MavenDependency>)> {
    read_effective_pom(text, local_repo).0
}

/// Extracts the `<project>` XML of one module (`key` = `groupId:artifactId`) from the effective POM
/// output cached by `help:effective-pom` (a `<projects>` wrapper or a single `<project>` root).
/// Keeps the original XML declaration when present so the result opens as a standalone XML file.
pub fn effective_pom_project(text: &str, key: &str) -> Option<String> {
    let root = xml::parse(text)?;
    let projects: Vec<&Element> =
        if root.name == "projects" { root.children_named("project").collect() } else { vec![&root] };
    for p in projects {
        let raw = read_raw(p);
        let group =
            raw.group_id.clone().or(raw.parent.as_ref().map(|parent| parent.group_id.clone())).unwrap_or_default();
        if format!("{group}:{}", raw.artifact_id) == key {
            let xml = text.get(p.start..p.end)?;
            let declaration = text.get(..root.start).unwrap_or("").trim();
            return Some(if declaration.starts_with("<?xml") {
                format!("{declaration}\n{xml}\n")
            } else {
                format!("{xml}\n")
            });
        }
    }
    None
}

type EffectiveProjects = Vec<(String, Vec<MavenPlugin>, Vec<MavenDependency>)>;

/// The same, and whether a project asks for a version Maven looks up again each time (a range,
/// `LATEST` or `RELEASE`) or the output can't be read.
pub(crate) fn read_effective_pom(text: &str, local_repo: Option<&Path>) -> (EffectiveProjects, bool) {
    let Some(root) = xml::parse(text) else { return (Vec::new(), true) };
    let projects: Vec<&Element> =
        if root.name == "projects" { root.children_named("project").collect() } else { vec![&root] };
    let mut floating = projects.is_empty();
    let projects = projects
        .into_iter()
        .map(|p| {
            let raw = read_raw(p);
            let mut versions = raw.deps.iter().chain(&raw.managed).filter_map(|d| d.version.as_deref());
            floating |= versions.any(|v| v.starts_with(['[', '(']) || matches!(v, "LATEST" | "RELEASE"));
            let group = raw.group_id.clone().or(raw.parent.as_ref().map(|pp| pp.group_id.clone())).unwrap_or_default();
            let plugins = raw
                .plugins
                .iter()
                .map(|pl| plugin(&pl.group_id, &pl.artifact_id, pl.version.clone(), &pl.goals, local_repo))
                .collect();
            let deps = raw
                .deps
                .iter()
                .map(|d| MavenDependency {
                    group_id: d.group_id.clone(),
                    artifact_id: d.artifact_id.clone(),
                    version: d.version.clone(),
                    kind: d.kind.clone().unwrap_or_else(|| "jar".into()),
                    classifier: d.classifier.clone(),
                    scope: d.scope.clone().unwrap_or_else(|| "compile".into()),
                    optional: d.optional.as_deref().is_some_and(|v| v.eq_ignore_ascii_case("true")),
                    ..MavenDependency::default()
                })
                .collect();
            (format!("{group}:{}", raw.artifact_id), plugins, deps)
        })
        .collect();
    (projects, floating)
}

/// `g:a:type[:classifier]:version[:scope]` from a `dependency:tree` line, with the
/// `-Dverbose` annotations: `(g:a:jar:1:compile - omitted for conflict with 2)`,
/// `g:a:jar:1:compile (version managed from 0.9)`, `(optional)`.
fn parse_coords(s: &str) -> Option<MavenDependency> {
    let s = s.trim();
    let (s, wrapped) = match s.strip_prefix('(').and_then(|r| r.strip_suffix(')')) {
        Some(inner) => (inner, true),
        None => (s, false),
    };
    let (coords, notes) = s.split_once(' ').unwrap_or((s, ""));
    let parts: Vec<&str> = coords.split(':').collect();
    let (g, a, t, c, v, scope) = match parts.as_slice() {
        [g, a, t, v] => (g, a, t, None, v, None),
        [g, a, t, v, s] => (g, a, t, None, v, Some(*s)),
        [g, a, t, c, v, s] => (g, a, t, Some(*c), v, Some(*s)),
        _ => return None,
    };
    let mut dep = MavenDependency {
        group_id: (*g).to_owned(),
        artifact_id: (*a).to_owned(),
        version: Some((*v).to_owned()),
        kind: (*t).to_owned(),
        classifier: c.map(|c| (*c).to_owned()),
        scope: scope.unwrap_or("compile").to_owned(),
        ..MavenDependency::default()
    };
    let notes = notes.replace(['(', ')'], ";").replace(" - ", ";");
    for note in notes.split(';').map(|n| n.trim().trim_start_matches("- ").trim()) {
        if note == "optional" {
            dep.optional = true;
        } else if let Some(winner) = note.strip_prefix("omitted for conflict with ") {
            dep.omitted = Some(Omission::Conflict);
            dep.conflict_with = Some(winner.trim().to_owned());
        } else if note == "omitted for duplicate" {
            dep.omitted = Some(Omission::Duplicate);
        } else if note == "omitted for cycle" {
            dep.omitted = Some(Omission::Cycle);
        } else if let Some(from) = note.strip_prefix("version managed from ") {
            dep.managed_from = Some(from.trim().to_owned());
        }
    }
    // A parenthesised line is always an omitted occurrence, even with an unknown reason.
    if wrapped && dep.omitted.is_none() {
        dep.omitted = Some(Omission::Duplicate);
    }
    Some(dep)
}

fn insert_at(list: &mut Vec<MavenDependency>, depth: usize, dep: MavenDependency) {
    if depth == 0 {
        list.push(dep);
        return;
    }
    match list.last_mut() {
        Some(last) => insert_at(&mut last.children, depth - 1, dep),
        None => list.push(dep),
    }
}

/// Maven's standard and extended tokens take three columns per level, even when a glyph
/// takes several bytes. In whitespace mode the branch marker is three more spaces.
fn tree_entry(body: &str) -> Option<(usize, &str)> {
    let mut rest = body;
    let mut depth = 0;
    while let Some(next) = ["|  ", "│  ", "   "].into_iter().find_map(|token| rest.strip_prefix(token)) {
        rest = next;
        depth += 1;
    }
    if let Some(coords) = ["+- ", "\\- ", "├─ ", "└─ "].into_iter().find_map(|token| rest.strip_prefix(token)) {
        return Some((depth, coords));
    }
    (depth > 0 && body.trim_start_matches(' ') == rest).then(|| (depth - 1, rest))
}

/// Dependency trees from `mvn dependency:tree` console output, keyed `groupId:artifactId`
/// of the module; each value is the module's direct dependencies with their transitive ones.
pub fn parse_dependency_tree(output: &str) -> Vec<(String, Vec<MavenDependency>)> {
    let mut out: Vec<(String, Vec<MavenDependency>)> = Vec::new();
    let mut current: Option<usize> = None;
    let mut expect_root = false;
    for line in output.lines() {
        let line = line.trim_end();
        let body = line.strip_prefix("[INFO] ").or_else(|| line.strip_prefix("[INFO]"));
        let Some(body) = body else {
            current = None;
            continue;
        };
        if body.starts_with("--- ") && body.contains(":tree ") {
            expect_root = true;
            current = None;
            continue;
        }
        if expect_root {
            // The module's own coordinates; Maven may log other lines first ("Loaded … prefixes").
            if let Some(root) = parse_coords(body).filter(|_| !body.contains(' ')) {
                expect_root = false;
                out.push((format!("{}:{}", root.group_id, root.artifact_id), Vec::new()));
                current = Some(out.len() - 1);
            } else if body.starts_with("---") || body.starts_with("BUILD") {
                expect_root = false;
            }
            continue;
        }
        let Some(idx) = current else { continue };
        let Some((depth, coords)) = tree_entry(body) else {
            current = None;
            continue;
        };
        if let Some(dep) = parse_coords(coords) {
            insert_at(&mut out[idx].1, depth, dep);
        }
    }
    out
}

// ---------------------------------------------------------------- goto declaration

/// What a go-to-declaration in a POM found, and where.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PomGoto {
    /// Absolute path of the file with the declaration: the POM itself, or a parent
    /// POM of the local repository when the definition is inherited from one.
    pub path: PathBuf,
    pub range: Range,
    /// What was found.
    pub kind: PomGotoKind,
    /// The declaration as named for the user (`example.version`, `com.example:example-lib`).
    pub label: String,
}

/// The kind of declaration a POM go-to-declaration found.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PomGotoKind {
    /// A `<properties>` entry of the POM or one of its parents.
    Property,
    /// A `<dependencyManagement>` entry providing the dependency's version.
    ManagedDependency,
    /// A `<pluginManagement>` entry providing the plugin's version.
    ManagedPlugin,
    /// The POM of the artifact itself: a project module's, else the local repository's.
    ArtifactPom,
}

/// A dependency or plugin whose version comes from a management declaration.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PomManagedDeclaration {
    /// 0-based line of the `<dependency>` or `<plugin>` declaration.
    pub line: u32,
    /// The interpolated version the management entry provides, when it has one.
    pub version: Option<String>,
    /// The management entry, possibly in a parent POM or an imported BOM.
    pub target: PomGoto,
}

/// A `<dependency>` element whose Maven management key (`groupId:artifactId:type[:classifier]`)
/// appears more than once in the same `<dependencies>` block.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PomDuplicateDependency {
    /// Range of the opening `<dependency>` tag (underlined by the diagnostic).
    pub open_tag: Range,
    /// Range of the whole `<dependency>...</dependency>` element (deleted by the quick fix).
    pub element: Range,
    /// Human-readable Maven coordinate (`groupId:artifactId[:type][:classifier]`).
    pub coordinate: String,
    /// Up to `MAX_DUPLICATE_OTHER_LINES` 1-based line numbers of other duplicate declarations
    /// in the same `<dependencies>` block.
    pub other_lines: Vec<u32>,
    /// Number of additional distinct duplicate line numbers omitted beyond `other_lines`.
    pub extra_other_lines: u32,
}

/// Resolution settings shared by POM navigation and managed-version gutters.
#[derive(Clone, Debug, Default)]
pub struct PomNavigationOptions {
    pub local_repo: Option<PathBuf>,
    /// `-P` choices that decide which profile's management and properties apply.
    pub profiles: Vec<String>,
    /// Full version of the JDK running Maven, used to evaluate `<activation><jdk>`.
    pub jdk_version: Option<String>,
}

impl PomNavigationOptions {
    fn resolver(&self) -> Resolver {
        let activation =
            ProfileActivation { profiles: self.profiles.clone(), choices: Vec::new(), jdk: self.jdk_version.clone() };
        Resolver::new(self.local_repo.clone(), activation)
    }
}

/// A Maven project of the workspace, for going to a dependency on it.
#[derive(Clone, Debug)]
pub struct ModulePom {
    pub group_id: String,
    pub artifact_id: String,
    pub version: String,
    pub pom: PathBuf,
}

/// The coordinates that select a `<dependencyManagement>` entry. Type and
/// classifier participate because Maven can manage the same artifact in several
/// classifier-specific variants (the common `jdk8` / `jdk21` setup).
#[derive(Clone, Debug, PartialEq, Eq)]
struct DependencyKey {
    group_id: String,
    artifact_id: String,
    kind: String,
    classifier: String,
}

impl DependencyKey {
    fn label(&self) -> String {
        format!("{}:{}", self.group_id, self.artifact_id)
    }
}

/// A management declaration plus the version it supplies, used to resolve the
/// artifact POM for dependencies that omit `<version>`.
struct ManagedDeclaration {
    target: PomGoto,
    version: Option<String>,
}

/// Byte offset of `pos` (0-based line / UTF-16 column), clamped to `text`.
fn offset_at(text: &str, pos: Pos) -> usize {
    let (mut line_seen, mut at) = (0usize, 0usize);
    if pos.line > 0 {
        for (i, b) in text.bytes().enumerate() {
            if b == b'\n' {
                line_seen += 1;
                if line_seen == pos.line as usize {
                    at = i + 1;
                    break;
                }
            }
        }
        if line_seen < pos.line as usize {
            return text.len();
        }
    }
    let line_end = text[at..].find('\n').map_or(text.len(), |i| at + i);
    let (mut col, mut byte) = (0u32, at);
    for c in text[at..line_end].chars() {
        let width = c.len_utf16() as u32;
        if col + width > pos.col {
            break;
        }
        col += width;
        byte += c.len_utf8();
    }
    byte
}

/// 0-based line / UTF-16 column of byte offset `at`.
fn pos_at(text: &str, at: usize) -> Pos {
    let before = &text[..at];
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    Pos::new(before.matches('\n').count() as u32, before[line_start..].encode_utf16().count() as u32)
}

/// The `${property}` reference covering byte offset `at`: its name and the span of
/// the whole reference. `None` when `at` is outside one (a closing `${…}` before it
/// ends the search: references do not nest).
fn property_ref_at(text: &str, at: usize) -> Option<(&str, usize, usize)> {
    // `at` may sit on the `$` itself.
    let open = text[..at].rfind("${").or_else(|| text[at..].starts_with("${").then_some(at))?;
    let close = open + 2 + text[open + 2..].find('}')?;
    (close >= at).then(|| (text[open + 2..close].trim(), open, close + 1))
}

/// The elements containing `at`, from the root down to the innermost one.
pub(crate) fn element_path(root: &Element, at: usize) -> Vec<&Element> {
    let mut path = vec![root];
    loop {
        let Some(next) = path.last().unwrap().children.iter().find(|c| c.start <= at && at < c.end) else {
            return path;
        };
        path.push(next);
    }
}

/// The `<groupId>` / `<artifactId>` of a dependency or plugin element, with the
/// plugin default (`org.apache.maven.plugins`) applied.
fn coordinates(e: &Element, props: &HashMap<String, String>) -> Option<(String, String)> {
    let group = if e.name == "plugin" && e.text_of("groupId").is_none() {
        "org.apache.maven.plugins".to_owned()
    } else {
        interpolate(&e.text_of("groupId")?, props)
    };
    Some((group, interpolate(&e.text_of("artifactId")?, props)))
}

/// The go-to-declaration target at `pos` (0-based line / UTF-16 column) of the POM
/// `text` stored at `path` (the current buffer text when the file is open): a
/// `${property}` reference to the `<properties>` entry that defines it along the
/// parent chain, or a dependency / plugin to the `<dependencyManagement>` /
/// `<pluginManagement>` entry that provides its version (a parent POM, followed into
/// the local repository when it is not in the project), or a `<module>` entry to the
/// module's POM. `None` when there is no resolvable declaration here.
pub fn goto_declaration(text: &str, path: &Path, pos: Pos, local_repo: Option<PathBuf>) -> Option<PomGoto> {
    goto_declaration_with(
        text,
        path,
        pos,
        PomNavigationOptions { local_repo, ..PomNavigationOptions::default() },
        Vec::new,
    )
}

/// The declaration of the property `name` in the pom at `path`, for files it configures
/// outside the pom itself (a YAML resource's `@name@`): the first `<properties>` entry
/// along the parent chain declaring it, `project.*` built-ins included.
pub fn property_declaration(pom: &Path, name: &str, options: &PomNavigationOptions) -> Option<PomGoto> {
    let text = xml::read_text(pom)?;
    property_target(&text, pom, name, options)
}

/// [`goto_declaration`], where a `<parent>` and a dependency or plugin whose version no
/// management entry provides (or a management entry itself) go to the artifact's own
/// POM: the project module among `modules` with its coordinates, else the local
/// repository's POM of its version.
pub fn goto_declaration_in(
    text: &str,
    path: &Path,
    pos: Pos,
    local_repo: Option<PathBuf>,
    modules: impl FnOnce() -> Vec<ModulePom>,
) -> Option<PomGoto> {
    goto_declaration_with(
        text,
        path,
        pos,
        PomNavigationOptions { local_repo, ..PomNavigationOptions::default() },
        modules,
    )
}

/// [`goto_declaration_in`] with the active profiles and Maven runtime JDK that decide
/// profile properties and `<dependencyManagement>` entries.
pub fn goto_declaration_with(
    text: &str,
    path: &Path,
    pos: Pos,
    options: PomNavigationOptions,
    modules: impl FnOnce() -> Vec<ModulePom>,
) -> Option<PomGoto> {
    let root = xml::parse(text).filter(|e| e.name == "project")?;
    let at = offset_at(text, pos);
    if let Some((name, _, _)) = property_ref_at(text, at)
        && !name.is_empty()
    {
        return property_target(text, path, name, &options);
    }

    // The build model is expensive to assemble and most navigation targets do not
    // need it (properties, parent POMs in the local repository, BOM imports), so
    // only read it when a project module can be the answer.
    let module_cache = std::cell::OnceCell::new();
    let mut load_modules = Some(modules);
    let mut module_poms =
        || module_cache.get_or_init(|| load_modules.take().expect("the module loader runs at most once")()).clone();

    let elements = element_path(&root, at);
    if elements.get(1).is_some_and(|e| e.name == "parent") {
        return parent_target(elements[1], path, text, &options, &mut module_poms);
    }
    if let Some(module) = module_entry(&elements) {
        return module_target(module, path, text, &options);
    }
    let e = elements.iter().rev().find(|e| e.name == "dependency" || e.name == "plugin")?;
    if elements.iter().any(|a| a.name == "dependencyManagement" || a.name == "pluginManagement") {
        // A management entry itself describes an artifact (a BOM import, for example),
        // not a declaration whose version is inherited from another management entry.
        return artifact_target(text, path, e, &options, &mut module_poms, false);
    }

    // IDEA's Ctrl/Cmd-click on a coordinate opens the artifact POM. A dependency on a
    // reactor module therefore opens that module even when the root POM also manages
    // its version. If the artifact POM is unavailable, the management entry remains a
    // useful fallback instead of leaving the coordinate without navigation.
    if let Some(found) = artifact_target(text, path, e, &options, &mut module_poms, true) {
        return Some(found);
    }
    // An explicit version wins over dependencyManagement. If its artifact POM is not
    // available, never navigate to a management entry for a different version.
    if e.text_of("version").is_some() {
        return None;
    }
    managed_target(text, path, e, &options, &mut module_poms).map(|m| m.target)
}

/// Where every unversioned direct dependency / plugin gets its version. These are
/// the gutter markers IDEA labels "Navigate to managing dependency"; a declaration
/// with its own `<version>` is intentionally absent because that value wins.
pub fn managed_declarations(
    text: &str,
    path: &Path,
    local_repo: Option<PathBuf>,
    modules: impl FnOnce() -> Vec<ModulePom>,
) -> Vec<PomManagedDeclaration> {
    managed_declarations_with(
        text,
        path,
        PomNavigationOptions { local_repo, ..PomNavigationOptions::default() },
        modules,
    )
}

/// [`managed_declarations`] with active profiles and the Maven runtime JDK.
pub fn managed_declarations_with(
    text: &str,
    path: &Path,
    options: PomNavigationOptions,
    modules: impl FnOnce() -> Vec<ModulePom>,
) -> Vec<PomManagedDeclaration> {
    let Some(root) = xml::parse(text).filter(|e| e.name == "project") else { return Vec::new() };
    let module_cache = std::cell::OnceCell::new();
    let mut load_modules = Some(modules);
    let mut module_poms =
        || module_cache.get_or_init(|| load_modules.take().expect("the module loader runs at most once")()).clone();
    let pom = read_raw(&root);
    let active_profiles = active_profile_ids(&pom, path, pom.packaging(), &options);

    let mut elements = root.list("dependencies", "dependency");
    elements.extend(root.list("build/plugins", "plugin"));
    for profile in root.list("profiles", "profile") {
        if profile.text_of("id").is_some_and(|id| active_profiles.contains(&id)) {
            elements.extend(profile.list("dependencies", "dependency"));
            elements.extend(profile.list("build/plugins", "plugin"));
        }
    }
    elements.retain(|e| e.text_of("version").is_none());

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (e, managed) in elements.iter().zip(managed_targets(text, path, &elements, &options, &mut module_poms)) {
        let Some(managed) = managed else { continue };
        let line = pos_at(text, e.start).line;
        if seen.insert(line) {
            out.push(PomManagedDeclaration { line, version: managed.version, target: managed.target });
        }
    }
    out.sort_by_key(|d| d.line);
    out
}

/// One managed dependency visible to a POM for coordinate completion (from the POM's own
/// `<dependencyManagement>`, active profiles, parent POM chain, or imported BOMs).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManagedCompletionDep {
    pub group_id: String,
    pub artifact_id: String,
    pub dep_type: String,
    pub classifier: Option<String>,
    pub version: Option<String>,
    /// Whether `<dependencyManagement>` declares a `<version>` element (even if its value
    /// references an unresolved `${...}` property); entries managing only `<scope>` or
    /// `<exclusions>` do not satisfy Maven's version requirement.
    pub has_version: bool,
}

/// Inherited properties and managed dependencies visible to a live POM buffer during completion.
#[derive(Clone, Debug, Default)]
pub struct PomCompletionContext {
    pub properties: HashMap<String, String>,
    pub managed: Vec<ManagedCompletionDep>,
    /// Whether the whole parent chain and every imported BOM were read, so an unmanaged version
    /// can be reported as an error instead of a missing-local-artifact false positive.
    pub complete: bool,
}

/// Fingerprint of the sections of a POM that affect [`completion_context`] (`<parent>`,
/// `<groupId>`, `<version>`, `<packaging>`, `<properties>`, `<dependencyManagement>`,
/// `<profiles>`), so edits solely inside `<dependencies>` reuse the resolved BOM/parent context.
pub fn completion_context_stamp(text: &str) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    let Some(root) = xml::parse(text).filter(|e| e.name == "project") else {
        hasher.update(b"invalid");
        return *hasher.finalize().as_bytes();
    };
    for child in &root.children {
        if matches!(
            child.name.as_str(),
            "parent"
                | "groupId"
                | "artifactId"
                | "version"
                | "packaging"
                | "properties"
                | "dependencyManagement"
                | "profiles"
        ) {
            hasher.update(child.name.as_bytes());
            hasher.update(&[0]);
            if let Some(slice) = text.get(child.start..child.end) {
                hasher.update(slice.as_bytes());
            }
            hasher.update(&[0]);
        }
    }
    *hasher.finalize().as_bytes()
}

/// Interpolates one `<dependencyManagement>` entry for completion, returning `None` when
/// `<groupId>`, `<artifactId>`, `<type>`, or `<classifier>` is unresolved so entries like
/// `<classifier>${os.detected.classifier}</classifier>` never collapse to unclassified `jar`.
fn resolve_managed_completion_dep(dep: &RawDep, properties: &HashMap<String, String>) -> Option<ManagedCompletionDep> {
    let group_id = interpolate(dep.group_id.trim(), properties);
    let artifact_id = interpolate(dep.artifact_id.trim(), properties);
    if group_id.is_empty() || artifact_id.is_empty() || group_id.contains("${") || artifact_id.contains("${") {
        return None;
    }
    let dep_type = match dep.kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let resolved = interpolate(raw, properties);
            if resolved.is_empty() || resolved.contains("${") {
                return None;
            }
            resolved
        }
        None => "jar".to_owned(),
    };
    let classifier = match dep.classifier.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let resolved = interpolate(raw, properties);
            if resolved.is_empty() || resolved.contains("${") {
                return None;
            }
            Some(resolved)
        }
        None => None,
    };
    let has_version = dep.version.as_deref().is_some_and(|v| !v.trim().is_empty());
    let version = dep
        .version
        .as_deref()
        .map(|v| interpolate(v.trim(), properties))
        .filter(|v| !v.is_empty() && !v.contains("${"));
    Some(ManagedCompletionDep { group_id, artifact_id, dep_type, classifier, version, has_version })
}

impl Resolver {
    fn effective_properties(&mut self, path: &Path, project_dir: &Path, packaging: &str) -> HashMap<String, String> {
        let Some(pom) = self.pom(path) else {
            return HashMap::new();
        };
        let (group_id, version, props) = self.inherited_properties(path, project_dir, packaging, 0);
        let dir = path.parent().unwrap_or(Path::new(""));
        self.properties_for(&pom, &Inherited { group_id, version, properties: props, ..Inherited::default() }, dir)
    }

    /// Collects managed dependencies in Maven precedence order (child own > child active profiles >
    /// child imported BOMs > parent own > parent imported BOMs; first declaration wins per key).
    #[allow(clippy::too_many_arguments)]
    fn collect_managed_completion(
        &mut self,
        start: &Path,
        project_dir: &Path,
        packaging: &str,
        props: &HashMap<String, String>,
        depth: usize,
        visited_boms: &mut HashSet<PathBuf>,
        seen: &mut HashSet<(String, String, String, Option<String>)>,
        out: &mut Vec<ManagedCompletionDep>,
        complete: &mut bool,
    ) {
        let mut current = Some(start.to_path_buf());
        let mut parent_hops = 0usize;
        let mut visited_chain = HashSet::new();
        while let Some(path) = current.take() {
            if parent_hops >= MAX_PARENT_DEPTH || !visited_chain.insert(path.clone()) {
                *complete = false;
                break;
            }
            parent_hops += 1;
            let Some(pom) = self.pom(&path) else {
                *complete = false;
                break;
            };
            let (on, _) = self.selection(&pom, project_dir, packaging);
            let active: Vec<&RawProfile> = pom.profiles.iter().zip(on).filter_map(|(p, on)| on.then_some(p)).collect();

            let is_import = |d: &RawDep| d.scope.as_deref().is_some_and(|s| interpolate(s.trim(), props) == "import");
            let mut record = |d: &RawDep| {
                if let Some(item) = resolve_managed_completion_dep(d, props) {
                    let key = (
                        item.group_id.clone(),
                        item.artifact_id.clone(),
                        item.dep_type.clone(),
                        item.classifier.clone(),
                    );
                    if seen.insert(key) {
                        out.push(item);
                    }
                }
            };

            // 1. Own `<dependencyManagement>` non-import entries (active profiles override base POM).
            for profile in active.iter().rev() {
                for dep in &profile.managed {
                    if !is_import(dep) {
                        record(dep);
                    }
                }
            }
            for dep in &pom.managed {
                if !is_import(dep) {
                    record(dep);
                }
            }

            // 2. Imported BOMs at this POM level (interpolated with each BOM's own properties).
            for dep in active.iter().rev().flat_map(|p| p.managed.iter()).chain(pom.managed.iter()) {
                if !is_import(dep) {
                    continue;
                }
                if depth >= MAX_PARENT_DEPTH {
                    *complete = false;
                    continue;
                }
                let g = interpolate(dep.group_id.trim(), props);
                let a = interpolate(dep.artifact_id.trim(), props);
                let v = interpolate(dep.version.as_deref().unwrap_or_default().trim(), props);
                let Some(bom) = self.repo_pom(&g, &a, &v) else {
                    *complete = false;
                    continue;
                };
                let canon = ide_core::canonicalize(&bom).unwrap_or_else(|_| bom.clone());
                if !visited_boms.insert(canon) {
                    continue;
                }
                let bom_dir = bom.parent().unwrap_or(Path::new("")).to_path_buf();
                let Some(bom_packaging) = self.pom_ref(&bom).map(|p| p.packaging().to_owned()) else {
                    *complete = false;
                    continue;
                };
                let bom_props = self.effective_properties(&bom, &bom_dir, &bom_packaging);
                self.collect_managed_completion(
                    &bom,
                    &bom_dir,
                    &bom_packaging,
                    &bom_props,
                    depth + 1,
                    visited_boms,
                    seen,
                    out,
                    complete,
                );
            }

            // 3. Continue up to parent POM.
            let dir = path.parent().unwrap_or(Path::new("")).to_path_buf();
            match pom.parent.as_ref() {
                Some(parent) => match self.parent_path(&dir, parent) {
                    Some(p) => current = Some(p),
                    None => {
                        *complete = false;
                        break;
                    }
                },
                None => current = None,
            }
        }
    }
}

/// Resolves inherited properties and `<dependencyManagement>` entries (including parent POMs,
/// active profiles, and imported BOMs from the local repository) for the live POM `text` at `path`.
pub fn completion_context(text: &str, path: &Path, options: PomNavigationOptions) -> PomCompletionContext {
    let Some(pom) = parse_pom(text) else {
        return PomCompletionContext::default();
    };
    let canonical = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut resolver = options.resolver();
    resolver.poms.insert(path.to_path_buf(), Some(pom.clone()));
    if canonical != path {
        resolver.poms.insert(canonical.clone(), Some(pom.clone()));
    }
    let dir = canonical.parent().unwrap_or(Path::new("")).to_path_buf();
    let packaging = pom.packaging().to_owned();
    let properties = resolver.effective_properties(&canonical, &dir, &packaging);
    let mut managed = Vec::new();
    let mut seen = HashSet::new();
    let mut visited_boms = HashSet::new();
    let mut complete = true;
    resolver.collect_managed_completion(
        &canonical,
        &dir,
        &packaging,
        &properties,
        0,
        &mut visited_boms,
        &mut seen,
        &mut managed,
        &mut complete,
    );
    PomCompletionContext { properties, managed, complete }
}

const MAX_DUPLICATE_SCAN_BYTES: usize = 2_000_000;
const MAX_DUPLICATE_OTHER_LINES: usize = 5;

/// Duplicate `<dependency>` declarations in `text` (stored at `path`), scoped independently to
/// each `<dependencies>` block at valid Maven POM schema paths and keyed by Maven's management
/// key (`groupId:artifactId:type[:classifier]`, defaulting `<type>` to `jar`). Returns empty
/// while the XML is incomplete or invalid.
pub fn duplicate_dependencies(text: &str, path: &Path, local_repo: Option<PathBuf>) -> Vec<PomDuplicateDependency> {
    duplicate_dependencies_with(text, path, PomNavigationOptions { local_repo, ..PomNavigationOptions::default() })
}

/// [`duplicate_dependencies`] with active profiles and the Maven runtime JDK.
pub fn duplicate_dependencies_with(
    text: &str,
    path: &Path,
    options: PomNavigationOptions,
) -> Vec<PomDuplicateDependency> {
    if text.len() > MAX_DUPLICATE_SCAN_BYTES || !text.contains("dependency") {
        return Vec::new();
    }
    let Ok(doc) = roxmltree::Document::parse(text) else {
        return Vec::new();
    };
    let root = doc.root_element();
    if root.tag_name().name() != "project" {
        return Vec::new();
    }
    let root_ns = root.tag_name().namespace();
    if !root_ns.is_none_or(|ns| {
        let lower = ns.trim().to_ascii_lowercase();
        lower.starts_with("http://maven.apache.org/pom/") || lower.starts_with("https://maven.apache.org/pom/")
    }) {
        return Vec::new();
    }
    let Some(pom) = parse_pom(text) else {
        return Vec::new();
    };
    let canonical = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut resolver = options.resolver();
    // Seed the current buffer's POM so unsaved edits (and in-memory POMs) win over disk,
    // while parent POMs still resolve via `relativePath` and the local repository.
    resolver.poms.insert(path.to_path_buf(), Some(pom.clone()));
    if canonical != path {
        resolver.poms.insert(canonical.clone(), Some(pom.clone()));
    }
    let dir = canonical.parent().unwrap_or(Path::new(""));
    let (group_id, version, props) = resolver.inherited_properties(&canonical, dir, pom.packaging(), 0);
    let ctx =
        Inherited { group_id: group_id.clone(), version: version.clone(), properties: props, ..Inherited::default() };
    let build_props = |resolver: &Resolver, props: HashMap<String, String>| {
        resolver.properties_for(
            &pom,
            &Inherited {
                group_id: group_id.clone(),
                version: version.clone(),
                properties: props,
                ..Inherited::default()
            },
            dir,
        )
    };
    let base_props = build_props(&resolver, ctx.properties.clone());
    let (active_profiles, _) = resolver.selection(&pom, dir, pom.packaging());
    let (_, maven_config) = resolver.config(dir);

    let lines = LineIndex::new(text);
    let mut out = Vec::new();
    collect_scope_dependencies(root, root_ns, &base_props, text, &lines, &mut out);
    let mut profile_index = 0usize;
    for profiles in child_elements(root, "profiles", root_ns) {
        for profile in child_elements(profiles, "profile", root_ns) {
            let is_active = active_profiles.get(profile_index).copied().unwrap_or(false);
            profile_index += 1;
            let props = if is_active {
                std::borrow::Cow::Borrowed(&base_props)
            } else {
                profile_properties(profile, root_ns, &ctx.properties, &maven_config, &base_props, |merged| {
                    build_props(&resolver, merged)
                })
            };
            collect_scope_dependencies(profile, root_ns, &props, text, &lines, &mut out);
        }
    }
    out.sort_by_key(|d| (d.open_tag.start.line, d.open_tag.start.col));
    out
}

/// A `${property}` reference in a Maven POM with no matching property definition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PomUndefinedProperty {
    /// The property name inside `${...}`.
    pub name: String,
    /// Range of the whole `${...}` reference (underlined by the diagnostic).
    pub range: Range,
}

const MAX_UNDEFINED_SCAN_BYTES: usize = 2_000_000;

/// Undefined `${property}` references in `text` (stored at `path`), resolved through the parent
/// chain, active profiles, `.mvn/maven.config` and Maven's built-in properties. Returns empty while
/// the XML is incomplete or invalid.
pub fn undefined_properties(text: &str, path: &Path, local_repo: Option<PathBuf>) -> Vec<PomUndefinedProperty> {
    undefined_properties_with(text, path, PomNavigationOptions { local_repo, ..PomNavigationOptions::default() })
}

/// [`undefined_properties`] with active profiles and the Maven runtime JDK.
pub fn undefined_properties_with(text: &str, path: &Path, options: PomNavigationOptions) -> Vec<PomUndefinedProperty> {
    if text.len() > MAX_UNDEFINED_SCAN_BYTES || !text.contains("${") {
        return Vec::new();
    }
    let Ok(doc) = roxmltree::Document::parse(text) else {
        return Vec::new();
    };
    let root = doc.root_element();
    if root.tag_name().name() != "project" {
        return Vec::new();
    }
    let root_ns = root.tag_name().namespace();
    if !root_ns.is_none_or(|ns| {
        let lower = ns.trim().to_ascii_lowercase();
        lower.starts_with("http://maven.apache.org/pom/") || lower.starts_with("https://maven.apache.org/pom/")
    }) {
        return Vec::new();
    }
    let Some(pom) = parse_pom(text) else {
        return Vec::new();
    };
    let canonical = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut resolver = options.resolver();
    // Seed the current buffer's POM so unsaved edits (and in-memory POMs) win over disk.
    resolver.poms.insert(path.to_path_buf(), Some(pom.clone()));
    if canonical != path {
        resolver.poms.insert(canonical.clone(), Some(pom.clone()));
    }
    let dir = canonical.parent().unwrap_or(Path::new(""));
    let mut known: HashSet<String> =
        resolver.effective_properties(&canonical, dir, pom.packaging()).into_keys().collect();
    // Properties declared in an inactive profile are still the user's definitions; do not flag
    // references to them just because that profile is not active right now.
    collect_declared_property_names(root, root_ns, &mut known);

    // Plugins such as git-commit-id, os-maven-plugin and buildnumber-maven-plugin define
    // properties at build time that no `<properties>` entry declares; don't guess their names.
    // An unread parent may declare any of them.
    if uses_property_defining_plugin(root, root_ns)
        || has_core_extensions(dir)
        || !resolver.parents_are(&canonical, |root, ns| !uses_property_defining_plugin(root, ns))
    {
        return Vec::new();
    }

    let lines = LineIndex::new(text);
    let mut out = Vec::new();
    scan_undefined_references(root, root_ns, text, &known, &lines, &mut out);
    out.sort_by_key(|p| (p.range.start.line, p.range.start.col));
    out.dedup_by(|a, b| a.range == b.range);
    out
}

impl Resolver {
    /// Whether every POM of the parent chain of `path` was read and `holds` for each of them.
    fn parents_are(&mut self, path: &Path, holds: impl Fn(roxmltree::Node<'_, '_>, Option<&str>) -> bool) -> bool {
        let mut current = path.to_path_buf();
        for _ in 0..MAX_PARENT_DEPTH {
            let Some(pom) = self.pom(&current) else { return false };
            let Some(parent) = pom.parent.as_ref() else { return true };
            let dir = current.parent().unwrap_or(Path::new("")).to_path_buf();
            let Some(next) = self.parent_path(&dir, parent) else { return false };
            let Some(text) = xml::read_text(&next) else { return false };
            let Ok(doc) = roxmltree::Document::parse(&text) else { return false };
            let root = doc.root_element();
            if !holds(root, root.tag_name().namespace()) {
                return false;
            }
            current = next;
        }
        false
    }
}

/// Whether `.mvn/extensions.xml` of the build around `dir` loads extensions, which can define
/// properties and packagings.
fn has_core_extensions(dir: &Path) -> bool {
    dir.ancestors().find(|d| d.join(".mvn").is_dir()).is_some_and(|d| d.join(".mvn/extensions.xml").is_file())
}

/// Whether the POM uses a model after 4.0.0, where Maven infers a parent's coordinates and the
/// versions of the build's own modules.
fn infers_coordinates(root: roxmltree::Node<'_, '_>, ns: Option<&str>) -> bool {
    match child_value(root, "modelVersion", ns) {
        Some(version) => version != "4.0.0",
        None => ns.is_some_and(|ns| !ns.trim().ends_with("4.0.0")),
    }
}

/// Plugins that define `${...}` properties at build time (e.g. `git.dirty`,
/// `os.detected.classifier`, `buildNumber`). Their names aren't knowable from the POM.
const PROPERTY_DEFINING_PLUGINS: &[&str] = &[
    "git-commit-id-plugin",
    "git-commit-id-maven-plugin",
    "maven-git-commit-id-plugin",
    "os-maven-plugin",
    "build-helper-maven-plugin",
    "buildnumber-maven-plugin",
    "maven-buildnumber-plugin",
    "maven-antrun-plugin",
    "jgitver-maven-plugin",
    "maven-release-plugin",
    "templating-maven-plugin",
];

fn uses_property_defining_plugin(node: roxmltree::Node<'_, '_>, ns: Option<&str>) -> bool {
    for plugin in descendants_named(node, "plugin", ns) {
        if let Some(artifact) = child_value(plugin, "artifactId", ns)
            && PROPERTY_DEFINING_PLUGINS.contains(&artifact.as_str())
        {
            return true;
        }
    }
    false
}

/// Prefixes Maven supplies without a `<properties>` entry (`env.*`, `settings.*`, `project.*`,
/// `${pom.*}` aliases and `maven.build.timestamp`), plus the standard Java system properties
/// Maven exposes to interpolation (`os.name`, `user.home`, `java.home`, `java.version`, ...).
fn is_builtin_property(name: &str) -> bool {
    name == "basedir"
        || ["env.", "settings.", "pom.", "project.", "maven."].iter().any(|p| name.starts_with(p))
        || JAVA_SYSTEM_PROPERTIES.contains(&name)
}

const JAVA_SYSTEM_PROPERTIES: &[&str] = &[
    "java.version",
    "java.version.date",
    "java.vendor",
    "java.vendor.url",
    "java.home",
    "java.runtime.name",
    "java.runtime.version",
    "java.vm.specification.version",
    "java.vm.specification.vendor",
    "java.vm.specification.name",
    "java.vm.version",
    "java.vm.vendor",
    "java.vm.name",
    "java.specification.version",
    "java.specification.vendor",
    "java.specification.name",
    "java.class.version",
    "java.class.path",
    "java.library.path",
    "java.io.tmpdir",
    "java.compiler",
    "java.ext.dirs",
    "os.name",
    "os.arch",
    "os.version",
    "file.encoding",
    "file.separator",
    "path.separator",
    "line.separator",
    "user.language",
    "user.name",
    "user.home",
    "user.dir",
];

fn valid_property_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn collect_declared_property_names(node: roxmltree::Node<'_, '_>, ns: Option<&str>, out: &mut HashSet<String>) {
    if node.is_element() && node.tag_name().name() == "properties" && node.tag_name().namespace() == ns {
        for prop in node.children().filter(|n| n.is_element() && n.tag_name().namespace() == ns) {
            out.insert(prop.tag_name().name().to_owned());
        }
    }
    for child in node.children() {
        collect_declared_property_names(child, ns, out);
    }
}

fn scan_undefined_references(
    node: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    known: &HashSet<String>,
    lines: &LineIndex,
    out: &mut Vec<PomUndefinedProperty>,
) {
    if node.is_element() && node.tag_name().name() == "configuration" && node.tag_name().namespace() == ns {
        return;
    }
    if node.is_text() {
        let span = node.range();
        if let Some(value) = text.get(span.start..span.end) {
            let mut rest = value;
            let mut offset = span.start;
            while let Some(i) = rest.find("${") {
                let tail = &rest[i + 2..];
                let Some(end) = tail.find('}') else { break };
                let name = &tail[..end];
                let from = offset + i;
                let to = from + 2 + end + 1;
                if valid_property_name(name) && !known.contains(name) && !is_builtin_property(name) {
                    out.push(PomUndefinedProperty {
                        name: name.to_owned(),
                        range: Range::new(lines.pos(text, from), lines.pos(text, to)),
                    });
                }
                rest = &tail[end + 1..];
                offset = to;
            }
        }
    }
    for child in node.children() {
        scan_undefined_references(child, ns, text, known, lines, out);
    }
}

/// Categories of built-in Maven POM model inspections.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PomModelProblemKind {
    /// A required `<groupId>`, `<artifactId>` or `<version>` child is missing or empty.
    MissingCoordinate,
    /// A `<dependency>` has no `<version>` and no `<dependencyManagement>` entry supplies one.
    MissingVersion,
    /// An invalid `<scope>`, `<packaging>` or `<optional>` value.
    InvalidValue,
    /// Duplicate `<property>`, `<plugin>`, `<profile>` or `<repository>` definition.
    DuplicateDefinition,
    /// An element the Maven model schema (`maven-4.0.0.xsd`) does not allow in its context,
    /// usually a typo. `value` is the closest known sibling when one is close enough.
    UnknownElement,
}

/// One built-in POM model problem, with ranges for both the diagnostic and any removal fix.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PomModelProblem {
    pub kind: PomModelProblemKind,
    /// Range to underline (the element or child value at fault).
    pub range: Range,
    /// Whole element range of a duplicate that repeats the first declaration exactly, so that
    /// removing it changes nothing.
    pub element: Option<Range>,
    /// Meaning depends on `kind`: missing child name, dependency coordinates, invalid element name,
    /// or duplicate kind.
    pub detail: String,
    /// The offending or duplicated value (`InvalidValue` / `DuplicateDefinition`), or the
    /// closest known sibling offered as a fix (`UnknownElement`).
    pub value: Option<String>,
    /// Parent element name for `MissingCoordinate` (`dependency`, `parent`, `plugin`).
    pub container: Option<String>,
    /// 1-based line of the first declaration (`DuplicateDefinition`).
    pub first_line: Option<u32>,
    /// Insertion point before the closing tag (`MissingCoordinate` / `MissingVersion`); none when
    /// the element is there but empty.
    pub insert_at: Option<Pos>,
}

const MAX_MODEL_SCAN_BYTES: usize = 2_000_000;

const VALID_SCOPES: &[&str] = &["compile", "provided", "runtime", "test", "system", "import"];
const VALID_MODEL_VERSIONS: &[&str] = &["4.0.0", "4.1.0", "4.2.0"];
const VALID_PACKAGINGS: &[&str] = &[
    "pom",
    "jar",
    "maven-plugin",
    "ejb",
    "war",
    "ear",
    "rar",
    "test-jar",
    "maven-archetype",
    "bundle",
    "eclipse-plugin",
    "eclipse-test-plugin",
    "bom",
];

/// Built-in Maven model inspections on `text` (stored at `path`): required coordinates,
/// unmanaged versions, invalid scope/packaging, duplicate definitions and unknown elements.
/// Returns empty while the XML is incomplete or invalid.
pub fn pom_model_problems(text: &str, path: &Path, local_repo: Option<PathBuf>) -> Vec<PomModelProblem> {
    pom_model_problems_with(text, path, PomNavigationOptions { local_repo, ..PomNavigationOptions::default() })
}

/// [`pom_model_problems`] with active profiles and the Maven runtime JDK.
pub fn pom_model_problems_with(text: &str, path: &Path, options: PomNavigationOptions) -> Vec<PomModelProblem> {
    if text.len() > MAX_MODEL_SCAN_BYTES || !text.contains("<project") {
        return Vec::new();
    }
    let Ok(doc) = roxmltree::Document::parse(text) else {
        return Vec::new();
    };
    let root = doc.root_element();
    if root.tag_name().name() != "project" {
        return Vec::new();
    }
    let root_ns = root.tag_name().namespace();
    if !root_ns.is_none_or(|ns| {
        let lower = ns.trim().to_ascii_lowercase();
        lower.starts_with("http://maven.apache.org/pom/") || lower.starts_with("https://maven.apache.org/pom/")
    }) {
        return Vec::new();
    }
    let lines = LineIndex::new(text);
    let mut out = Vec::new();
    let inferred = infers_coordinates(root, root_ns);
    check_model_structure(root, root_ns, text, &lines, &mut out);
    if !inferred {
        check_parent_coordinates(root, root_ns, text, &lines, &mut out);
    }
    // Build extensions introduce their own packagings (`hpi`, `nar`, `aar`, `content-package`, ...),
    // so an unknown packaging is only suspicious when the whole build is known to have none.
    if out.iter().any(is_packaging_problem) {
        let canonical = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let mut resolver = options.resolver();
        resolver.poms.insert(canonical.clone(), parse_pom(text));
        if uses_build_extensions(root, root_ns)
            || has_core_extensions(canonical.parent().unwrap_or(Path::new("")))
            || !resolver.parents_are(&canonical, |root, ns| !uses_build_extensions(root, ns))
        {
            out.retain(|p| !is_packaging_problem(p));
        }
    }
    check_unknown_elements(root, root_ns, text, &lines, &mut out);
    let mut context = completion_context(text, path, options);
    context.complete &= !inferred;
    check_dependency_blocks(root, root_ns, text, &lines, &context, &mut out);
    out.sort_by_key(|p| (p.range.start.line, p.range.start.col, p.kind as u8, p.detail.clone()));
    out.dedup_by(|a, b| a.range == b.range && a.kind == b.kind && a.detail == b.detail);
    out
}

fn is_packaging_problem(p: &PomModelProblem) -> bool {
    p.kind == PomModelProblemKind::InvalidValue && p.detail == "packaging"
}

fn node_range(node: roxmltree::Node<'_, '_>, text: &str, lines: &LineIndex) -> Range {
    let r = node.range();
    Range::new(lines.pos(text, r.start), lines.pos(text, r.end))
}

fn open_tag_range(node: roxmltree::Node<'_, '_>, text: &str, lines: &LineIndex) -> Range {
    let r = node.range();
    let end = opening_tag_end(text, r.start, r.end).min(r.end);
    Range::new(lines.pos(text, r.start), lines.pos(text, end))
}

fn close_tag_pos(node: roxmltree::Node<'_, '_>, text: &str, lines: &LineIndex) -> Pos {
    let r = node.range();
    let end = r.end.min(text.len());
    let at = text.get(r.start..end).and_then(|s| s.rfind("</")).map(|i| r.start + i).unwrap_or(end);
    lines.pos(text, at)
}

fn line_of(node: roxmltree::Node<'_, '_>, text: &str, lines: &LineIndex) -> u32 {
    lines.pos(text, node.range().start).line + 1
}

fn node_text_trimmed(node: roxmltree::Node<'_, '_>) -> String {
    node_text(node).trim().to_owned()
}

fn child_value(node: roxmltree::Node<'_, '_>, name: &str, ns: Option<&str>) -> Option<String> {
    let value = child_elements(node, name, ns).next().map(node_text_trimmed)?;
    (!value.is_empty()).then_some(value)
}

fn model_problem(kind: PomModelProblemKind, range: Range, detail: impl Into<String>) -> PomModelProblem {
    PomModelProblem {
        kind,
        range,
        element: None,
        detail: detail.into(),
        value: None,
        container: None,
        first_line: None,
        insert_at: None,
    }
}

fn check_model_structure(
    root: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomModelProblem>,
) {
    if let Some(model_version) = direct_child(root, "modelVersion", ns) {
        let value = node_text_trimmed(model_version);
        if !value.is_empty() && !value.contains("${") && !VALID_MODEL_VERSIONS.contains(&value.as_str()) {
            let mut problem = model_problem(
                PomModelProblemKind::InvalidValue,
                node_range(model_version, text, lines),
                "modelVersion",
            );
            problem.value = Some(value);
            out.push(problem);
        }
    }
    if let Some(packaging) = direct_child(root, "packaging", ns) {
        let value = node_text_trimmed(packaging);
        if !value.is_empty() && !value.contains("${") && !VALID_PACKAGINGS.contains(&value.as_str()) {
            let mut problem =
                model_problem(PomModelProblemKind::InvalidValue, node_range(packaging, text, lines), "packaging");
            problem.value = Some(value);
            out.push(problem);
        }
    }
    check_duplicate_properties(root, ns, text, lines, out);
    check_duplicate_named_children(root, "profiles", "profile", "id", ns, text, lines, out);
    check_duplicate_named_children(root, "repositories", "repository", "id", ns, text, lines, out);
    check_duplicate_named_children(root, "pluginRepositories", "pluginRepository", "id", ns, text, lines, out);
    check_duplicate_plugins(root, ns, text, lines, out);
}

/// Whether any `<build><extensions><extension>`, `<plugin><extensions>true</extensions>`
/// or `<build><extensions>` entry is present, which can define arbitrary packaging types.
fn uses_build_extensions(node: roxmltree::Node<'_, '_>, ns: Option<&str>) -> bool {
    if node.is_element() && node.tag_name().namespace() == ns {
        match node.tag_name().name() {
            "extensions" if child_elements(node, "extension", ns).next().is_some() => return true,
            "plugin" if child_value(node, "extensions", ns).is_some_and(|v| v.eq_ignore_ascii_case("true")) => {
                return true;
            }
            "build" if direct_child(node, "extensions", ns).is_some() => return true,
            _ => {}
        }
    }
    node.children().any(|child| uses_build_extensions(child, ns))
}

/// Elements the Maven model schema does not allow in their context, usually typos like
/// `<dependancy>`, with the closest known sibling as `value`. Free-form contexts
/// (`properties`, `configuration`) and foreign namespaces are left alone; an unknown
/// element is not descended into, so one typo does not cascade onto its children.
fn check_unknown_elements(
    node: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomModelProblem>,
) {
    if schema::is_free_form(node.tag_name().name()) {
        return;
    }
    let allowed = schema::allowed_children(node.tag_name().name());
    // No vocabulary for this element: skip the whole subtree rather than flagging its children.
    if allowed.is_empty() {
        return;
    }
    for child in node.children().filter(|n| n.is_element() && n.tag_name().namespace() == ns) {
        let name = child.tag_name().name();
        if schema::is_free_form(name) || allowed.contains(&name) {
            check_unknown_elements(child, ns, text, lines, out);
            continue;
        }
        let mut problem = model_problem(PomModelProblemKind::UnknownElement, node_range(child, text, lines), name);
        problem.container = Some(node.tag_name().name().to_owned());
        problem.value = schema::suggest(name, allowed).map(str::to_owned);
        out.push(problem);
    }
}

fn check_parent_coordinates(
    root: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomModelProblem>,
) {
    let Some(parent) = direct_child(root, "parent", ns) else { return };
    let insert_at = close_tag_pos(parent, text, lines);
    let dep_range = open_tag_range(parent, text, lines);
    for required in ["groupId", "artifactId", "version"] {
        let (range, insert) = match direct_child(parent, required, ns) {
            None => (dep_range, Some(insert_at)),
            Some(e) if node_text_trimmed(e).is_empty() => (node_range(e, text, lines), None),
            _ => continue,
        };
        let mut problem = model_problem(PomModelProblemKind::MissingCoordinate, range, required);
        problem.container = Some("parent".to_owned());
        problem.insert_at = insert;
        out.push(problem);
    }
}

fn direct_child<'a, 'input>(
    node: roxmltree::Node<'a, 'input>,
    name: &'a str,
    ns: Option<&'a str>,
) -> Option<roxmltree::Node<'a, 'input>> {
    child_elements(node, name, ns).next()
}

/// Walks every `<container>` element in the POM and reports repeated child `<item>` elements
/// with the same `<key>` child.
#[allow(clippy::too_many_arguments)]
fn check_duplicate_named_children(
    node: roxmltree::Node<'_, '_>,
    container_name: &str,
    item_name: &str,
    key_name: &str,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomModelProblem>,
) {
    if node.is_element() && node.tag_name().name() == container_name && node.tag_name().namespace() == ns {
        let mut seen: HashMap<String, roxmltree::Node<'_, '_>> = HashMap::new();
        for item in child_elements(node, item_name, ns) {
            let Some(key) = child_value(item, key_name, ns) else { continue };
            if let Some(first) = seen.get(&key).copied() {
                let mut problem = model_problem(
                    PomModelProblemKind::DuplicateDefinition,
                    open_tag_range(item, text, lines),
                    item_name,
                );
                problem.element = (text[first.range()] == text[item.range()]).then(|| node_range(item, text, lines));
                problem.value = Some(key);
                problem.first_line = Some(line_of(first, text, lines));
                out.push(problem);
            } else {
                seen.insert(key, item);
            }
        }
    }
    for child in node.children() {
        check_duplicate_named_children(child, container_name, item_name, key_name, ns, text, lines, out);
    }
}

fn check_duplicate_properties(
    node: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomModelProblem>,
) {
    if node.is_element() && node.tag_name().name() == "properties" && node.tag_name().namespace() == ns {
        let mut seen: HashMap<String, roxmltree::Node<'_, '_>> = HashMap::new();
        for prop in node.children().filter(|n| n.is_element() && n.tag_name().namespace() == ns) {
            let key = prop.tag_name().name().to_owned();
            if let Some(first) = seen.get(&key).copied() {
                let mut problem = model_problem(
                    PomModelProblemKind::DuplicateDefinition,
                    open_tag_range(prop, text, lines),
                    "property",
                );
                problem.element = (text[first.range()] == text[prop.range()]).then(|| node_range(prop, text, lines));
                problem.value = Some(key);
                problem.first_line = Some(line_of(first, text, lines));
                out.push(problem);
            } else {
                seen.insert(key, prop);
            }
        }
    }
    for child in node.children() {
        check_duplicate_properties(child, ns, text, lines, out);
    }
}

fn check_duplicate_plugins(
    node: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomModelProblem>,
) {
    if node.is_element() && node.tag_name().name() == "plugins" && node.tag_name().namespace() == ns {
        let mut seen: HashMap<String, roxmltree::Node<'_, '_>> = HashMap::new();
        for plugin in child_elements(node, "plugin", ns) {
            let group = child_value(plugin, "groupId", ns).unwrap_or_else(|| "org.apache.maven.plugins".to_owned());
            let Some(artifact) = child_value(plugin, "artifactId", ns) else { continue };
            let key = format!("{group}:{artifact}");
            if let Some(first) = seen.get(&key).copied() {
                let mut problem = model_problem(
                    PomModelProblemKind::DuplicateDefinition,
                    open_tag_range(plugin, text, lines),
                    "plugin",
                );
                problem.element =
                    (text[first.range()] == text[plugin.range()]).then(|| node_range(plugin, text, lines));
                problem.value = Some(key);
                problem.first_line = Some(line_of(first, text, lines));
                out.push(problem);
            } else {
                seen.insert(key, plugin);
            }
        }
    }
    for child in node.children() {
        check_duplicate_plugins(child, ns, text, lines, out);
    }
}

fn descendants_named<'a, 'input>(
    node: roxmltree::Node<'a, 'input>,
    name: &'a str,
    ns: Option<&'a str>,
) -> Vec<roxmltree::Node<'a, 'input>> {
    let mut out = Vec::new();
    for child in node.children() {
        if child.is_element() && child.tag_name().name() == name && child.tag_name().namespace() == ns {
            out.push(child);
        }
        out.extend(descendants_named(child, name, ns));
    }
    out
}

fn check_dependency_blocks(
    root: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    context: &PomCompletionContext,
    out: &mut Vec<PomModelProblem>,
) {
    let managed: HashMap<(String, String, String, String), &str> = context
        .managed
        .iter()
        .filter(|d| d.has_version)
        .filter_map(|d| {
            Some((
                (
                    d.group_id.clone(),
                    d.artifact_id.clone(),
                    d.dep_type.clone(),
                    d.classifier.clone().unwrap_or_default(),
                ),
                d.version.as_deref()?,
            ))
        })
        .collect();
    let mut visited = HashSet::new();
    check_dependencies_in(root, ns, text, lines, &managed, context.complete, &mut visited, out);
}

#[allow(clippy::too_many_arguments)]
fn check_dependencies_in(
    node: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    managed: &HashMap<(String, String, String, String), &str>,
    complete: bool,
    visited: &mut HashSet<usize>,
    out: &mut Vec<PomModelProblem>,
) {
    if node.is_element()
        && node.tag_name().name() == "dependencies"
        && node.tag_name().namespace() == ns
        && visited.insert(node.range().start)
    {
        let in_management = node.ancestors().any(|a| a.tag_name().name() == "dependencyManagement");
        for dep in child_elements(node, "dependency", ns) {
            check_one_dependency(dep, ns, text, lines, in_management, managed, complete, out);
        }
    }
    for child in node.children() {
        check_dependencies_in(child, ns, text, lines, managed, complete, visited, out);
    }
}

#[allow(clippy::too_many_arguments)]
fn check_one_dependency(
    dep: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    lines: &LineIndex,
    in_management: bool,
    managed: &HashMap<(String, String, String, String), &str>,
    complete: bool,
    out: &mut Vec<PomModelProblem>,
) {
    let dep_range = open_tag_range(dep, text, lines);
    let insert_at = close_tag_pos(dep, text, lines);
    for required in ["groupId", "artifactId"] {
        match direct_child(dep, required, ns) {
            None => {
                let mut problem = model_problem(PomModelProblemKind::MissingCoordinate, dep_range, required);
                problem.container = Some("dependency".to_owned());
                problem.insert_at = Some(insert_at);
                out.push(problem);
            }
            Some(e) if node_text_trimmed(e).is_empty() => {
                let mut problem =
                    model_problem(PomModelProblemKind::MissingCoordinate, node_range(e, text, lines), required);
                problem.container = Some("dependency".to_owned());
                out.push(problem);
            }
            _ => {}
        }
    }
    if let Some(scope) = direct_child(dep, "scope", ns) {
        let value = node_text_trimmed(scope);
        let valid = VALID_SCOPES.contains(&value.as_str()) && (in_management || value != "import");
        if !valid && !value.is_empty() && !value.contains("${") {
            let mut problem = model_problem(PomModelProblemKind::InvalidValue, node_range(scope, text, lines), "scope");
            problem.value = Some(value);
            out.push(problem);
        }
    }
    if let Some(optional) = direct_child(dep, "optional", ns) {
        let value = node_text_trimmed(optional);
        if !value.is_empty()
            && !value.contains("${")
            && !value.eq_ignore_ascii_case("true")
            && !value.eq_ignore_ascii_case("false")
        {
            let mut problem =
                model_problem(PomModelProblemKind::InvalidValue, node_range(optional, text, lines), "optional");
            problem.value = Some(value);
            out.push(problem);
        }
    }
    let Some(group) = child_value(dep, "groupId", ns) else { return };
    let Some(artifact) = child_value(dep, "artifactId", ns) else { return };
    if group.contains("${") || artifact.contains("${") {
        return;
    }
    let dep_type = child_value(dep, "type", ns).unwrap_or_else(|| "jar".to_owned());
    let classifier = child_value(dep, "classifier", ns).unwrap_or_default();
    let key = (group.clone(), artifact.clone(), dep_type, classifier);
    let version = child_value(dep, "version", ns);
    let is_managed = managed.contains_key(&key);
    // A missing parent POM or imported BOM (usual right after cloning) leaves versions unresolved.
    // An inactive profile's own `<dependencyManagement>` isn't among the managed versions.
    let profile_manages = || {
        dep.ancestors()
            .find(|a| a.tag_name().name() == "profile")
            .is_some_and(|p| direct_child(p, "dependencyManagement", ns).is_some())
    };
    if complete && version.is_none() && !is_managed && !profile_manages() {
        let mut problem = model_problem(PomModelProblemKind::MissingVersion, dep_range, format!("{group}:{artifact}"));
        problem.container = Some("dependency".to_owned());
        problem.insert_at = direct_child(dep, "version", ns).is_none().then_some(insert_at);
        out.push(problem);
    }
}

struct LineIndex {
    starts: Vec<usize>,
}

impl LineIndex {
    fn new(text: &str) -> Self {
        let mut starts = vec![0];
        for (i, b) in text.bytes().enumerate() {
            if b == b'\n' {
                starts.push(i + 1);
            }
        }
        Self { starts }
    }

    fn pos(&self, text: &str, at: usize) -> Pos {
        let at = at.min(text.len());
        let line = self.starts.partition_point(|&s| s <= at).saturating_sub(1);
        let line_start = self.starts[line];
        Pos::new(line as u32, text[line_start..at].encode_utf16().count() as u32)
    }
}

fn child_elements<'a, 'input>(
    node: roxmltree::Node<'a, 'input>,
    name: &'a str,
    ns: Option<&'a str>,
) -> impl Iterator<Item = roxmltree::Node<'a, 'input>> + 'a {
    node.children().filter(move |n| n.is_element() && n.tag_name().name() == name && n.tag_name().namespace() == ns)
}

fn node_text(node: roxmltree::Node<'_, '_>) -> String {
    node.children().filter(|n| n.is_text()).filter_map(|n| n.text()).collect()
}

fn direct_text(node: roxmltree::Node<'_, '_>, name: &str, ns: Option<&str>) -> Option<String> {
    let child = child_elements(node, name, ns).next()?;
    let text = node_text(child);
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn opening_tag_end(text: &str, start: usize, end: usize) -> usize {
    let bytes = text.as_bytes();
    let limit = end.min(bytes.len());
    let mut i = start;
    let mut quote: Option<u8> = None;
    while i < limit {
        match (quote, bytes[i]) {
            (Some(q), b) if b == q => quote = None,
            (Some(_), _) => {}
            (None, b'"' | b'\'') => quote = Some(bytes[i]),
            (None, b'>') => return i + 1,
            _ => {}
        }
        i += 1;
    }
    limit
}

fn profile_properties<'a>(
    profile: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    ctx_props: &HashMap<String, String>,
    maven_config: &MavenConfig,
    base: &'a HashMap<String, String>,
    finalize: impl FnOnce(HashMap<String, String>) -> HashMap<String, String>,
) -> std::borrow::Cow<'a, HashMap<String, String>> {
    let mut merged: Option<HashMap<String, String>> = None;
    for props_el in child_elements(profile, "properties", ns) {
        for prop in props_el.children().filter(|n| n.is_element() && n.tag_name().namespace() == ns) {
            merged
                .get_or_insert_with(|| ctx_props.clone())
                .insert(prop.tag_name().name().to_owned(), node_text(prop).trim().to_owned());
        }
    }
    match merged {
        Some(mut map) => {
            maven_config.apply_properties(&mut map);
            std::borrow::Cow::Owned(finalize(map))
        }
        None => std::borrow::Cow::Borrowed(base),
    }
}

fn collect_plugin_dependencies(
    build: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    props: &HashMap<String, String>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomDuplicateDependency>,
) {
    for plugins in child_elements(build, "plugins", ns) {
        for plugin in child_elements(plugins, "plugin", ns) {
            for deps in child_elements(plugin, "dependencies", ns) {
                collect_duplicates_in_block(deps, ns, props, text, lines, out);
            }
        }
    }
    for pm in child_elements(build, "pluginManagement", ns) {
        for plugins in child_elements(pm, "plugins", ns) {
            for plugin in child_elements(plugins, "plugin", ns) {
                for deps in child_elements(plugin, "dependencies", ns) {
                    collect_duplicates_in_block(deps, ns, props, text, lines, out);
                }
            }
        }
    }
}

fn collect_scope_dependencies(
    container: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    props: &HashMap<String, String>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomDuplicateDependency>,
) {
    for deps in child_elements(container, "dependencies", ns) {
        collect_duplicates_in_block(deps, ns, props, text, lines, out);
    }
    for dm in child_elements(container, "dependencyManagement", ns) {
        for deps in child_elements(dm, "dependencies", ns) {
            collect_duplicates_in_block(deps, ns, props, text, lines, out);
        }
    }
    for build in child_elements(container, "build", ns) {
        collect_plugin_dependencies(build, ns, props, text, lines, out);
    }
}

fn collect_duplicates_in_block(
    deps_el: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    props: &HashMap<String, String>,
    text: &str,
    lines: &LineIndex,
    out: &mut Vec<PomDuplicateDependency>,
) {
    struct Entry {
        open_tag: Range,
        element: Range,
        coordinate: String,
        line: u32,
    }

    let mut buckets: HashMap<(String, String, String, String), Vec<Entry>> = HashMap::new();
    for dep in child_elements(deps_el, "dependency", ns) {
        let Some(raw_group) = direct_text(dep, "groupId", ns) else { continue };
        let Some(raw_artifact) = direct_text(dep, "artifactId", ns) else { continue };
        let group_id = interpolate(&raw_group, props).trim().to_owned();
        let artifact_id = interpolate(&raw_artifact, props).trim().to_owned();
        if group_id.is_empty() || artifact_id.is_empty() {
            continue;
        }
        let kind = direct_text(dep, "type", ns)
            .map(|t| interpolate(&t, props).trim().to_owned())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| "jar".to_owned());
        let classifier =
            direct_text(dep, "classifier", ns).map(|c| interpolate(&c, props).trim().to_owned()).unwrap_or_default();

        let coordinate = if kind == "jar" && classifier.is_empty() {
            format!("{group_id}:{artifact_id}")
        } else if classifier.is_empty() {
            format!("{group_id}:{artifact_id}:{kind}")
        } else {
            format!("{group_id}:{artifact_id}:{kind}:{classifier}")
        };

        let elem_bytes = dep.range();
        let open_end = opening_tag_end(text, elem_bytes.start, elem_bytes.end);
        let open_start_pos = lines.pos(text, elem_bytes.start);
        let open_end_pos = lines.pos(text, open_end);
        let elem_end_pos = lines.pos(text, elem_bytes.end);
        let entry = Entry {
            open_tag: Range::new(open_start_pos, open_end_pos),
            element: Range::new(open_start_pos, elem_end_pos),
            coordinate,
            line: open_start_pos.line + 1,
        };
        buckets.entry((group_id, artifact_id, kind, classifier)).or_default().push(entry);
    }

    for entries in buckets.into_values() {
        if entries.len() < 2 {
            continue;
        }
        // Entries are in document order, so lines are monotonically non-decreasing; aggregate in O(K).
        let mut line_counts: Vec<(u32, usize)> = Vec::new();
        let mut count_by_line: HashMap<u32, usize> = HashMap::new();
        for entry in &entries {
            if let Some(prev) = line_counts.last_mut().filter(|(line, _)| *line == entry.line) {
                prev.1 += 1;
                count_by_line.insert(entry.line, prev.1);
            } else {
                line_counts.push((entry.line, 1));
                count_by_line.insert(entry.line, 1);
            }
        }
        let total_distinct = line_counts.len();
        for current in entries {
            let mut other_lines = Vec::with_capacity(MAX_DUPLICATE_OTHER_LINES);
            for &(line, count) in &line_counts {
                if line == current.line && count == 1 {
                    continue;
                }
                other_lines.push(line);
                if other_lines.len() >= MAX_DUPLICATE_OTHER_LINES {
                    break;
                }
            }
            let exact_total_other =
                if count_by_line.get(&current.line).copied() == Some(1) { total_distinct - 1 } else { total_distinct };
            let extra_other_lines = exact_total_other.saturating_sub(other_lines.len()) as u32;
            out.push(PomDuplicateDependency {
                open_tag: current.open_tag,
                element: current.element,
                coordinate: current.coordinate,
                other_lines,
                extra_other_lines,
            });
        }
    }
}

/// The `<parent>` target: the POM `relativePath` leads to when it is the declared parent, else a
/// project module with its coordinates, else the local repository's POM.
fn parent_target(
    parent: &Element,
    path: &Path,
    text: &str,
    options: &PomNavigationOptions,
    modules: &mut dyn FnMut() -> Vec<ModulePom>,
) -> Option<PomGoto> {
    let group = parent.text_of("groupId")?;
    let artifact = parent.text_of("artifactId")?;
    let version = parent.text_of("version").unwrap_or_default();
    if let Some(parent) = parse_pom(text).and_then(|pom| pom.parent)
        && let Some(pom) = options.resolver().maven_parent(path.parent()?, &parent)
        && let Some(parent_text) = xml::read_text(&pom)
    {
        let pom = ide_core::canonicalize(&pom).unwrap_or(pom);
        return Some(pom_goto(pom, &parent_text, artifact));
    }
    // Prefer the source POM when the parent is another project in the workspace;
    // an installed copy in the local repository is only the fallback. A stale module
    // entry must not hide that fallback when its file has since disappeared.
    if let Some(module) = modules().into_iter().find(|m| module_matches(m, &group, &artifact, Some(&version)))
        && let Some(module_text) = xml::read_text(&module.pom)
    {
        return Some(pom_goto(module.pom, &module_text, artifact));
    }
    let chain = parent_chain(path, text, options.local_repo.clone());
    if let Some((pom, parent_text)) = chain.get(1) {
        return Some(pom_goto(pom.clone(), parent_text, artifact));
    }
    let pom = options.resolver().repo_pom(&group, &artifact, &version)?;
    let parent_text = xml::read_text(&pom)?;
    Some(pom_goto(pom, &parent_text, artifact))
}

/// The `<module>` / `<subproject>` entry the path ends in: one of the project's own
/// list or of a profile's, not an element of the same name in plugin configuration.
fn module_entry<'a>(elements: &[&'a Element]) -> Option<&'a Element> {
    let names: Vec<&str> = elements.iter().map(|e| e.name.as_str()).collect();
    let list = match names[1..] {
        [list, _] | ["profiles", "profile", list, _] => list,
        _ => return None,
    };
    let entry = elements.last()?;
    matches!((list, entry.name.as_str()), ("modules", "module") | ("subprojects", "subproject")).then_some(*entry)
}

/// The path `written` in the POM in `dir`, as Maven reads it: below `dir` even when it starts
/// with a separator (`/core` is `core`), which `Path::join` would take from the root instead.
/// `\` is a separator too, as POMs written on Windows use.
fn pom_path(dir: &Path, written: &str) -> PathBuf {
    dir.join(written.replace('\\', "/").trim_start_matches('/'))
}

/// The POM file of the module `name` (already interpolated) of the POM in `dir`: the
/// folder's `pom.xml`, or the file itself when the name is a path to an `.xml` file.
fn module_pom(dir: &Path, name: &str) -> PathBuf {
    let mut pom = crate::gradle::normalize(&pom_path(dir, name));
    if pom.is_dir() || pom.extension().is_none_or(|e| e != "xml") {
        pom.push("pom.xml");
    }
    pom
}

/// The POM a module entry names: `<module>core</module>` is `core/pom.xml` beside the
/// POM, a path to an `.xml` file is that file itself, as for Maven's reactor.
fn module_target(module: &Element, path: &Path, text: &str, options: &PomNavigationOptions) -> Option<PomGoto> {
    let name = module.text.trim();
    if name.is_empty() {
        return None; // Not the POM itself.
    }
    let name = if name.contains("${") {
        let mut resolver = options.resolver();
        let chain = parent_chain(path, text, options.local_repo.clone());
        interpolate(name, &properties_at(&mut resolver, &chain, 0, None))
    } else {
        name.to_owned()
    };
    let pom = module_pom(path.parent().unwrap_or(Path::new("")), &name);
    let pom_text = xml::read_text(&pom)?;
    Some(pom_goto(pom, &pom_text, name))
}

/// The artifact's own POM for a dependency or plugin element `e`.
fn artifact_target(
    text: &str,
    path: &Path,
    e: &Element,
    options: &PomNavigationOptions,
    modules: &mut dyn FnMut() -> Vec<ModulePom>,
    use_managed_version: bool,
) -> Option<PomGoto> {
    let mut resolver = options.resolver();
    let chain = parent_chain(path, text, options.local_repo.clone());
    let props = properties_at(&mut resolver, &chain, 0, None);
    let (group, artifact) = coordinates(e, &props)?;
    let label = format!("{group}:{artifact}");
    let explicit = e.text_of("version").map(|v| interpolate(&v, &props));
    let managed =
        if explicit.is_none() && use_managed_version { managed_target(text, path, e, options, modules) } else { None };
    let version = explicit.clone().or_else(|| managed.as_ref().and_then(|m| m.version.clone()));
    if let Some(module) = modules().into_iter().find(|m| module_matches(m, &group, &artifact, version.as_deref()))
        && let Some(module_text) = xml::read_text(&module.pom)
    {
        return Some(pom_goto(module.pom, &module_text, label));
    }

    let version = version.or_else(|| managed.and_then(|m| m.version))?;
    let pom = resolver.repo_pom(&group, &artifact, &version)?;
    let pom_text = xml::read_text(&pom)?;
    Some(pom_goto(pom, &pom_text, label))
}

/// A versioned dependency resolves only to the workspace module with the same
/// version; unresolved/property versions fall back to coordinates alone.
fn module_matches(module: &ModulePom, group: &str, artifact: &str, version: Option<&str>) -> bool {
    module.group_id == group
        && module.artifact_id == artifact
        && version.is_none_or(|v| v.is_empty() || v.contains("${") || module.version == v)
}

/// The POM at `path` as a target, at its `<artifactId>`.
fn pom_goto(path: PathBuf, text: &str, label: String) -> PomGoto {
    let range = xml::parse(text)
        .filter(|e| e.name == "project")
        .and_then(|root| root.child("artifactId").map(|a| range_of(text, a)))
        .unwrap_or_default();
    PomGoto { path, range, kind: PomGotoKind::ArtifactPom, label }
}

/// The parent POMs of the POM in `text` at `path`, child-first (its `<parent>` refs,
/// via `relativePath` in the project or the local repository), with their texts.
fn parent_chain(path: &Path, text: &str, local_repo: Option<PathBuf>) -> Vec<(PathBuf, String)> {
    let mut resolver = Resolver::new(local_repo, ProfileActivation::default());
    let path = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut chain = vec![(path.clone(), text.to_owned())];
    let mut dir = path.parent().unwrap_or(Path::new("")).to_path_buf();
    let mut pom = parse_pom(text);
    for _ in 0..MAX_PARENT_DEPTH {
        let Some(parent) = pom.and_then(|p| p.parent) else { return chain };
        let Some(pp) = resolver.parent_path(&dir, &parent) else { return chain };
        let pp = ide_core::canonicalize(&pp).unwrap_or(pp);
        let Some(next) = xml::read_text(&pp) else { return chain };
        pom = resolver.pom(&pp);
        dir = pp.parent().unwrap_or(Path::new("")).to_path_buf();
        chain.push((pp, next));
    }
    chain
}

/// The properties visible in the POM at `chain[i]`: inherited (its parents' and
/// ancestors' own entries) plus its own, and the `project.*` built-ins.
fn properties_at(
    resolver: &mut Resolver,
    chain: &[(PathBuf, String)],
    i: usize,
    packaging: Option<&str>,
) -> HashMap<String, String> {
    let (p, text) = &chain[i];
    let Some(pom) = parse_pom(text) else { return HashMap::new() };
    let dir = p.parent().unwrap_or(Path::new("")).to_path_buf();
    let project_dir = chain[0].0.parent().unwrap_or(Path::new(""));
    let ctx = resolver.context(p, project_dir, packaging.unwrap_or_else(|| pom.packaging()), 0);
    resolver.properties_for(&pom, &ctx, &dir)
}

/// Where the property `name` is declared: the `project.*` built-ins go to their
/// coordinate elements, the rest to the first `<properties>` entry along the parent
/// chain declaring it (a child's definition wins over a parent's; an active
/// profile's counts as the POM's own). The winner's path, element range and name.
fn property_target(text: &str, path: &Path, name: &str, options: &PomNavigationOptions) -> Option<PomGoto> {
    let name = name.strip_prefix("pom.").map(|n| format!("project.{n}")).unwrap_or_else(|| name.to_owned());
    let mut resolver = options.resolver();
    let chain = parent_chain(path, text, options.local_repo.clone());
    // As in properties_for, an explicit parent.* property takes precedence over the legacy alias.
    let parent_key = name.strip_prefix("project.parent.").or_else(|| name.strip_prefix("parent."));
    if let Some(key @ ("groupId" | "artifactId" | "version")) = parent_key {
        if name.starts_with("parent.")
            && let Some(found) = properties_target(&chain, &name, &mut resolver)
        {
            return Some(found);
        }
        let root = xml::parse(&chain[0].1).filter(|e| e.name == "project")?;
        let e = root.child("parent")?.child(key)?;
        return Some(PomGoto {
            path: chain[0].0.clone(),
            range: value_range_of(&chain[0].1, e),
            kind: PomGotoKind::Property,
            label: name.clone(),
        });
    }
    // Built-in coordinates (`project.artifactId`, and the bare `@artifactId@`
    // shorthand resource filtering resolves the same way): the POM's own element,
    // else the first ancestor declaring one. Any other name under `project.` is a
    // custom property (`project.port`, `project.servlet.path`), which the
    // `<properties>` lookup below resolves.
    let built_in = match name.strip_prefix("project.") {
        Some(key) if matches!(key, "groupId" | "artifactId" | "version" | "packaging" | "name") => Some(key),
        // `project.basedir`, `project.build.directory`… have no element of their own.
        Some(_) => None,
        None if matches!(name.as_str(), "groupId" | "artifactId" | "version" | "packaging" | "name") => {
            // The bare shorthand of a built-in; a custom property of that name wins.
            if let Some(found) = properties_target(&chain, &name, &mut resolver) {
                return Some(found);
            }
            Some(name.as_str())
        }
        None => None,
    };
    if let Some(key) = built_in {
        for (p, text) in &chain {
            let Some(root) = xml::parse(text).filter(|e| e.name == "project") else { continue };
            let Some(e) = root.child(key).filter(|e| !e.text.trim().is_empty()) else { continue };
            return Some(PomGoto {
                path: p.clone(),
                range: value_range_of(text, e),
                kind: PomGotoKind::Property,
                label: name.clone(),
            });
        }
        return None;
    }
    properties_target(&chain, &name, &mut resolver)
}

/// A property of `<properties>`: the first POM of the chain (child-first) that
/// declares it, at project level or in an active profile.
fn properties_target(chain: &[(PathBuf, String)], name: &str, resolver: &mut Resolver) -> Option<PomGoto> {
    let project_dir = chain[0].0.parent().unwrap_or(Path::new("")).to_path_buf();
    let project = parse_pom(&chain[0].1)?;
    for (p, text) in chain {
        let Some(root) = xml::parse(text).filter(|e| e.name == "project") else { continue };
        let active: Vec<String> = resolver
            .active(&read_raw(&root), &project_dir, project.packaging())
            .into_iter()
            .map(|pr| pr.id.clone())
            .collect();
        // Project level first, then the first active profile declaring the property.
        let e = root.child("properties").and_then(|props| props.child(name)).or_else(|| {
            root.list("profiles", "profile")
                .into_iter()
                .find(|profile| {
                    active.contains(&profile.child("id").map(|id| id.text.trim().to_owned()).unwrap_or_default())
                        && profile.child("properties").and_then(|props| props.child(name)).is_some()
                })?
                .child("properties")?
                .child(name)
        });
        if let Some(e) = e {
            return Some(PomGoto {
                path: p.clone(),
                range: value_range_of(text, e),
                kind: PomGotoKind::Property,
                label: name.to_owned(),
            });
        }
    }
    None
}

/// The `<dependencyManagement>` / `<pluginManagement>` entry providing the version
/// of the dependency / plugin element `e`. Direct entries in the current POM win,
/// then its imported BOMs, then the same order in each parent (the nearest model
/// wins). Coordinates include type and classifier, matching Maven's management key.
fn managed_target(
    text: &str,
    path: &Path,
    e: &Element,
    options: &PomNavigationOptions,
    modules: &mut dyn FnMut() -> Vec<ModulePom>,
) -> Option<ManagedDeclaration> {
    managed_targets(text, path, &[e], options, modules).pop()?
}

/// [`managed_target`] of each of `elements`, in one walk over the parents and BOMs.
fn managed_targets(
    text: &str,
    path: &Path,
    elements: &[&Element],
    options: &PomNavigationOptions,
    modules: &mut dyn FnMut() -> Vec<ModulePom>,
) -> Vec<Option<ManagedDeclaration>> {
    let found = elements.iter().map(|_| None).collect();
    let mut search = ManagedSearch { options, elements, wanted: Vec::new(), found, modules, visited: HashSet::new() };
    if !elements.is_empty() {
        search.in_pom(path, text, 0);
    }
    search.found
}

/// Which section manages the version of the dependency or plugin element `e`.
fn managed_kind(e: &Element) -> PomGotoKind {
    if e.name == "plugin" { PomGotoKind::ManagedPlugin } else { PomGotoKind::ManagedDependency }
}

/// Profiles of `pom` that are on when building `project_pom`.
fn active_profile_ids(
    pom: &RawPom,
    project_pom: &Path,
    packaging: &str,
    options: &PomNavigationOptions,
) -> HashSet<String> {
    let project_dir = project_pom.parent().unwrap_or(Path::new(""));
    options.resolver().active(pom, project_dir, packaging).into_iter().map(|profile| profile.id.clone()).collect()
}

/// State shared by the recursive management lookup: visited BOMs prevent import
/// cycles, and the module loader stays lazy until a project BOM is encountered.
struct ManagedSearch<'a> {
    options: &'a PomNavigationOptions,
    elements: &'a [&'a Element],
    /// The elements not found yet, by index: the walk goes on only for these.
    wanted: Vec<(usize, PomGotoKind, DependencyKey)>,
    /// For each of `elements`, the first declaration in Maven's order.
    found: Vec<Option<ManagedDeclaration>>,
    modules: &'a mut dyn FnMut() -> Vec<ModulePom>,
    visited: HashSet<PathBuf>,
}

impl ManagedSearch<'_> {
    fn wants(&self, kind: PomGotoKind) -> bool {
        self.wanted.iter().any(|(_, wanted, _)| *wanted == kind)
    }

    fn in_pom(&mut self, path: &Path, text: &str, depth: usize) {
        if depth >= MAX_PARENT_DEPTH {
            return;
        }
        let canonical = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if !self.visited.insert(canonical) {
            return;
        }
        let chain = parent_chain(path, text, self.options.local_repo.clone());
        let mut resolver = self.options.resolver();
        let Some(project) = parse_pom(text) else { return };
        for (i, (p, t)) in chain.iter().enumerate() {
            let Some(root) = xml::parse(t).filter(|e| e.name == "project") else { continue };
            let pom = read_raw(&root);
            let props = properties_at(&mut resolver, &chain, i, Some(project.packaging()));
            if depth == 0 && i == 0 {
                let keys = self.elements.iter().enumerate();
                self.wanted =
                    keys.filter_map(|(n, e)| Some((n, managed_kind(e), dependency_key(e, &props)?))).collect();
            }
            let active = active_profile_ids(&pom, path, project.packaging(), self.options);
            let mut profiles = root.list("profiles", "profile");
            profiles.retain(|profile| profile.text_of("id").is_some_and(|id| active.contains(&id)));
            // Profile entries overlay the POM's base model; later active profiles win.
            let managed = |section: &str, item| {
                let mut entries = profiles.iter().flat_map(|profile| profile.list(section, item)).collect::<Vec<_>>();
                entries.reverse();
                entries.extend(root.list(section, item));
                entries
            };
            let imported = |entry: &Element| entry.text_of("scope").as_deref() == Some("import");
            let (imports, mut direct): (Vec<&Element>, Vec<&Element>) =
                managed("dependencyManagement/dependencies", "dependency").into_iter().partition(|e| imported(e));
            // An imported BOM manages dependencies only.
            if depth == 0 {
                direct.extend(managed("build/pluginManagement/plugins", "plugin").into_iter().filter(|e| !imported(e)));
            }
            for entry in direct {
                let kind = managed_kind(entry);
                if !self.wants(kind) {
                    continue;
                }
                let Some(key) = dependency_key(entry, &props) else { continue };
                for (n, ..) in self.wanted.extract_if(.., |(_, k, wanted)| *k == kind && *wanted == key) {
                    self.found[n] = Some(ManagedDeclaration {
                        target: PomGoto {
                            path: p.clone(),
                            range: range_of(t, entry.child("artifactId").unwrap_or(entry)),
                            kind,
                            label: key.label(),
                        },
                        version: entry.text_of("version").map(|v| interpolate(&v, &props)),
                    });
                }
            }
            // An imported BOM contributes management entries at the importing POM's
            // position, so direct entries above win; profile imports overlay the base.
            for import in imports {
                if !self.wants(PomGotoKind::ManagedDependency) {
                    break;
                }
                let Some((group, artifact)) = coordinates(import, &props) else { continue };
                // An import without a version can't be resolved; the remaining imports and parents still can.
                let Some(version) = import.text_of("version").map(|v| interpolate(&v, &props)) else { continue };
                // A source module is authoritative over an installed copy: the local
                // repository may be stale or may not contain current workspace edits.
                let bom = (self.modules)()
                    .into_iter()
                    .find(|m| module_matches(m, &group, &artifact, Some(&version)))
                    .map(|m| m.pom)
                    .or_else(|| resolver.repo_pom(&group, &artifact, &version));
                let Some(bom) = bom else { continue };
                let Some(bom_text) = xml::read_text(&bom) else { continue };
                self.in_pom(&bom, &bom_text, depth + 1);
            }
            if self.wanted.is_empty() || (depth > 0 && !self.wants(PomGotoKind::ManagedDependency)) {
                return;
            }
        }
    }
}

/// Maven's dependency-management key: group, artifact, type (default `jar`) and
/// classifier all have to match. Plugins are keyed by group and artifact.
fn dependency_key(e: &Element, props: &HashMap<String, String>) -> Option<DependencyKey> {
    let (group_id, artifact_id) = coordinates(e, props)?;
    let (kind, classifier) = if e.name == "plugin" {
        ("plugin".to_owned(), String::new())
    } else {
        (
            interpolate(e.text_of("type").as_deref().unwrap_or("jar"), props),
            e.text_of("classifier").map(|c| interpolate(&c, props)).unwrap_or_default(),
        )
    };
    Some(DependencyKey { group_id, artifact_id, kind, classifier })
}

/// The range of element `e` in `text`.
fn range_of(text: &str, e: &Element) -> Range {
    Range::new(pos_at(text, e.start), pos_at(text, e.end))
}

/// The trimmed text value of `e`, for property navigation: the caret lands right before the
/// first character of the value (`3` in `<commons-lang3.version>3.22.0</commons-lang3.version>`),
/// with the value selected rather than the whole element.
fn value_range_of(text: &str, e: &Element) -> Range {
    let open_end =
        text.get(e.start..e.inner_end).and_then(|open| open.find('>').map(|i| e.start + i + 1)).unwrap_or(e.start);
    let raw = text.get(open_end..e.inner_end.min(text.len())).unwrap_or("");
    let from = open_end + (raw.len() - raw.trim_start().len());
    let to = from + raw.trim().len();
    Range::new(pos_at(text, from), pos_at(text, to))
}

/// The POM files in the parent chain of `path` (including `path` itself), following `relativePath`
/// and the local repository.
pub fn parent_pom_files(path: &Path, text: &str, local_repo: Option<PathBuf>) -> Vec<PathBuf> {
    parent_chain(path, text, local_repo).into_iter().map(|(path, _)| path).collect()
}

/// The property name behind a caret in a POM: either a `${...}` reference or a `<properties>` child.
pub fn property_name_at(text: &str, pos: Pos) -> Option<String> {
    let at = offset_at(text, pos);
    if let Some((name, _, _)) = property_ref_at(text, at)
        && !name.is_empty()
        && valid_property_name(name)
    {
        return Some(name.to_owned());
    }
    let doc = roxmltree::Document::parse(text).ok()?;
    let root = doc.root_element();
    if root.tag_name().name() != "project" {
        return None;
    }
    let ns = root.tag_name().namespace();
    for props in descendants_named(root, "properties", ns) {
        for prop in props.children().filter(|n| n.is_element() && n.tag_name().namespace() == ns) {
            let span = prop.range();
            if span.start <= at && at <= span.end {
                return Some(prop.tag_name().name().to_owned());
            }
        }
    }
    None
}

/// All `${name}` references and `<properties><name>…</name></properties>` declarations in one POM.
/// `${pom.name}` is treated as an alias of `${project.name}`.
pub fn property_usages_in(text: &str, name: &str) -> Vec<Range> {
    let Ok(doc) = roxmltree::Document::parse(text) else {
        return Vec::new();
    };
    let lines = LineIndex::new(text);
    let alias = name.strip_prefix("pom.").map(|key| format!("project.{key}"));
    let reverse_alias = name.strip_prefix("project.").map(|key| format!("pom.{key}"));
    let mut out = Vec::new();
    for node in doc.descendants().filter(|n| n.is_text()) {
        let span = node.range();
        let Some(value) = text.get(span.start..span.end) else { continue };
        let mut rest = value;
        let mut offset = span.start;
        while let Some(i) = rest.find("${") {
            let tail = &rest[i + 2..];
            let Some(end) = tail.find('}') else { break };
            let key = tail[..end].trim();
            let from = offset + i;
            let to = from + 2 + end + 1;
            if key == name || alias.as_deref() == Some(key) || reverse_alias.as_deref() == Some(key) {
                out.push(Range::new(lines.pos(text, from), lines.pos(text, to)));
            }
            rest = &tail[end + 1..];
            offset = to;
        }
    }
    let root = doc.root_element();
    if root.tag_name().name() == "project" {
        for props in descendants_named(root, "properties", root.tag_name().namespace()) {
            for prop in props.children().filter(|n| n.is_element() && n.tag_name().name() == name) {
                let start = prop.range().start;
                let from = start + 1;
                let to = (from + name.len()).min(prop.range().end);
                out.push(Range::new(lines.pos(text, from), lines.pos(text, to)));
            }
        }
    }
    out.sort_by_key(|r| (r.start.line, r.start.col));
    out.dedup();
    out
}

/// A `<dependency>` version literal in a POM, with UTF-16 offsets of the `<version>` text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PomDependencyVersion {
    pub group_id: String,
    pub artifact_id: String,
    pub version: String,
    /// UTF-16 offset of the first character of the version text.
    pub from: u32,
    /// UTF-16 offset past the last character of the version text.
    pub to: u32,
}

/// Literal version declarations of `<dependency>` elements in a POM, for Maven Central version
/// inspection and completion. References (`${...}`), ranges and special versions are skipped.
pub fn pom_dependency_versions(text: &str) -> Vec<PomDependencyVersion> {
    let Ok(doc) = roxmltree::Document::parse(text) else {
        return Vec::new();
    };
    let root = doc.root_element();
    if root.tag_name().name() != "project" {
        return Vec::new();
    }
    let ns = root.tag_name().namespace();
    let mut out = Vec::new();
    collect_dependency_versions(root, ns, text, &mut out);
    out
}

fn collect_dependency_versions(
    node: roxmltree::Node<'_, '_>,
    ns: Option<&str>,
    text: &str,
    out: &mut Vec<PomDependencyVersion>,
) {
    if node.is_element() && node.tag_name().name() == "dependency" && node.tag_name().namespace() == ns {
        let (Some(group), Some(artifact), Some(version)) =
            (direct_text(node, "groupId", ns), direct_text(node, "artifactId", ns), direct_text(node, "version", ns))
        else {
            return;
        };
        if group.contains("${")
            || artifact.contains("${")
            || version.contains("${")
            || version.starts_with('[')
            || version.starts_with('(')
            || matches!(version.as_str(), "LATEST" | "RELEASE")
            || version.ends_with("-SNAPSHOT")
        {
            return;
        }
        if let Some(vnode) = child_elements(node, "version", ns).next() {
            let span = vnode.range();
            if let Some(open_end) = text.get(span.start..span.end).and_then(|s| s.find('>').map(|i| span.start + i + 1))
            {
                let raw = text.get(open_end..span.end.min(text.len())).unwrap_or("").split("</").next().unwrap_or("");
                let from_byte = open_end + (raw.len() - raw.trim_start().len());
                let to_byte = from_byte + raw.trim().len();
                if to_byte > from_byte {
                    out.push(PomDependencyVersion {
                        group_id: group,
                        artifact_id: artifact,
                        version,
                        from: text[..from_byte].encode_utf16().count() as u32,
                        to: text[..to_byte].encode_utf16().count() as u32,
                    });
                }
            }
        }
    }
    for child in node.children() {
        collect_dependency_versions(child, ns, text, out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_use_each_other_only_through_a_dependency_on_the_version_that_is_there() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let pom = |dir: &str, artifact: &str, packaging: &str, body: &str| {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            let text = format!(
                "<project><modelVersion>4.0.0</modelVersion><groupId>com.demo</groupId>\
                 <artifactId>{artifact}</artifactId><version>1.0</version><packaging>{packaging}</packaging>{body}</project>"
            );
            std::fs::write(root.join(dir).join("pom.xml"), text).unwrap();
        };
        let depends = |version: &str| {
            format!(
                "<dependencies><dependency><groupId>com.demo</groupId><artifactId>module-biz</artifactId>\
                 <version>{version}</version></dependency></dependencies>"
            )
        };
        let settings = ide_core::settings::MavenSettings::default();
        let linked = || builds_use_each_other(&root, &settings, |_| false);

        pom("biz", "biz-project", "pom", "<modules><module>module-biz</module></modules>");
        pom("biz/module-biz", "module-biz", "jar", "");
        pom("biz/module-web", "module-web", "jar", "");
        assert!(!linked(), "one build");
        pom("app", "app-group", "pom", "<modules><module>app-server</module></modules>");
        pom("app/app-server", "app-server", "jar", "");
        assert!(!linked(), "independent builds");
        pom("app/app-server", "app-server", "jar", &depends("2.0"));
        assert!(!linked(), "a released version from the repository");
        pom("app/app-server", "app-server", "jar", &depends("1.0"));
        assert!(linked());
        assert!(!builds_use_each_other(&root, &settings, |dir| dir.ends_with("biz")), "excluded folder");

        // Inside one build modules may use each other.
        pom("app/app-server", "app-server", "jar", "");
        pom("biz", "biz-project", "pom", "<modules><module>module-biz</module><module>module-web</module></modules>");
        pom("biz/module-web", "module-web", "jar", &depends("1.0"));
        assert!(!linked());
    }

    #[test]
    fn mvnd_is_told_by_its_launcher_name() {
        for mvnd in ["mvnd", "/opt/mvnd/bin/mvnd", "mvnd.cmd", "mvnd.exe", "mvnd.sh", "MVND.CMD"] {
            assert!(is_mvnd_command(mvnd), "{mvnd}");
        }
        for mvn in ["mvn", "mvn.cmd", "/p/mvnw", "fake-mvnd", "mvnd-wrapper"] {
            assert!(!is_mvnd_command(mvn), "{mvn}");
        }
    }

    /// `parent_chain` returns paths normalized by `ide_core::canonicalize`, so the
    /// expected values compared against them must go through the same call: the
    /// temp dirs sit behind symlinks on macOS (`/var` → `/private/var`) and under
    /// an 8.3 short name on Windows, and raw paths would not match on those runners.
    fn canon(path: &Path) -> PathBuf {
        ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    }

    /// A plugin jar in `repo` whose descriptor declares `goals`.
    fn write_plugin_jar(repo: &Path, group: &str, artifact: &str, version: &str, prefix: &str, goals: &[&str]) {
        let dir = repo.join(group.replace('.', "/")).join(artifact).join(version);
        std::fs::create_dir_all(&dir).unwrap();
        let mojos: String = goals.iter().map(|g| format!("<mojo><goal>{g}</goal></mojo>")).collect();
        let descriptor = format!("<plugin><goalPrefix>{prefix}</goalPrefix><mojos>{mojos}</mojos></plugin>");
        let file = std::fs::File::create(dir.join(format!("{artifact}-{version}.jar"))).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file("META-INF/maven/plugin.xml", zip::write::SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut zip, descriptor.as_bytes()).unwrap();
        zip.finish().unwrap();
    }

    /// A plugin jar whose descriptor declares `requiredMavenVersion` (none when `None`).
    fn write_plugin_requiring(repo: &Path, artifact: &str, version: &str, maven: Option<&str>) {
        let dir = repo.join("org/apache/maven/plugins").join(artifact).join(version);
        std::fs::create_dir_all(&dir).unwrap();
        let required = maven.map(|m| format!("<requiredMavenVersion>{m}</requiredMavenVersion>")).unwrap_or_default();
        let file = std::fs::File::create(dir.join(format!("{artifact}-{version}.jar"))).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file("META-INF/maven/plugin.xml", zip::write::SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut zip, format!("<plugin>{required}<mojos/></plugin>").as_bytes()).unwrap();
        zip.finish().unwrap();
    }

    /// #8114: with Maven 3.3.9, a cached maven-help-plugin 3.6.0 (needs Maven 3.9.0) made every
    /// sync fail; the newest cached version that Maven can load is used, else an older pinned one.
    #[test]
    fn plugin_goals_skip_plugins_the_maven_cannot_load() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        let old = Some((3, 3, 9));
        assert_eq!(
            plugin_goal("help:effective-pom", Some(repo), old),
            "org.apache.maven.plugins:maven-help-plugin:3.3.0:effective-pom"
        );
        assert_eq!(
            plugin_goal("dependency:build-classpath", None, old),
            "org.apache.maven.plugins:maven-dependency-plugin:3.6.1:build-classpath"
        );
        assert_eq!(pinned_plugin("maven-help-plugin", Some((3, 0, 5))), "3.2.0");
        assert_eq!(pinned_plugin("maven-dependency-plugin", Some((3, 9, 6))), "3.8.1");
        write_plugin_requiring(repo, "maven-help-plugin", "3.6.0", Some("3.9.0"));
        write_plugin_requiring(repo, "maven-help-plugin", "3.4.1", Some("3.6.3"));
        write_plugin_requiring(repo, "maven-help-plugin", "3.3.0", None);
        assert_eq!(
            plugin_goal("help:effective-pom", Some(repo), old),
            "org.apache.maven.plugins:maven-help-plugin:3.3.0:effective-pom"
        );
        assert_eq!(
            plugin_goal("help:effective-pom", Some(repo), Some((3, 9, 6))),
            "org.apache.maven.plugins:maven-help-plugin:3.6.0:effective-pom"
        );
        // An unknown Maven keeps the newest, as before.
        assert_eq!(
            plugin_goal("help:effective-pom", Some(repo), None),
            "org.apache.maven.plugins:maven-help-plugin:3.6.0:effective-pom"
        );
    }

    /// Generate Maven Wrapper pins `wrapper:wrapper` like the other goals of the IDE's own:
    /// 3.3.x needs Maven 3.6.3, 3.2.0 needs 3.2.5, else the last 3.1.x.
    #[test]
    fn wrapper_plugin_goal_pins_a_version_the_maven_can_load() {
        assert_eq!(
            plugin_goal("wrapper:wrapper", None, Some((3, 9, 6))),
            "org.apache.maven.plugins:maven-wrapper-plugin:3.3.4:wrapper"
        );
        assert_eq!(pinned_plugin("maven-wrapper-plugin", Some((3, 3, 9))), "3.2.0");
        assert_eq!(pinned_plugin("maven-wrapper-plugin", Some((3, 0, 5))), "3.1.1");
        assert_eq!(pinned_plugin("maven-wrapper-plugin", None), "3.3.4");
    }

    #[test]
    fn cached_help_plugin_respects_its_pom_prerequisite() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        let dir = repo.join("org/apache/maven/plugins/maven-help-plugin/3.4.0");
        std::fs::create_dir_all(&dir).unwrap();
        let file = std::fs::File::create(dir.join("maven-help-plugin-3.4.0.jar")).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("META-INF/maven/plugin.xml", options).unwrap();
        std::io::Write::write_all(&mut zip, b"<plugin><mojos/></plugin>").unwrap();
        zip.start_file("META-INF/maven/org.apache.maven.plugins/maven-help-plugin/pom.xml", options).unwrap();
        let pom = br#"<project><prerequisites><maven>${mavenVersion}</maven></prerequisites>
            <properties><mavenVersion>3.6.3</mavenVersion></properties></project>"#;
        std::io::Write::write_all(&mut zip, pom).unwrap();
        zip.finish().unwrap();

        for (maven, version) in [((3, 3, 9), "3.3.0"), ((3, 6, 3), "3.4.0")] {
            assert_eq!(
                plugin_goal("help:effective-pom", Some(repo), Some(maven)),
                format!("org.apache.maven.plugins:maven-help-plugin:{version}:effective-pom")
            );
        }
    }

    #[test]
    fn wrapper_version_comes_from_the_archive_name_on_a_mirror() {
        let tmp = tempfile::tempdir().unwrap();
        let wrapper = tmp.path().join(".mvn/wrapper");
        std::fs::create_dir_all(&wrapper).unwrap();
        let command = tmp.path().join("mvnw");
        let command = command.to_string_lossy();
        for mirror in ["apache-maven-releases", "apache-maven-3.9.9"] {
            std::fs::write(
                wrapper.join("maven-wrapper.properties"),
                format!(
                    "distributionUrl=https://mirror.example/{mirror}/apache-maven-3.9.9-bin.zip?cache=apache-maven-1.0\n"
                ),
            )
            .unwrap();
            assert_eq!(maven_version(&command), Some((3, 9, 9)));
        }
        std::fs::write(
            wrapper.join("maven-wrapper.properties"),
            "distributionUrl=https://mirror.example/apache-maven-3.9.9/custom.zip\n",
        )
        .unwrap();
        assert_eq!(maven_version(&command), None);
    }

    #[test]
    fn maven_version_comes_from_the_wrapper_or_the_installation() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".mvn/wrapper")).unwrap();
        std::fs::write(
            project.join(".mvn/wrapper/maven-wrapper.properties"),
            "distributionUrl=https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.3.9/apache-maven-3.3.9-bin.zip\n",
        )
        .unwrap();
        assert_eq!(maven_version(&project.join("mvnw").to_string_lossy()), Some((3, 3, 9)));
        assert_eq!(maven_version(&project.join("mvnw.cmd").to_string_lossy()), Some((3, 3, 9)));

        let home = tmp.path().join("apache-maven-3.9.6");
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::create_dir_all(home.join("lib")).unwrap();
        std::fs::write(home.join("bin/mvn"), "").unwrap();
        std::fs::write(home.join("lib/maven-core-3.9.6.jar"), "").unwrap();
        assert_eq!(maven_version(&home.join("bin/mvn").to_string_lossy()), Some((3, 9, 6)));

        // Homebrew: `<prefix>/bin/mvn` starts `libexec/bin/mvn`; the jars are in `libexec/lib`.
        let brew = tmp.path().join("Cellar/maven/4.0.0");
        std::fs::create_dir_all(brew.join("bin")).unwrap();
        std::fs::create_dir_all(brew.join("libexec/lib")).unwrap();
        std::fs::write(brew.join("bin/mvn"), "").unwrap();
        std::fs::write(brew.join("libexec/lib/maven-core-4.0.0-rc-5.jar"), "").unwrap();
        assert_eq!(maven_version(&brew.join("bin/mvn").to_string_lossy()), Some((4, 0, 0)));

        assert_eq!(maven_version(&tmp.path().join("nowhere/bin/mvn").to_string_lossy()), None);
    }

    #[test]
    fn plugin_uses_the_goal_prefix_from_its_descriptor() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        let load = || plugin("org.example", "widget-maven-plugin", Some("1.0".into()), &[], Some(repo));
        assert_eq!(load().prefix, "widget", "use the artifact name until the jar arrives");
        write_plugin_jar(repo, "org.example", "widget-maven-plugin", "1.0", "tools", &["ping"]);
        let p = load();
        assert_eq!(p.prefix, "tools");
        assert_eq!(p.goals, ["ping"]);
        assert_eq!(load().prefix, "tools", "the cached descriptor keeps the prefix");
    }

    #[test]
    fn a_rebuilt_snapshot_refreshes_the_cached_plugin_descriptor() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        let artifact = "widget-maven-plugin";
        let version = "1.0-SNAPSHOT";
        let load = || plugin("org.example", artifact, Some(version.into()), &[], Some(repo));
        write_plugin_jar(repo, "org.example", artifact, version, "tools", &["ping"]);
        assert_eq!(load().goals, ["ping"]);

        write_plugin_jar(repo, "org.example", artifact, version, "tasks", &["build", "verify"]);
        let rebuilt = load();
        assert_eq!(rebuilt.goals, ["build", "verify"]);
        assert_eq!(rebuilt.prefix, "tasks");
    }

    #[test]
    fn a_plugin_lists_the_goals_its_jar_declares() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        write_plugin_jar(
            repo,
            "org.apache.maven.plugins",
            "maven-checkstyle-plugin",
            "3.3.1",
            "",
            &["checkstyle", "checkstyle-aggregate", "help", "check"],
        );
        let p = plugin(
            "org.apache.maven.plugins",
            "maven-checkstyle-plugin",
            Some("3.3.1".into()),
            &["check".to_owned()],
            Some(repo),
        );
        assert_eq!(p.goals, ["check", "checkstyle", "checkstyle-aggregate", "help"], "every goal the plugin offers");
        assert_eq!(p.prefix, "checkstyle");
    }

    #[test]
    fn settings_profiles_are_listed_with_the_active_ones_checked() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("settings.xml");
        std::fs::write(
            &file,
            r#"<settings>
  <profiles>
    <profile><id>nexus</id></profile>
    <profile><id>jdk21</id><activation><activeByDefault>true</activeByDefault></activation></profile>
    <profile><id>release</id></profile>
    <profile><id>nexus</id></profile>
    <profile><activation/></profile>
  </profiles>
  <activeProfiles><activeProfile>nexus</activeProfile></activeProfiles>
</settings>"#,
        )
        .unwrap();
        let p = |id: &str, active| MavenProfile { id: id.into(), active_by_default: active, ..Default::default() };
        assert_eq!(settings_profiles(&file), [p("nexus", true), p("jdk21", true), p("release", false)]);
        assert!(settings_profiles(&tmp.path().join("missing.xml")).is_empty());

        let mut s = ide_core::settings::MavenSettings::default();
        let home = dirs::home_dir().unwrap();
        assert_eq!(user_settings_file(tmp.path(), &s), Some(home.join(".m2/settings.xml")));
        s.user_settings = "conf/settings.xml".into();
        assert_eq!(user_settings_file(tmp.path(), &s), Some(tmp.path().join("conf/settings.xml")));
        s.user_settings = "~/work/settings.xml".into();
        assert_eq!(user_settings_file(tmp.path(), &s), Some(home.join("work/settings.xml")));
    }

    #[test]
    fn maven_config_names_the_user_settings_when_none_is_configured() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("app");
        std::fs::create_dir_all(root.join(".mvn")).unwrap();
        std::fs::create_dir_all(&module).unwrap();
        let shared = root.join(".mvn/settings.xml");
        std::fs::write(
            &shared,
            "<settings><activeProfiles><activeProfile>corp</activeProfile></activeProfiles></settings>",
        )
        .unwrap();
        let absolute = root.join("ci-settings.xml");
        std::fs::write(&absolute, "<settings/>").unwrap();
        let default = dirs::home_dir().unwrap().join(".m2/settings.xml");
        let mut s = ide_core::settings::MavenSettings::default();
        let with_config = |text: &str| std::fs::write(root.join(".mvn/maven.config"), text).unwrap();

        with_config("-B\n--settings=.mvn/settings.xml\n");
        assert_eq!(user_settings_file(root, &s), Some(shared.clone()));
        // Its `<activeProfiles>` turn profiles on, as they do for `mvn`.
        assert_eq!(activation::ProfileActivation::new(root, &s, &[], None).profiles, ["corp"]);
        // A module folder opened on its own reads the `.mvn` of its build.
        assert_eq!(user_settings_file(&module, &s), Some(shared.clone()));
        with_config(&format!("-s\n{}\n", absolute.display()));
        assert_eq!(user_settings_file(root, &s), Some(absolute.clone()));
        with_config("-s.mvn/settings.xml");
        assert_eq!(user_settings_file(root, &s), Some(shared.clone()));
        with_config(&format!("-s .mvn/settings.xml\n--settings={}\n", absolute.display()));
        assert_eq!(user_settings_file(root, &s), Some(shared.clone()));

        // A missing file, and global settings, leave the default.
        with_config("-s missing.xml\n");
        assert_eq!(user_settings_file(root, &s), Some(default.clone()));
        with_config("-gs .mvn/settings.xml\n--global-settings=.mvn/settings.xml\n");
        assert_eq!(user_settings_file(root, &s), Some(default));

        with_config("-s .mvn/settings.xml\n");
        s.user_settings = "conf/settings.xml".into();
        assert_eq!(user_settings_file(root, &s), Some(root.join("conf/settings.xml")));
    }

    #[test]
    fn a_settings_file_names_the_repository_to_read_goals_from() {
        let tmp = tempfile::tempdir().unwrap();
        let settings = tmp.path().join("settings.xml");
        std::fs::write(
            &settings,
            "<settings><localRepository>${user.home}/repo-from-settings</localRepository></settings>",
        )
        .unwrap();
        let repo = local_repository_of(&settings).unwrap();
        assert!(repo.ends_with("repo-from-settings"), "{}", repo.display());
        assert!(!repo.to_string_lossy().contains("${user.home}"));
        // A settings file that names none leaves Maven's default alone.
        let plain = tmp.path().join("plain.xml");
        std::fs::write(&plain, "<settings><offline>true</offline></settings>").unwrap();
        assert!(local_repository_of(&plain).is_none());
        assert!(local_repository_of(&tmp.path().join("missing.xml")).is_none());
    }

    #[test]
    fn settings_local_repository_expands_environment_variables() {
        let tmp = tempfile::tempdir().unwrap();
        let settings = tmp.path().join("settings.xml");
        std::fs::write(
            &settings,
            "<settings><localRepository>${env.CARGO_MANIFEST_DIR}/cache</localRepository></settings>",
        )
        .unwrap();
        assert_eq!(local_repository_of(&settings), Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("cache")));
    }

    #[test]
    fn last_local_repository_definition_wins_across_maven_option_forms() {
        for options in [
            vec!["-Dmaven.repo.local=first", "-Dmaven.repo.local=last"],
            vec!["-D", "maven.repo.local=last"],
            vec!["--define", "maven.repo.local=last", "-Dmaven.repo.local.tail=other"],
            vec!["-Dmaven.repo.local=first", "--define=maven.repo.local=last"],
        ] {
            let args = options.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            assert_eq!(local_repository_for(&args), Some(PathBuf::from("last")), "{options:?}");
        }
    }

    #[test]
    fn ide_goals_resolve_from_the_repository_the_run_uses() {
        let tmp = tempfile::tempdir().unwrap();
        let settings = tmp.path().join("settings.xml");
        std::fs::write(&settings, "<settings><localRepository>/srv/m2</localRepository></settings>").unwrap();
        let s = settings.to_string_lossy().into_owned();
        let opts = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(local_repository_for(&opts(&["-s", &s])), Some(PathBuf::from("/srv/m2")));
        assert_eq!(local_repository_for(&opts(&[&format!("--settings={s}")])), Some(PathBuf::from("/srv/m2")));
        let explicit = opts(&["-s", &s, "-Dmaven.repo.local=/tmp/r"]);
        assert_eq!(local_repository_for(&explicit), Some(PathBuf::from("/tmp/r")));
        // No repository known: a pinned version, still by coordinates.
        assert_eq!(
            plugin_goal("dependency:build-classpath", None, None),
            "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath"
        );
    }

    /// Two attached projects list `/a/tools/shared`; only `/b` still has its module linked.
    #[test]
    fn an_attached_projects_reactors_do_not_follow_the_modules_of_another() {
        let project = |owner: &str, dir: &str, modules: &[&str], aggregated| MavenProject {
            project_root: Some(owner.into()),
            pom: format!("{dir}/pom.xml"),
            dir: dir.into(),
            modules: modules.iter().map(|m| format!("{m}/pom.xml")).collect(),
            aggregated,
            ..MavenProject::default()
        };
        let model = MavenModel {
            projects: vec![
                project("/a", "/a/tools", &["/a/tools/shared"], false),
                project("/a", "/a/tools/shared", &[], true),
                project("/b", "/b/top", &["/a/tools/shared"], false),
                project("/b", "/a/tools/shared", &["/a/tools/leaf"], true),
                project("/b", "/a/tools/leaf", &[], true),
            ],
            ..MavenModel::default()
        };
        let dirs = reactor_dirs(&model, Path::new("/window"));
        let of = |owner: &str, dir: &str| {
            dirs.get(&(owner.into(), format!("{dir}/pom.xml").into())).map(|dir| dir.to_string_lossy().into_owned())
        };
        assert_eq!(of("/a", "/a/tools/shared").as_deref(), Some("/a/tools"));
        assert_eq!(of("/a", "/a/tools/leaf"), None);
        assert_eq!(of("/b", "/a/tools/leaf").as_deref(), Some("/b/top"));
    }

    #[test]
    fn effective_pom_goals_come_from_the_local_repository_it_is_given() {
        let tmp = tempfile::tempdir().unwrap();
        write_plugin_jar(tmp.path(), "org.apache.maven.plugins", "maven-demo-plugin", "1.0", "", &["run", "help"]);
        let text = "<project><groupId>g</groupId><artifactId>a</artifactId><build><plugins>\
            <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-demo-plugin</artifactId>\
            <version>1.0</version><executions><execution><goals><goal>run</goal></goals></execution></executions>\
            </plugin></plugins></build></project>";
        let with_repo = parse_effective_pom_in(text, Some(tmp.path()));
        assert_eq!(with_repo[0].1[0].goals, ["help", "run"], "the jar's own goals come first");
        // Without that repository the plugin is unknown: only what the project binds.
        assert_eq!(parse_effective_pom(text)[0].1[0].goals, ["run"]);
    }

    #[test]
    fn a_snapshot_plugin_is_found_by_its_timestamped_jar() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("g/p/maven-demo-plugin/1.0-SNAPSHOT");
        std::fs::create_dir_all(&dir).unwrap();
        let descriptor = "<plugin><mojos><mojo><goal>run</goal></mojo></mojos></plugin>";
        let file = std::fs::File::create(dir.join("maven-demo-plugin-1.0-20240101.120000-3.jar")).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file("META-INF/maven/plugin.xml", zip::write::SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut zip, descriptor.as_bytes()).unwrap();
        zip.finish().unwrap();
        // A sibling sources jar must not win.
        std::fs::File::create(dir.join("maven-demo-plugin-1.0-20240101.120000-3-sources.jar")).unwrap();
        let p = plugin("g.p", "maven-demo-plugin", Some("1.0-SNAPSHOT".into()), &[], Some(tmp.path()));
        assert_eq!(p.goals, ["run"]);
    }

    #[test]
    fn a_plugin_without_its_jar_keeps_the_table_and_the_bound_goals() {
        let tmp = tempfile::tempdir().unwrap();
        let p = plugin(
            "org.apache.maven.plugins",
            "maven-checkstyle-plugin",
            Some("3.3.1".into()),
            &["check".to_owned()],
            Some(tmp.path()),
        );
        assert_eq!(p.goals, ["check"], "nothing beyond what the project binds");
        let known =
            plugin("org.apache.maven.plugins", "maven-compiler-plugin", Some("3.13.0".into()), &[], Some(tmp.path()));
        assert_eq!(known.goals, ["compile", "help", "testCompile"], "the common plugins keep their table");
    }

    #[test]
    fn launch_inputs_skip_generated_sources_under_the_project_build_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            "<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version>\
             <packaging>pom</packaging><modules><module>app</module></modules></project>",
        );
        write(
            root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
               <artifactId>app</artifactId><build><plugins><plugin>
                 <groupId>org.codehaus.mojo</groupId><artifactId>build-helper-maven-plugin</artifactId>
                 <executions><execution><configuration><sources>
                   <source>${project.build.directory}/generated-sources/java</source>
                 </sources></configuration></execution></executions>
               </plugin></plugins></build></project>"#,
        );
        let model = load_with_repo(root, None);
        let projects: Vec<&MavenProject> = model.projects.iter().collect();
        let inputs = launch_inputs(root, &projects, None).expect("portable launch inputs");
        assert!(!inputs.contains(&root.join("app/target/generated-sources/java")), "{inputs:?}");
        assert!(inputs.contains(&root.join("app/src")), "conventional sources stay fingerprinted");
    }

    #[test]
    fn launch_inputs_expand_user_home_in_file_activation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>app</artifactId><version>1</version>
               <profiles><profile><id>home</id><activation><file>
                 <missing>${user.home}/.openidea-launch-inputs-absent</missing>
               </file></activation></profile></profiles></project>"#,
        );
        let model = load_with_repo(root, None);
        let projects: Vec<&MavenProject> = model.projects.iter().collect();
        let inputs = launch_inputs(root, &projects, None).expect("user.home resolves like activation does");
        let home = dirs::home_dir().unwrap();
        assert!(inputs.contains(&home.join(".openidea-launch-inputs-absent")), "{inputs:?}");
    }

    #[test]
    fn launch_inputs_disable_reuse_for_file_activation_on_the_build_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>app</artifactId><version>1</version>
               <build><directory>${project.basedir}/custom-build</directory></build>
               <profiles><profile><id>generated</id><activation><file>
                 <exists>${project.build.directory}/enable-profile</exists>
               </file></activation></profile></profiles></project>"#,
        );
        let model = load_with_repo(root, None);
        let projects: Vec<&MavenProject> = model.projects.iter().collect();
        assert!(launch_inputs(root, &projects, None).is_none());
    }

    fn write(dir: &Path, rel: &str, text: &str) {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    const PARENT: &str = r#"<project>
      <groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version>
      <packaging>pom</packaging><name>${project.artifactId} build</name>
      <modules><module>core</module><module>app</module></modules>
      <properties><junit.version>5.10.2</junit.version><maven.compiler.release>21</maven.compiler.release></properties>
      <dependencyManagement><dependencies>
        <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>${junit.version}</version><scope>test</scope></dependency>
      </dependencies></dependencyManagement>
      <build><pluginManagement><plugins>
        <plugin><artifactId>maven-surefire-plugin</artifactId><version>3.2.5</version></plugin>
      </plugins></pluginManagement></build>
      <profiles>
        <profile><id>dev</id><activation><activeByDefault>true</activeByDefault></activation></profile>
        <profile><id>extra</id><modules><module>extra</module></modules></profile>
      </profiles>
    </project>"#;

    #[test]
    fn maven_4_subprojects_are_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project xmlns="http://maven.apache.org/POM/4.1.0"><modelVersion>4.1.0</modelVersion>
              <groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging>
              <subprojects><subproject>core</subproject></subprojects>
              <profiles><profile><id>extra</id><subprojects><subproject>extra</subproject></subprojects></profile></profiles>
            </project>"#,
        );
        write(root, "core/pom.xml", "<project><artifactId>core</artifactId></project>");
        write(root, "extra/pom.xml", "<project><artifactId>extra</artifactId></project>");
        let model = load_with_repo(root, None);
        assert_eq!(model.projects[0].modules, ["core/pom.xml"]);
        assert!(model.projects.iter().any(|p| p.pom == "core/pom.xml" && p.aggregated));
    }

    /// Maven reads `/core` below the folder of the POM, not from the root of the file system.
    #[test]
    fn pom_paths_with_a_leading_separator_are_relative_to_the_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let above = ide_core::canonicalize(tmp.path()).unwrap();
        let root = above.join("project");
        write(
            &above,
            "parent/pom.xml",
            "<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging>\
             <properties><maven.compiler.release>17</maven.compiler.release></properties></project>",
        );
        write(
            &root,
            "pom.xml",
            r"<project><groupId>demo</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>
              <modules><module>/core</module><module>//nested/web</module><module>\tools\cli</module></modules></project>",
        );
        write(
            &root,
            "core/pom.xml",
            "<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version>\
             <relativePath>/../../parent/pom.xml</relativePath></parent><artifactId>core</artifactId></project>",
        );
        write(&root, "nested/web/pom.xml", "<project><artifactId>web</artifactId></project>");
        write(&root, "tools/cli/pom.xml", "<project><artifactId>cli</artifactId></project>");

        let model = load_with_repo(&root, None);
        assert_eq!(model.projects[0].modules, ["core/pom.xml", "nested/web/pom.xml", "tools/cli/pom.xml"]);
        let core = model.projects.iter().find(|p| p.artifact_id == "core").unwrap();
        assert_eq!(core.java_version, Some(17), "the parent at `relativePath`");
        let members = reactor_member_dirs(&root, &ProfileActivation::default());
        assert!(["core", "nested/web", "tools/cli"].iter().all(|dir| members.contains(&root.join(dir))), "{members:?}");
    }

    #[test]
    fn modules_inherit_the_compiler_level_of_the_parent_plugin_configuration() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let parent = |build: &str| {
            format!(
                r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging>
                  <modules><module>core</module><module>app</module></modules>
                  <properties><jdk>17</jdk></properties>{build}</project>"#
            )
        };
        let child = |name: &str, build: &str| {
            format!(
                r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
                  <artifactId>{name}</artifactId>{build}</project>"#
            )
        };
        let compiler = |level: &str| {
            format!(
                "<plugin><artifactId>maven-compiler-plugin</artifactId><configuration><source>{level}</source></configuration></plugin>"
            )
        };
        let versions = |model: &MavenModel| -> Vec<(String, Option<u32>)> {
            model.projects.iter().map(|p| (p.pom.clone(), p.java_version)).collect()
        };
        let app_build = format!("<build><plugins>{}</plugins></build>", compiler("21"));
        write(root, "core/pom.xml", &child("core", ""));
        write(root, "app/pom.xml", &child("app", &app_build));
        for build in [
            format!("<build><pluginManagement><plugins>{}</plugins></pluginManagement></build>", compiler("${jdk}")),
            format!("<build><plugins>{}</plugins></build>", compiler("1.8")),
        ] {
            write(root, "pom.xml", &parent(&build));
            let expected = if build.contains("1.8") { 8 } else { 17 };
            assert_eq!(
                versions(&load_with_repo(root, None)),
                [
                    ("pom.xml".to_owned(), Some(expected)),
                    ("core/pom.xml".to_owned(), Some(expected)),
                    ("app/pom.xml".to_owned(), Some(21)),
                ],
                "{build}"
            );
        }
    }

    #[test]
    fn maven_config_defines_override_pom_and_active_profile_properties() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project>
              <groupId>demo</groupId><artifactId>app</artifactId><version>${revision}</version>
              <properties><revision>1.0</revision><maven.compiler.release>8</maven.compiler.release></properties>
              <profiles><profile><id>ci</id><properties><revision>1.1</revision></properties></profile></profiles>
            </project>"#,
        );
        let model = |config: &str| {
            write(root, ".mvn/maven.config", config);
            let project = &load_with_repo(root, None).projects[0];
            (project.version.clone(), project.java_version)
        };
        assert_eq!(model("-Pci\n-Drevision=2.0\n-Dmaven.compiler.release=11\n"), ("2.0".into(), Some(11)));
        assert_eq!(model("-Pci\n"), ("1.1".into(), Some(8)));
    }

    #[test]
    fn maven_config_defines_select_the_same_modules_in_the_model_and_reactor() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project>
              <artifactId>root</artifactId><packaging>pom</packaging>
              <properties><module.dir>missing</module.dir></properties>
              <modules><module>${module.dir}</module></modules>
            </project>"#,
        );
        write(root, "child/pom.xml", "<project><artifactId>child</artifactId><version>${revision}</version></project>");
        write(root, ".mvn/maven.config", "-Dmodule.dir=child\n-Drevision=2.0\n");
        let members = reactor_member_dirs(root, &ProfileActivation::default());
        assert!(members.contains(&ide_core::canonicalize(root.join("child")).unwrap()));
        let model = load_with_repo(root, None);
        assert_eq!(model.projects[0].modules, ["child/pom.xml"]);
        assert_eq!(model.projects[1].version, "2.0");
    }

    #[test]
    fn profile_files_use_the_multi_module_directory_above_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let app = root.join("app");
        write(root, ".mvn/maven.config", "");
        write(
            &app,
            "pom.xml",
            r#"<project><artifactId>app</artifactId><packaging>pom</packaging><profiles>
              <profile><id>extra</id><activation><file>
                <exists>${maven.multiModuleProjectDirectory}/enable-extra</exists>
              </file></activation><modules><module>extra</module></modules></profile>
            </profiles></project>"#,
        );
        write(&app, "extra/pom.xml", "<project><artifactId>extra</artifactId></project>");
        let extra = ide_core::canonicalize(app.join("extra")).unwrap();
        let members = || reactor_member_dirs(&app, &ProfileActivation::default());
        assert!(!members().contains(&extra));
        write(root, "enable-extra", "");
        assert!(members().contains(&extra));
        assert_eq!(load_with_repo(&app, None).projects[0].modules, ["extra/pom.xml"]);
    }

    #[test]
    fn the_compiler_plugin_decides_the_java_level_before_the_properties() {
        let tmp = tempfile::tempdir().unwrap();
        let plugins = |config: &str| {
            format!(
                "<plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration>{config}</configuration></plugin></plugins>"
            )
        };
        let build = |config: &str| format!("<build>{}</build>", plugins(config));
        let managed = |config: &str| format!("<build><pluginManagement>{}</pluginManagement></build>", plugins(config));
        let properties = |props: &str| format!("<properties>{props}</properties>");
        // spring-boot-starter-parent passes `java.version` on as `maven.compiler.release`.
        let boot = properties(
            "<java.version>17</java.version><maven.compiler.release>${java.version}</maven.compiler.release>",
        );
        let parent = |content: &str| {
            format!(
                "<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging>\
                 <modules><module>app</module></modules>{content}</project>"
            )
        };
        let module = |parent: &str, content: &str| {
            format!("<project>{parent}<artifactId>app</artifactId><version>1</version>{content}</project>")
        };
        let local = "<parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>";
        let unknown = "<parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId>\
                       <version>3.4.1</version><relativePath/></parent>";
        // (parent, module): what `mvn compile` passes to javac for each, with the parent in the project.
        let cases = [
            (boot.clone(), module(local, &build("<release>21</release>"))),
            (
                managed("<release>21</release>"),
                module(local, &properties("<maven.compiler.release>17</maven.compiler.release>")),
            ),
            (
                properties("<maven.compiler.release>17</maven.compiler.release>"),
                module(local, &build("<source>11</source><target>11</target>")),
            ),
            (build("<release>17</release>"), module(local, &build("<source>21</source>"))),
            (
                properties("<java.version>17</java.version>"),
                module(local, &properties("<maven.compiler.source>11</maven.compiler.source>")),
            ),
            (properties("<java.version>17</java.version>"), module(local, "")),
            // Before its parent is downloaded, `java.version` is all there is to go by.
            (String::new(), module(unknown, &properties("<java.version>17</java.version>"))),
        ];
        let mut levels = Vec::new();
        for (i, (parent_content, module)) in cases.iter().enumerate() {
            let root = tmp.path().join(i.to_string());
            write(&root, "pom.xml", &parent(parent_content));
            write(&root, "app/pom.xml", module);
            levels.push(load_with_repo(&root, None).projects.iter().find(|p| p.dir == "app").unwrap().java_version);
        }
        assert_eq!(levels, [Some(21), Some(21), Some(17), Some(17), Some(11), None, Some(17)]);
    }

    #[test]
    fn source_encoding_comes_from_the_pom_properties_and_is_inherited() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version>
              <packaging>pom</packaging><modules><module>legacy</module><module>modern</module></modules>
              <properties><legacy.charset>ISO-8859-15</legacy.charset>
                <project.build.sourceEncoding>${legacy.charset}</project.build.sourceEncoding></properties>
            </project>"#,
        );
        write(
            root,
            "legacy/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
              <artifactId>legacy</artifactId></project>"#,
        );
        write(
            root,
            "modern/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
              <artifactId>modern</artifactId>
              <properties><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties></project>"#,
        );
        write(
            root,
            "plain/pom.xml",
            r#"<project><artifactId>plain</artifactId>
              <properties><project.build.sourceEncoding>${undefined.charset}</project.build.sourceEncoding></properties></project>"#,
        );
        let encodings = |root: &Path| -> Vec<(String, Option<String>)> {
            load_with_repo(root, None).projects.into_iter().map(|p| (p.dir, p.source_encoding)).collect()
        };
        assert_eq!(
            encodings(root),
            [
                (String::new(), Some("ISO-8859-15".to_owned())),
                ("legacy".to_owned(), Some("ISO-8859-15".to_owned())),
                ("modern".to_owned(), Some("UTF-8".to_owned())),
            ]
        );
        assert_eq!(encodings(&root.join("plain")), [(String::new(), None)]);
        assert_eq!(encodings(&root.join("legacy")), [(String::new(), Some("ISO-8859-15".to_owned()))]);
        write(root, "bare/pom.xml", "<project><artifactId>bare</artifactId></project>");
        assert_eq!(encodings(&root.join("bare")), [(String::new(), None)]);
    }

    #[test]
    fn cache_inputs_follow_the_relative_parent_chain_of_retained_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("reactor");
        write(
            &base,
            "shared/pom.xml",
            "<project><groupId>g</groupId><artifactId>shared</artifactId><version>1</version></project>",
        );
        write(
            &root,
            "pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>shared</artifactId><version>1</version>\
            <relativePath>../shared</relativePath></parent><artifactId>parent</artifactId><packaging>pom</packaging>\
            <modules><module>a</module><module>b</module></modules></project>",
        );
        for name in ["a", "b"] {
            write(
                &root,
                &format!("{name}/pom.xml"),
                &format!(
                    "<project><parent><groupId>g</groupId><artifactId>parent</artifactId>\
                <version>1</version></parent><artifactId>{name}</artifactId></project>"
                ),
            );
        }
        let mut model = load_with_repo(&root, None);
        let files = build_files(&root, &model);
        assert_eq!(files.len(), 4);
        assert!(files.contains(&base.join("shared/pom.xml")));
        model.projects.retain(|p| p.artifact_id == "a");
        model.refresh_parent_files();
        let files = build_files(&root, &model);
        assert_eq!(files.len(), 3);
        assert!(files.contains(&root.join("pom.xml")));
        assert!(files.contains(&base.join("shared/pom.xml")));
        model.projects.clear();
        model.refresh_parent_files();
        assert!(build_files(&root, &model).is_empty());
    }

    #[test]
    fn cache_inputs_follow_a_relative_parent_chain_past_the_model_depth() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        // p0 at the top, p11 under it, and the module inheriting p11.
        let mut dir = base.clone();
        for level in 0..12 {
            let parent = if level == 0 {
                String::new()
            } else {
                format!(
                    "<parent><groupId>g</groupId><artifactId>p{}</artifactId><version>1</version></parent>",
                    level - 1
                )
            };
            write(
                &dir,
                "pom.xml",
                &format!(
                    "<project>{parent}<groupId>g</groupId><artifactId>p{level}</artifactId><version>1</version></project>"
                ),
            );
            dir.push(format!("l{level}"));
        }
        write(
            &dir,
            "pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>p11</artifactId><version>1</version></parent>\
            <artifactId>m</artifactId></project>",
        );
        let files = build_files(&dir, &load_with_repo(&dir, None));
        assert_eq!(files.len(), 13, "{files:?}");
        assert!(files.contains(&base.join("pom.xml")), "{files:?}");
    }

    #[test]
    fn an_imported_bom_missing_from_the_repository_is_an_untracked_input() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let pom = |deps: &str| {
            format!(
                "<project><groupId>g</groupId><artifactId>app</artifactId><version>1</version>\
                <dependencyManagement><dependencies>{deps}</dependencies></dependencyManagement></project>"
            )
        };
        write(&root, "pom.xml", &pom(""));
        let repo = tmp.path().join("repo");
        assert!(!load_with_repo(&root, Some(repo.clone())).untracked_inputs);
        write(
            &root,
            "pom.xml",
            &pom("<dependency><groupId>g</groupId><artifactId>bom</artifactId><version>1</version>\
                <type>pom</type><scope>import</scope></dependency>"),
        );
        assert!(load_with_repo(&root, Some(repo.clone())).untracked_inputs);
        // Found in the repository it is still read from outside the hashed POMs.
        write(
            &repo,
            "g/bom/1/bom-1.pom",
            "<project><groupId>g</groupId><artifactId>bom</artifactId><version>1</version></project>",
        );
        let model = load_with_repo(&root, Some(repo));
        assert!(model.untracked_inputs);
    }

    #[test]
    fn a_property_in_a_managed_scope_can_import_a_bom() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let repo = tmp.path().join("repo");
        write(
            &root,
            "pom.xml",
            "<project><groupId>g</groupId><artifactId>app</artifactId><version>1</version>\
             <properties><bom.scope>import</bom.scope></properties>\
             <dependencyManagement><dependencies><dependency>\
             <groupId>g</groupId><artifactId>bom</artifactId><version>1</version>\
             <type>pom</type><scope>${bom.scope}</scope></dependency></dependencies></dependencyManagement></project>",
        );
        assert!(load_with_repo(&root, Some(repo.clone())).untracked_inputs);
        write(
            &repo,
            "g/bom/1/bom-1.pom",
            "<project><groupId>g</groupId><artifactId>bom</artifactId><version>1</version></project>",
        );
        assert!(load_with_repo(&root, Some(repo)).untracked_inputs);
    }

    #[test]
    fn a_profile_activated_by_a_file_is_an_untracked_input() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        write(
            &root,
            "pom.xml",
            "<project><groupId>g</groupId><artifactId>app</artifactId><version>1</version><profiles><profile>\
            <id>extra</id><activation><file><exists>../other/extra/pom.xml</exists></file></activation>\
            </profile></profiles></project>",
        );
        assert!(load_with_repo(&root, None).untracked_inputs);
    }

    #[test]
    fn maven_options_in_dot_mvn_are_listed_while_they_exist() {
        for name in ["maven.config", "extensions.xml", "jvm.config"] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().join("app");
            write(
                &root,
                "pom.xml",
                "<project><groupId>g</groupId><artifactId>app</artifactId><version>1</version></project>",
            );
            write(&root, ".mvn/wrapper/maven-wrapper.properties", "");
            assert!(load_with_repo(&root, None).option_files.is_empty(), "{name}");
            write(&root, &format!(".mvn/{name}"), "");
            let model = load_with_repo(&root, None);
            assert!(!model.untracked_inputs, "{name}");
            assert_eq!(model.option_files, [root.join(".mvn").join(name)], "{name}");
            assert_eq!(build_files(&root, &model), [root.join("pom.xml")], "{name}");
        }
    }

    #[test]
    fn other_projects_are_read_only_for_a_missing_parent() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let write = |path: &str, text: String| {
            std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
            std::fs::write(root.join(path), text).unwrap();
        };
        let pom = |id: &str, rest: &str| {
            format!("<project><groupId>g</groupId><artifactId>{id}</artifactId><version>1</version>{rest}</project>")
        };
        let child = |parent: &str, rest: &str| {
            let parent = format!(
                "<parent><groupId>g</groupId><artifactId>{parent}</artifactId><version>1</version>{rest}</parent>"
            );
            pom("app", &parent)
        };
        write("repo/g/installed/1/installed-1.pom", pom("installed", "<packaging>pom</packaging>"));
        write("near/pom.xml", pom("near", "<packaging>pom</packaging>"));
        let reads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load = |text: String| {
            write("app/pom.xml", text);
            let count = reads.clone();
            let others = OpenParents::new(move || {
                count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Vec::new()
            });
            let (app, tops) = (root.join("app"), vec![root.join("app/pom.xml")]);
            let repo = Some(root.join("repo"));
            load_from_poms(&app, repo, &ProfileActivation::default(), &Default::default(), tops, &others);
            reads.swap(0, std::sync::atomic::Ordering::Relaxed)
        };
        assert_eq!(load(pom("app", "")), 0);
        assert_eq!(load(child("installed", "<relativePath/>")), 0);
        write("pom.xml", pom("installed", "<packaging>pom</packaging>"));
        assert_eq!(load(child("installed", "<relativePath/>")), 0);
        assert_eq!(load(child("near", "<relativePath>../near/pom.xml</relativePath>")), 0);
        assert_eq!(load(child("missing", "<relativePath/>")), 1);
    }

    #[test]
    fn cache_inputs_stop_at_a_relative_parent_cycle() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("r");
        write(
            &root,
            "pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>b</artifactId><version>1</version>\
            <relativePath>b/pom.xml</relativePath></parent><artifactId>a</artifactId></project>",
        );
        write(
            &root,
            "b/pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>a</artifactId><version>1</version>\
            <relativePath>../pom.xml</relativePath></parent><artifactId>b</artifactId></project>",
        );
        let model = load_with_repo(&root, None);
        assert_eq!(model.parent_poms["pom.xml"], [(root.join("b/pom.xml"), None)]);
        assert_eq!(build_files(&root, &model), [root.join("pom.xml"), root.join("b/pom.xml")]);
    }

    #[test]
    fn cache_inputs_skip_relative_parents_of_repository_poms() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        write(
            &repo,
            "g/base/1/base-1.pom",
            "<project><groupId>g</groupId><artifactId>base</artifactId><version>1</version></project>",
        );
        write(
            &repo,
            "g/parent/1/parent-1.pom",
            "<project><parent><groupId>g</groupId><artifactId>base</artifactId><version>1</version>\
            <relativePath>../../base/1/base-1.pom</relativePath></parent><artifactId>parent</artifactId></project>",
        );
        let root = tmp.path().join("app");
        write(
            &root,
            "pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>\
            <relativePath/></parent><artifactId>app</artifactId></project>",
        );
        let model = load_with_repo(&root, Some(repo));
        assert_eq!(build_files(&root, &model), [root.join("pom.xml")]);
    }

    #[test]
    fn cache_inputs_skip_a_relative_parent_of_another_version() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            tmp.path(),
            "shared/pom.xml",
            "<project><groupId>g</groupId><artifactId>parent</artifactId><version>2</version></project>",
        );
        let root = tmp.path().join("app");
        write(
            &root,
            "pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>\
            <relativePath>../shared</relativePath></parent><artifactId>app</artifactId></project>",
        );
        assert_eq!(build_files(&root, &load_with_repo(&root, None)), [root.join("pom.xml")]);
    }

    #[cfg(unix)]
    #[test]
    fn cache_inputs_take_the_parent_of_a_symlinked_module_lexically() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let coords = "<groupId>g</groupId><artifactId>root</artifactId><version>1</version>";
        write(
            &base,
            "reactor/pom.xml",
            &format!("<project>{coords}<packaging>pom</packaging><modules><module>module</module></modules></project>"),
        );
        write(&base, "external/pom.xml", &format!("<project>{coords}<packaging>pom</packaging></project>"));
        write(
            &base,
            "external/child/pom.xml",
            &format!("<project><parent>{coords}</parent><artifactId>child</artifactId></project>"),
        );
        std::os::unix::fs::symlink(base.join("external/child"), base.join("reactor/module")).unwrap();
        let root = base.join("reactor");
        let files = build_files(&root, &load_with_repo(&root, None));
        assert!(!files.contains(&base.join("external/pom.xml")), "{files:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_module_takes_the_relative_parent_next_to_the_link() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        write(
            &base,
            "reactor/pom.xml",
            "<project><groupId>g</groupId><artifactId>agg</artifactId><version>1</version>\
            <packaging>pom</packaging><modules><module>module</module></modules></project>",
        );
        // Next to the link: Maven reads it, and goes on to its own parent.
        write(
            &base,
            "shared/pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>top</artifactId><version>1</version>\
            <relativePath>../top</relativePath></parent><artifactId>p</artifactId><version>1</version></project>",
        );
        write(
            &base,
            "top/pom.xml",
            "<project><groupId>g</groupId><artifactId>top</artifactId><version>1</version></project>",
        );
        // Next to the link target, with another version.
        write(
            &base,
            "external/shared/pom.xml",
            "<project><groupId>g</groupId><artifactId>p</artifactId><version>2</version></project>",
        );
        write(
            &base,
            "external/deep/child/pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>p</artifactId><version>1</version>\
            <relativePath>../../shared/pom.xml</relativePath></parent><artifactId>child</artifactId></project>",
        );
        std::os::unix::fs::symlink(base.join("external/deep/child"), base.join("reactor/module")).unwrap();
        let root = base.join("reactor");
        let model = load_with_repo(&root, None);
        let files = build_files(&root, &model);
        assert!(files.contains(&base.join("shared/pom.xml")), "{files:?}");
        assert!(files.contains(&base.join("top/pom.xml")), "{files:?}");
        assert!(!files.contains(&base.join("external/shared/pom.xml")), "{files:?}");
        // The model reads the parent through the link, but Maven reads the lexical path, which is hashed.
        assert!(!model.untracked_inputs);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_module_skips_a_parent_only_next_to_the_link() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        write(
            &base,
            "reactor/pom.xml",
            "<project><groupId>g</groupId><artifactId>agg</artifactId><version>1</version>\
            <packaging>pom</packaging><modules><module>module</module></modules></project>",
        );
        write(
            &base,
            "shared/pom.xml",
            "<project><groupId>g</groupId><artifactId>p</artifactId><version>1</version></project>",
        );
        write(
            &base,
            "external/deep/child/pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>p</artifactId><version>1</version>\
            <relativePath>../../shared/pom.xml</relativePath></parent><artifactId>child</artifactId></project>",
        );
        std::os::unix::fs::symlink(base.join("external/deep/child"), base.join("reactor/module")).unwrap();
        let root = base.join("reactor");
        // Maven then takes the parent from the repository.
        write(
            &base,
            "repo/g/p/1/p-1.pom",
            "<project><groupId>g</groupId><artifactId>p</artifactId><version>1</version></project>",
        );
        let files = build_files(&root, &load_with_repo(&root, Some(base.join("repo"))));
        assert!(!files.contains(&base.join("shared/pom.xml")), "{files:?}");
    }

    #[test]
    fn cache_inputs_include_a_relative_parent_declared_with_a_version_range() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            tmp.path(),
            "shared/pom.xml",
            "<project><groupId>g</groupId><artifactId>parent</artifactId><version>1.5</version><packaging>pom</packaging></project>",
        );
        let root = tmp.path().join("app");
        write(
            &root,
            "pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>[1,2)</version>\
            <relativePath>../shared</relativePath></parent><artifactId>app</artifactId><version>1</version></project>",
        );
        let files = build_files(&root, &load_with_repo(&root, None));
        assert!(files.contains(&tmp.path().join("shared/pom.xml")), "{files:?}");
    }

    #[cfg(unix)]
    #[test]
    fn cache_inputs_skip_a_lexical_parent_that_is_not_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        write(
            &base,
            "ext/parent.xml",
            "<project><groupId>g</groupId><artifactId>p</artifactId><version>1</version></project>",
        );
        std::fs::create_dir_all(base.join("ext/nested")).unwrap();
        write(
            &base,
            "app/pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>p</artifactId><version>1</version>\
            <relativePath>link/../parent.xml</relativePath></parent><artifactId>app</artifactId></project>",
        );
        std::os::unix::fs::symlink(base.join("ext/nested"), base.join("app/link")).unwrap();
        // Reading a FIFO with no writer blocks.
        assert!(std::process::Command::new("mkfifo").arg(base.join("app/parent.xml")).status().unwrap().success());
        let root = base.join("app");
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || send.send(build_files(&root, &load_with_repo(&root, None))).unwrap());
        let files = receive.recv_timeout(std::time::Duration::from_secs(20)).expect("load returned");
        assert!(!files.contains(&base.join("app/parent.xml")), "{files:?}");
    }

    #[test]
    fn cache_inputs_take_a_relative_parent_written_with_backslashes() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            tmp.path(),
            "shared/pom.xml",
            "<project><groupId>g</groupId><artifactId>parent</artifactId><version>1</version></project>",
        );
        let root = tmp.path().join("app");
        write(
            &root,
            "pom.xml",
            r"<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>
            <relativePath>..\shared\pom.xml</relativePath></parent><artifactId>app</artifactId></project>",
        );
        let files = build_files(&root, &load_with_repo(&root, None));
        assert!(files.contains(&tmp.path().join("shared/pom.xml")), "{files:?}");
    }

    #[cfg(unix)]
    #[test]
    fn cache_inputs_through_a_symlinked_root_list_each_pom_once() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        write(
            &real,
            "pom.xml",
            "<project><groupId>g</groupId><artifactId>root</artifactId><version>1</version>\
            <packaging>pom</packaging><modules><module>a</module></modules></project>",
        );
        write(
            &real,
            "a/pom.xml",
            "<project><parent><groupId>g</groupId><artifactId>root</artifactId><version>1</version></parent>\
            <artifactId>a</artifactId></project>",
        );
        let alias = tmp.path().join("alias");
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        assert_eq!(build_files(&alias, &load_with_repo(&alias, None)).len(), 2);
    }

    #[test]
    fn parent_coordinate_aliases_resolve_in_imported_dependencies() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = "<groupId>org.sample</groupId><artifactId>family</artifactId><version>1.0</version>";
        let props = "<properties><parent.groupId>org.alt</parent.groupId><parent.artifactId>suite</parent.artifactId>\
            <parent.version>2.0</parent.version></properties>";
        for (properties, expected) in
            [("", ("org.sample", "family-core", "1.0")), (props, ("org.alt", "suite-core", "2.0"))]
        {
            let child = format!(
                "<project><parent>{parent}</parent><artifactId>app</artifactId>{properties}\
                 <dependencies><dependency><groupId>${{parent.groupId}}</groupId>\
                 <artifactId>${{parent.artifactId}}-core</artifactId><version>${{parent.version}}</version>\
                 </dependency></dependencies></project>"
            );
            write_parent_child(tmp.path(), &format!("<project>{parent}<packaging>pom</packaging></project>"), &child);
            let model = load_with_repo(&tmp.path().join("app"), None);
            let dep = &model.projects[0].dependencies[0];
            assert_eq!((dep.group_id.as_str(), dep.artifact_id.as_str(), dep.version.as_deref().unwrap()), expected);
        }
    }

    #[test]
    fn interpolates_optional_before_reading_the_dependency_flag() {
        let tmp = tempfile::tempdir().unwrap();
        let pom = r#"<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>app</artifactId><version>1</version>
              <properties><opt.in>true</opt.in><opt.out>false</opt.out></properties>
              <dependencies>
                <dependency><groupId>g</groupId><artifactId>a</artifactId><version>1</version><optional>${opt.in}</optional></dependency>
                <dependency><groupId>g</groupId><artifactId>b</artifactId><version>1</version><optional>${opt.out}</optional></dependency>
                <dependency><groupId>g</groupId><artifactId>c</artifactId><version>1</version><optional>TRUE</optional></dependency>
                <dependency><groupId>g</groupId><artifactId>d</artifactId><version>1</version></dependency>
              </dependencies>
            </project>"#;
        write(tmp.path(), "pom.xml", pom);
        let model = load_with_repo(tmp.path(), None);
        let flags = |deps: &[MavenDependency]| deps.iter().map(|d| d.optional).collect::<Vec<_>>();
        assert_eq!(flags(&model.projects[0].dependencies), [true, false, true, false]);

        let effective = pom.replace("${opt.in}", "true").replace("${opt.out}", "false");
        assert_eq!(flags(&parse_effective_pom(&effective)[0].2), [true, false, true, false]);
    }

    #[test]
    fn interpolates_dependency_keys_before_looking_up_managed_versions_and_scopes() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            tmp.path(),
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>app</artifactId><version>1</version>
              <properties><platform>linux</platform><lib.type>jar</lib.type></properties>
              <dependencyManagement><dependencies><dependency>
                <groupId>${project.groupId}</groupId><artifactId>native</artifactId><classifier>linux</classifier>
                <version>2</version><scope>runtime</scope>
              </dependency></dependencies></dependencyManagement>
              <dependencies>
                <dependency><groupId>demo</groupId><artifactId>native</artifactId>
                  <type>${lib.type}</type><classifier>${platform}</classifier></dependency>
                <dependency><groupId>demo</groupId><artifactId>native</artifactId><classifier>mac</classifier></dependency>
              </dependencies>
            </project>"#,
        );
        let model = load_with_repo(tmp.path(), None);
        let deps = &model.projects[0].dependencies;
        assert_eq!((deps[0].version.as_deref(), deps[0].scope.as_str()), (Some("2"), "runtime"));
        assert_eq!((deps[0].kind.as_str(), deps[0].classifier.as_deref()), ("jar", Some("linux")));
        assert_eq!((deps[1].version.as_deref(), deps[1].scope.as_str()), (None, "compile"));
    }

    #[test]
    fn interpolates_dependency_keys_in_the_declaring_bom_and_keeps_local_overrides() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        write(
            &repo,
            "g/bom/1/bom-1.pom",
            r#"<project><groupId>g</groupId><artifactId>bom</artifactId><version>1</version><packaging>pom</packaging>
              <properties><platform>linux</platform></properties>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>lib</artifactId><classifier>${platform}</classifier><version>2</version></dependency>
                <dependency><groupId>g</groupId><artifactId>lib</artifactId><classifier>mac</classifier><version>3</version></dependency>
              </dependencies></dependencyManagement>
            </project>"#,
        );
        write(
            tmp.path(),
            "pom.xml",
            r#"<project><groupId>g</groupId><artifactId>app</artifactId><version>1</version>
              <properties><platform>mac</platform></properties>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>bom</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency>
                <dependency><groupId>g</groupId><artifactId>lib</artifactId><classifier>${platform}</classifier><version>4</version></dependency>
              </dependencies></dependencyManagement>
              <dependencies>
                <dependency><groupId>g</groupId><artifactId>lib</artifactId><classifier>linux</classifier></dependency>
                <dependency><groupId>g</groupId><artifactId>lib</artifactId><classifier>mac</classifier></dependency>
              </dependencies>
            </project>"#,
        );
        let model = load_with_repo(tmp.path(), Some(repo));
        let deps = &model.projects[0].dependencies;
        assert_eq!((deps[0].version.as_deref(), deps[1].version.as_deref()), (Some("2"), Some("4")));
    }

    #[test]
    fn imported_bom_interpolates_managed_scope_before_the_consumer() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        write(
            &repo,
            "g/bom/1/bom-1.pom",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>bom</artifactId><version>1</version><packaging>pom</packaging>
              <properties><lib.scope>runtime</lib.scope></properties>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>lib</artifactId><version>2</version><scope>${lib.scope}</scope></dependency>
                <dependency><groupId>g</groupId><artifactId>other</artifactId><version>3</version><scope>${lib.scope}</scope></dependency>
              </dependencies></dependencyManagement>
            </project>"#,
        );
        write(
            tmp.path(),
            "pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>app</artifactId><version>1</version>
              <properties><lib.scope>test</lib.scope></properties>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>bom</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency>
              </dependencies></dependencyManagement>
              <dependencies>
                <dependency><groupId>g</groupId><artifactId>lib</artifactId></dependency>
                <dependency><groupId>g</groupId><artifactId>other</artifactId><scope>provided</scope></dependency>
              </dependencies>
            </project>"#,
        );
        let model = load_with_repo(tmp.path(), Some(repo));
        let deps = &model.projects[0].dependencies;
        assert_eq!(deps[0].scope, "runtime");
        assert_eq!(deps[1].scope, "provided");
    }

    #[test]
    fn multi_module_reactor_without_dot_mvn_shares_parent_and_bom_contexts() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("reactor");
        let repo = tmp.path().join("repo");
        write(
            &repo,
            "g/bom/1/bom-1.pom",
            r#"<project><groupId>g</groupId><artifactId>bom</artifactId><version>1</version><packaging>pom</packaging>
              <properties><lib.ver>2.5</lib.ver></properties>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>lib</artifactId><version>${lib.ver}</version></dependency>
              </dependencies></dependencyManagement>
            </project>"#,
        );
        let module_count = 20usize;
        let modules: String = (0..module_count).map(|i| format!("<module>mod-{i}</module>")).collect();
        write(
            &root,
            "pom.xml",
            &format!(
                r#"<project><groupId>g</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>
                  <dependencyManagement><dependencies>
                    <dependency><groupId>g</groupId><artifactId>bom</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency>
                  </dependencies></dependencyManagement>
                  <modules>{modules}</modules>
                </project>"#
            ),
        );
        for i in 0..module_count {
            write(
                &root,
                &format!("mod-{i}/pom.xml"),
                &format!(
                    r#"<project>
                      <parent><groupId>g</groupId><artifactId>root</artifactId><version>1</version></parent>
                      <artifactId>mod-{i}</artifactId>
                      <dependencies><dependency><groupId>g</groupId><artifactId>lib</artifactId></dependency></dependencies>
                    </project>"#
                ),
            );
        }
        let mut resolver = Resolver::new(Some(repo), ProfileActivation::default());
        let model = load_resolving(&mut resolver, &root, &[], vec![root.join("pom.xml")]);
        assert_eq!(model.projects.len(), module_count + 1);
        for project in &model.projects[1..] {
            assert_eq!(project.dependencies[0].version.as_deref(), Some("2.5"));
        }
        // Only root (for `pom` and `jar`) and the imported BOM (`pom`) are cached; leaf `jar`
        // modules are skipped, and every cached entry shares `ContextScope::Default`.
        assert_eq!(resolver.contexts.len(), 3);
        assert!(resolver.contexts.keys().all(|(_, scope, _)| *scope == ContextScope::Default));
        assert_eq!(resolver.resolved_boms.len(), 1);
    }

    #[test]
    fn module_maven_config_and_per_project_profiles_stay_isolated() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("reactor");
        write(
            &root,
            "pom.xml",
            r#"<project><groupId>g</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>
              <properties><from.config>base</from.config></properties>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>cfg</artifactId><version>${from.config}</version></dependency>
              </dependencies></dependencyManagement>
              <modules><module>a</module><module>b</module><module>c</module></modules>
            </project>"#,
        );
        for name in ["a", "b", "c"] {
            write(
                &root,
                &format!("{name}/pom.xml"),
                &format!(
                    r#"<project>
                      <parent><groupId>g</groupId><artifactId>root</artifactId><version>1</version></parent>
                      <artifactId>{name}</artifactId>
                      <dependencies><dependency><groupId>g</groupId><artifactId>cfg</artifactId></dependency></dependencies>
                    </project>"#
                ),
            );
        }
        write(&root, "a/.mvn/maven.config", "-Dfrom.config=custom\n");

        let mut resolver = Resolver::new(None, ProfileActivation::default());
        let model = load_resolving(&mut resolver, &root, &[], vec![root.join("pom.xml")]);
        let version = |name: &str| {
            model.projects.iter().find(|p| p.artifact_id == name).unwrap().dependencies[0].version.as_deref()
        };
        assert_eq!(version("a"), Some("custom"));
        assert_eq!(version("b"), Some("base"));
        assert_eq!(version("c"), Some("base"));
        // `root` is cached once for `pom` (Default), once for `jar` (Default, shared by `b` and `c`),
        // and once for `jar` (`Config(a/.mvn/maven.config)`).
        assert_eq!(resolver.contexts.len(), 3);

        // Now add a file-activated profile on the root parent: each module gets its own `Project` scope.
        write(
            &root,
            "pom.xml",
            r#"<project><groupId>g</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>
              <properties><from.config>base</from.config><from.file>off</from.file></properties>
              <profiles>
                <profile>
                  <id>flag</id>
                  <activation><file><exists>flag.txt</exists></file></activation>
                  <properties><from.file>on</from.file></properties>
                </profile>
              </profiles>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>cfg</artifactId><version>${from.config}</version></dependency>
                <dependency><groupId>g</groupId><artifactId>file</artifactId><version>${from.file}</version></dependency>
              </dependencies></dependencyManagement>
              <modules><module>a</module><module>b</module><module>c</module></modules>
            </project>"#,
        );
        for name in ["a", "b", "c"] {
            write(
                &root,
                &format!("{name}/pom.xml"),
                &format!(
                    r#"<project>
                      <parent><groupId>g</groupId><artifactId>root</artifactId><version>1</version></parent>
                      <artifactId>{name}</artifactId>
                      <dependencies>
                        <dependency><groupId>g</groupId><artifactId>cfg</artifactId></dependency>
                        <dependency><groupId>g</groupId><artifactId>file</artifactId></dependency>
                      </dependencies>
                    </project>"#
                ),
            );
        }
        write(&root, "b/flag.txt", "");

        let model = load_with_repo(&root, None);
        let versions = |name: &str| {
            let project = model.projects.iter().find(|p| p.artifact_id == name).unwrap();
            (project.dependencies[0].version.as_deref(), project.dependencies[1].version.as_deref())
        };
        assert_eq!(versions("a"), (Some("custom"), Some("off")));
        assert_eq!(versions("b"), (Some("base"), Some("on")));
        assert_eq!(versions("c"), (Some("base"), Some("off")));
    }

    #[test]
    fn cyclic_repository_bom_import_marks_resolver_incomplete() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let repo = tmp.path().join("repo");
        write(
            &repo,
            "g/bom-a/1/bom-a-1.pom",
            r#"<project><groupId>g</groupId><artifactId>bom-a</artifactId><version>1</version><packaging>pom</packaging>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>bom-b</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency>
              </dependencies></dependencyManagement>
            </project>"#,
        );
        write(
            &repo,
            "g/bom-b/1/bom-b-1.pom",
            r#"<project><groupId>g</groupId><artifactId>bom-b</artifactId><version>1</version><packaging>pom</packaging>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>bom-a</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency>
              </dependencies></dependencyManagement>
            </project>"#,
        );
        write(
            &root,
            "pom.xml",
            r#"<project><groupId>g</groupId><artifactId>app</artifactId><version>1</version>
              <dependencyManagement><dependencies>
                <dependency><groupId>g</groupId><artifactId>bom-a</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency>
              </dependencies></dependencyManagement>
            </project>"#,
        );
        let mut resolver = Resolver::new(Some(repo), ProfileActivation::default());
        load_resolving(&mut resolver, &root, &[], vec![root.join("pom.xml")]);
        assert!(resolver.incomplete);
        assert!(resolver.resolved_boms.is_empty());
    }

    #[test]
    fn multi_module_parent_properties_and_managed_versions() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "pom.xml", PARENT);
        write(
            root,
            "core/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
              <artifactId>core</artifactId>
              <dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId></dependency></dependencies>
            </project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
              <artifactId>app</artifactId><name>Demo App</name><packaging>war</packaging>
              <dependencies>
                <dependency><groupId>${project.groupId}</groupId><artifactId>core</artifactId><version>${project.version}</version></dependency>
                <dependency><groupId>x</groupId><artifactId>opt</artifactId><version>2</version><optional>true</optional><scope>provided</scope></dependency>
              </dependencies>
              <build><plugins>
                <plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId>
                  <executions><execution><goals><goal>repackage</goal><goal>custom</goal></goals></execution></executions>
                </plugin>
              </plugins></build>
            </project>"#,
        );
        write(root, "extra/pom.xml", "<project><artifactId>extra</artifactId></project>");
        let model = load_with_repo(root, None);
        let names: Vec<(&str, &str, bool)> =
            model.projects.iter().map(|p| (p.pom.as_str(), p.display_name.as_str(), p.aggregated)).collect();
        assert_eq!(
            names,
            [("pom.xml", "parent build", false), ("core/pom.xml", "core", true), ("app/pom.xml", "Demo App", true)]
        );
        let parent = &model.projects[0];
        assert_eq!(parent.modules, ["core/pom.xml", "app/pom.xml"]);
        assert_eq!(parent.packaging, "pom");
        assert_eq!(parent.dir, "");
        let prefixes: Vec<&str> = parent.plugins.iter().map(|p| p.prefix.as_str()).collect();
        assert_eq!(prefixes, ["clean", "install", "deploy", "site"]);

        let core = &model.projects[1];
        assert_eq!((core.group_id.as_str(), core.version.as_str(), core.dir.as_str()), ("demo", "1.0", "core"));
        assert_eq!(core.parent.as_deref(), Some("demo:parent:1.0"));
        assert_eq!(core.java_version, Some(21));
        let junit = &core.dependencies[0];
        assert_eq!((junit.version.as_deref(), junit.scope.as_str()), (Some("5.10.2"), "test"));
        let surefire = core.plugins.iter().find(|p| p.prefix == "surefire").unwrap();
        assert_eq!(surefire.version.as_deref(), Some("3.2.5"));
        assert_eq!(surefire.goals, ["help", "test"]);
        assert!(core.plugins.iter().any(|p| p.prefix == "jar"));

        let app = &model.projects[2];
        assert_eq!(app.packaging, "war");
        let deps: Vec<(String, Option<String>, String, bool)> = app
            .dependencies
            .iter()
            .map(|d| (d.artifact_id.clone(), d.version.clone(), d.scope.clone(), d.optional))
            .collect();
        assert_eq!(
            deps,
            [
                ("core".into(), Some("1.0".into()), "compile".into(), false),
                ("opt".into(), Some("2".into()), "provided".into(), true)
            ]
        );
        assert_eq!(app.dependencies[0].group_id, "demo");
        let boot = &app.plugins[0];
        assert_eq!((boot.prefix.as_str(), boot.group_id.as_str()), ("spring-boot", "org.springframework.boot"));
        assert!(boot.goals.contains(&"run".to_owned()) && boot.goals.contains(&"custom".to_owned()));
        assert!(boot.goals.windows(2).all(|w| w[0] <= w[1]), "sorted");
        assert!(app.plugins.iter().any(|p| p.prefix == "war") && !app.plugins.iter().any(|p| p.prefix == "jar"));

        let profiles: Vec<(&str, bool)> = model.profiles.iter().map(|p| (p.id.as_str(), p.active_by_default)).collect();
        assert_eq!(profiles, [("dev", true), ("extra", false)]);
        assert_eq!(parent.profiles, ["dev", "extra"]);
        assert_eq!(core.profiles, ["dev", "extra"], "a module inherits its parent's profiles");
        assert!(model.projects.iter().all(|p| p.command == if cfg!(windows) { "mvn.cmd" } else { "mvn" }));
    }

    /// Add Maven Projects: a POM inside the project that no reactor lists becomes an
    /// independent top-level project; one the root reactor lists stays its module.
    #[test]
    fn linked_poms_outside_the_reactor_are_top_level_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            "<project><groupId>demo</groupId><artifactId>main</artifactId><version>1.0</version><packaging>pom</packaging><modules><module>core</module></modules></project>",
        );
        write(
            root,
            "core/pom.xml",
            "<project><groupId>demo</groupId><artifactId>core</artifactId><version>1.0</version></project>",
        );
        write(
            root,
            "stub/pom.xml",
            "<project><groupId>demo</groupId><artifactId>stub</artifactId><version>1.0</version></project>",
        );
        let top = |m: &MavenModel| m.projects.iter().map(|p| (p.dir.clone(), p.aggregated)).collect::<Vec<_>>();

        assert_eq!(top(&load_with_linked(root, None, &[], &[])), [("".into(), false), ("core".into(), true)]);
        let linked: Vec<String> =
            ["stub/pom.xml", "./core/pom.xml", "../outside/pom.xml", "missing/pom.xml"].map(String::from).into();
        assert_eq!(
            top(&load_with_linked(root, None, &[], &linked)),
            [("".into(), false), ("core".into(), true), ("stub".into(), false)]
        );

        // Deeper than the folder search reaches: only the link makes it a Maven project.
        let deep = tempfile::tempdir().unwrap();
        write(deep.path(), "a/b/c/tool/pom.xml", "<project><artifactId>tool</artifactId></project>");
        let settings = ide_core::settings::MavenSettings {
            linked_projects: vec!["a/b/c/tool/pom.xml".into()],
            ..Default::default()
        };
        assert!(!has_projects(deep.path(), &Default::default()));
        assert!(has_projects(deep.path(), &settings));
        assert_eq!(top(&load_linked(deep.path(), &settings)), [("a/b/c/tool".into(), false)]);
    }

    #[test]
    fn explicitly_linked_alternate_pom_is_loaded_beside_the_default() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "pom.xml", "<project><artifactId>default</artifactId></project>");
        write(root, "pom-xc.xml", "<project><artifactId>alternate</artifactId></project>");
        write(root, "build.xml", "<project><artifactId>other</artifactId></project>");

        let linked = normalize_linked_poms(root, &["./pom-xc.xml".into(), "pom-xc.xml".into(), "build.xml".into()]);
        assert_eq!(linked, ["pom-xc.xml"]);
        let projects = |links: &[String]| {
            load_with_linked(root, None, &[], links).projects.into_iter().map(|p| p.pom).collect::<Vec<_>>()
        };
        assert_eq!(projects(&[]), ["pom.xml"]);
        assert_eq!(projects(&linked), ["pom.xml", "pom-xc.xml"]);
    }

    /// A sibling Maven project is linked beside the opened root. Its reactor, including a
    /// module that points back at the opened project, is read once. Neither POM is rewritten,
    /// and only the linked project's directory is an extra content root — not the common
    /// parent and not a module that lives outside that directory.
    #[test]
    fn external_sibling_keeps_its_directory_and_does_not_edit_poms() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let a = base.join("A");
        let b = base.join("B");
        let c = base.join("C");
        std::fs::create_dir_all(a.join("core")).unwrap();
        std::fs::create_dir_all(b.join("mod")).unwrap();
        std::fs::create_dir_all(&c).unwrap();
        let a_pom = "<project><groupId>demo</groupId><artifactId>a</artifactId><version>1</version><packaging>pom</packaging><modules><module>core</module></modules></project>";
        let b_pom = "<project><groupId>demo</groupId><artifactId>b</artifactId><version>1</version><packaging>pom</packaging><modules><module>mod</module><module>../A</module><module>../C</module><module>.</module></modules></project>";
        let c_pom = "<project><groupId>demo</groupId><artifactId>c</artifactId><version>1</version><modules><module>../B</module></modules></project>";
        std::fs::write(a.join("pom.xml"), a_pom).unwrap();
        std::fs::write(a.join("core/pom.xml"), "<project><artifactId>core</artifactId></project>").unwrap();
        std::fs::write(b.join("pom.xml"), b_pom).unwrap();
        std::fs::write(b.join("mod/pom.xml"), "<project><artifactId>bmod</artifactId></project>").unwrap();
        std::fs::write(c.join("pom.xml"), c_pom).unwrap();
        let wrapper = if cfg!(windows) { "mvnw.cmd" } else { "mvnw" };
        std::fs::write(a.join(wrapper), "#!/bin/sh\n").unwrap();
        std::fs::write(b.join(wrapper), "#!/bin/sh\n").unwrap();
        std::fs::write(base.join(wrapper), "#!/bin/sh\n").unwrap();

        let discovered = load_with_linked(&a, None, &[], &[]);
        assert_eq!(discovered.projects.iter().map(|p| p.artifact_id.as_str()).collect::<Vec<_>>(), ["a", "core"]);

        let stored = vec!["../B/pom.xml".into()];
        let linked = load_with_linked(&a, None, &[], &stored);
        let b_project = linked.projects.iter().find(|p| p.artifact_id == "b").unwrap();
        assert!(!b_project.aggregated);
        assert_eq!(b_project.pom, "../B/pom.xml");
        assert_eq!(ide_core::canonicalize(a.join(&b_project.dir)).unwrap(), b);
        assert_eq!(
            ide_core::canonicalize(&b_project.command).unwrap(),
            ide_core::canonicalize(b.join(wrapper)).unwrap()
        );
        let a_project = linked.projects.iter().find(|p| p.artifact_id == "a").unwrap();
        assert!(!a_project.aggregated);
        assert_eq!(a_project.modules, ["core/pom.xml"]);
        assert_eq!(
            ide_core::canonicalize(&a_project.command).unwrap(),
            ide_core::canonicalize(a.join(wrapper)).unwrap()
        );
        assert_eq!(linked.projects.iter().filter(|p| p.artifact_id == "a").count(), 1);
        assert_eq!(linked.projects.iter().filter(|p| p.artifact_id == "b").count(), 1);
        assert!(linked.projects.iter().any(|p| p.artifact_id == "c" && p.aggregated));
        assert!(linked.projects.iter().any(|p| p.artifact_id == "bmod" && p.aggregated));
        let again = load_with_linked(&a, None, &[], &stored);
        assert_eq!(
            again.projects.iter().map(|p| &p.pom).collect::<Vec<_>>(),
            linked.projects.iter().map(|p| &p.pom).collect::<Vec<_>>()
        );

        let absolute = b.join("pom.xml").to_string_lossy().replace('\\', "/");
        let via_a = a.join("../B/pom.xml").to_string_lossy().replace('\\', "/");
        let normalized = normalize_linked_poms(
            &a,
            &[
                "../B/pom.xml".into(),
                absolute,
                via_a,
                a.join("pom.xml").to_string_lossy().into_owned(),
                b.to_string_lossy().into_owned(),
                "stub/pom.xml".into(),
                "notes.xml".into(),
            ],
        );
        assert_eq!(normalized.len(), 3, "{normalized:?}");
        assert_eq!(
            normalized[0],
            ide_core::canonicalize(b.join("pom.xml")).unwrap().to_string_lossy().replace('\\', "/")
        );
        assert_eq!(normalized[1], "pom.xml");
        assert_eq!(normalized[2], "stub/pom.xml");
        let external_roots = |linked: &[String]| {
            let settings = ide_core::settings::MavenSettings { linked_projects: linked.to_vec(), ..Default::default() };
            crate::maven_external_roots(&a, &base.join("cache"), &settings, true)
        };
        assert_eq!(external_roots(&normalized), vec![b.clone()]);
        assert_eq!(external_roots(&stored), vec![b.clone()]);

        let removed = load_with_linked(&a, None, &[], &[]);
        assert!(removed.projects.iter().all(|p| p.artifact_id != "b"));
        assert_eq!(std::fs::read_to_string(a.join("pom.xml")).unwrap(), a_pom);
        assert_eq!(std::fs::read_to_string(b.join("pom.xml")).unwrap(), b_pom);
        assert_eq!(std::fs::read_to_string(c.join("pom.xml")).unwrap(), c_pom);
        assert!(b.join("mod/pom.xml").is_file());
    }

    /// The launcher recorded on an external project is that project's wrapper, and
    /// running it uses the external directory as the working directory.
    #[cfg(unix)]
    #[test]
    fn external_project_wrapper_runs_in_its_own_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let a = base.join("A");
        let b = base.join("B");
        std::fs::create_dir_all(b.join("src/main/java")).unwrap();
        std::fs::create_dir_all(&a).unwrap();
        std::fs::write(a.join("pom.xml"), "<project><artifactId>a</artifactId></project>").unwrap();
        std::fs::write(
            b.join("pom.xml"),
            "<project><artifactId>b</artifactId><build><sourceDirectory>src/main/java</sourceDirectory></build></project>",
        )
        .unwrap();
        std::fs::write(b.join("src/main/java/B.java"), "class B {}").unwrap();
        let script = b.join("mvnw");
        std::fs::write(&script, "#!/bin/sh\npwd > \"$1\"\nprintf 'BUILD SUCCESS\\n'\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let model = load_with_linked(&a, None, &[], &["../B/pom.xml".into()]);
        let project = model.projects.iter().find(|p| p.artifact_id == "b").unwrap();
        let cwd = a.join(&project.dir);
        assert_eq!(ide_core::canonicalize(&cwd).unwrap(), b);
        let marker = tmp.path().join("cwd");
        let out = crate::process::run(
            &project.command,
            &[marker.to_string_lossy().into_owned()],
            &cwd,
            &std::collections::BTreeMap::new(),
            &ide_core::CancellationToken::new(),
            |_, _| {},
        )
        .unwrap();
        assert!(out.success, "{}", out.text);
        let recorded = ide_core::canonicalize(std::fs::read_to_string(&marker).unwrap().trim()).unwrap();
        assert_eq!(recorded, b);
    }

    /// #2877: an aggregator in a subfolder lists the root POM as `../`; linked, it holds every
    /// module, the root one included, under the same POM paths the projects have.
    #[test]
    fn an_aggregator_in_a_subfolder_holds_the_root_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let child = |id: &str, rel: &str| {
            format!(
                "<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version><relativePath>{rel}</relativePath></parent><artifactId>{id}</artifactId></project>"
            )
        };
        write(root, "pom.xml", &child("app", "parent/pom.xml"));
        write(
            root,
            "parent/pom.xml",
            "<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging><modules><module>../</module><module>../infra</module></modules></project>",
        );
        write(root, "infra/pom.xml", &child("infra", "../parent/pom.xml"));

        let model = load_with_linked(root, None, &[], &["parent/pom.xml".into()]);
        let tops: Vec<&str> = model.projects.iter().filter(|p| !p.aggregated).map(|p| p.artifact_id.as_str()).collect();
        assert_eq!(tops, ["parent"]);
        let parent = model.projects.iter().find(|p| p.artifact_id == "parent").unwrap();
        assert_eq!(parent.modules, ["pom.xml", "infra/pom.xml"]);
        for pom in &parent.modules {
            assert!(model.projects.iter().any(|p| &p.pom == pom), "{pom}");
        }

        // A cycle (the root lists the aggregator, which lists the root) keeps the root on top.
        write(
            root,
            "pom.xml",
            "<project><groupId>demo</groupId><artifactId>app</artifactId><version>1.0</version><packaging>pom</packaging><modules><module>parent</module></modules></project>",
        );
        let model = load_with_linked(root, None, &[], &[]);
        let tops: Vec<&str> = model.projects.iter().filter(|p| !p.aggregated).map(|p| p.artifact_id.as_str()).collect();
        assert_eq!(tops, ["app"]);
    }

    #[test]
    fn chosen_profiles_bring_their_modules_and_dependencies() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging>
              <modules><module>core</module></modules>
              <profiles>
                <profile><id>flink-1.17</id><activation><activeByDefault>true</activeByDefault></activation>
                  <modules><module>flink-1.17</module></modules></profile>
                <profile><id>flink-1.20</id><modules><module>flink-1.20</module></modules>
                  <dependencies><dependency><groupId>org.apache.flink</groupId><artifactId>flink-core</artifactId><version>1.20.0</version></dependency></dependencies>
                </profile>
              </profiles>
            </project>"#,
        );
        for m in ["core", "flink-1.17", "flink-1.20"] {
            write(
                root,
                &format!("{m}/pom.xml"),
                &format!(
                    "<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent><artifactId>{m}</artifactId></project>"
                ),
            );
        }
        let dirs = |m: &MavenModel| m.projects.iter().map(|p| p.dir.clone()).collect::<Vec<_>>();
        let flink = |m: &MavenModel, dir: &str| {
            m.projects.iter().find(|p| p.dir == dir).unwrap().dependencies.iter().any(|d| d.artifact_id == "flink-core")
        };

        let default = load_with(root, None, &[]);
        assert_eq!(dirs(&default), ["", "core", "flink-1.17"]);
        assert!(!flink(&default, "core"));

        // Choosing another profile of the POM turns its activeByDefault one off (as `-P` does).
        let chosen = load_with(root, None, &["flink-1.20".into()]);
        assert_eq!(dirs(&chosen), ["", "core", "flink-1.20"]);
        assert!(flink(&chosen, "core"), "a module inherits the chosen profile's dependencies");

        let both = load_with(root, None, &["flink-1.20".into(), "flink-1.17".into()]);
        assert_eq!(dirs(&both), ["", "core", "flink-1.17", "flink-1.20"]);
        assert_eq!(dirs(&load_with(root, None, &["!flink-1.17".into()])), ["", "core"]);
    }

    #[test]
    fn profiles_of_a_parent_pom_are_inherited() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version>
              <packaging>pom</packaging><modules><module>child</module></modules>
              <profiles>
                <profile><id>jdk8</id></profile>
                <profile><id>jdk21</id><activation><activeByDefault>true</activeByDefault></activation></profile>
              </profiles>
            </project>"#,
        );
        write(
            root,
            "child/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
              <artifactId>child</artifactId>
              <profiles><profile><id>own</id></profile></profiles>
            </project>"#,
        );
        let model = load_with_repo(root, None);
        let child = &model.projects[1];
        // `-Pjdk8` on the module activates the parent's profile, so it is listed.
        assert_eq!(child.profiles, ["jdk8", "jdk21", "own"]);
        let profiles: Vec<(&str, bool)> = model.profiles.iter().map(|p| (p.id.as_str(), p.active_by_default)).collect();
        assert_eq!(profiles, [("jdk8", false), ("jdk21", true), ("own", false)]);
    }

    /// A profile `<os>`-activated on this machine shows as active by default in the tool
    /// window, so unchecking it sends an explicit `-P !id` — the only way to keep Maven's
    /// own `<os>` activation from putting the profile in the build (#8171). An `<os>`
    /// block naming another platform stays unchecked.
    #[test]
    fn os_activated_profiles_count_as_active_by_default_here() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (windows, this_machine) = match std::env::consts::OS {
            "macos" => ("<family>windows</family>", "<family>mac</family>"),
            "linux" => ("<family>windows</family>", "<family>unix</family>"),
            _ => ("<name>linux</name>", "<family>windows</family>"),
        };
        write(
            root,
            "pom.xml",
            format!(
                r#"<project><groupId>demo</groupId><artifactId>demo</artifactId><version>1.0</version>
                  <profiles>
                    <profile><id>other-platform</id><activation><os>{}</os></activation></profile>
                    <profile><id>this-platform</id><activation><os>{}</os></activation></profile>
                  </profiles>
                </project>"#,
                windows, this_machine
            )
            .as_str(),
        );
        let model = load_with_repo(root, None);
        let profile = |id: &str| model.profiles.iter().find(|p| p.id == id).unwrap_or_else(|| panic!("missing {id}"));
        assert!(
            profile("this-platform").active_by_default,
            "<os> activation on this machine counts as active by default"
        );
        assert!(!profile("other-platform").active_by_default, "another platform's <os> activation stays off");

        // A name without a family works too, and an empty <os> block (no fields) never matches.
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>demo</artifactId><version>1.0</version>
              <profiles>
                <profile><id>by-name</id><activation><os><name>not-an-os</name></os></activation></profile>
              </profiles>
            </project>"#,
        );
        let model = load_with_repo(root, None);
        assert!(!model.profiles.iter().any(|p| p.id == "by-name" && p.active_by_default));

        // A negated family matches every other platform, as in Maven.
        let other = if std::env::consts::OS == "windows" { "mac" } else { "windows" };
        write(
            root,
            "pom.xml",
            format!(
                r#"<project><groupId>demo</groupId><artifactId>demo</artifactId><version>1.0</version>
                  <profiles>
                    <profile><id>not-other</id><activation><os><family>!{other}</family></os></activation></profile>
                  </profiles>
                </project>"#
            )
            .as_str(),
        );
        let model = load_with_repo(root, None);
        assert!(model.profiles.iter().any(|p| p.id == "not-other" && p.active_by_default));
    }

    #[test]
    fn parent_and_bom_from_the_local_repository_and_wrapper() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let root = tmp.path().join("proj");
        write(
            &repo,
            "org/boot/boot-parent/3.0/boot-parent-3.0.pom",
            r#"<project><groupId>org.boot</groupId><artifactId>boot-parent</artifactId><version>3.0</version>
              <properties><java.version>17</java.version><lib.version>9.9</lib.version>
                <maven.compiler.release>${java.version}</maven.compiler.release></properties>
              <dependencyManagement><dependencies>
                <dependency><groupId>org.boot</groupId><artifactId>bom</artifactId><version>${project.parent.version}</version><type>pom</type><scope>import</scope></dependency>
                <dependency><groupId>org.boot</groupId><artifactId>web</artifactId><version>${lib.version}</version></dependency>
              </dependencies></dependencyManagement>
              <build><plugins><plugin><groupId>org.boot</groupId><artifactId>boot-maven-plugin</artifactId><version>${project.version}</version></plugin></plugins></build>
              <parent><groupId>org.boot</groupId><artifactId>root</artifactId><version>3.0</version></parent>
            </project>"#,
        );
        write(
            &repo,
            "org/boot/root/3.0/root-3.0.pom",
            "<project><groupId>org.boot</groupId><artifactId>root</artifactId><version>3.0</version></project>",
        );
        write(
            &repo,
            "org/boot/bom/3.0/bom-3.0.pom",
            r#"<project><groupId>org.boot</groupId><artifactId>bom</artifactId><version>3.0</version>
              <properties><json.version>2.1</json.version></properties>
              <dependencyManagement><dependencies>
                <dependency><groupId>org.json</groupId><artifactId>json</artifactId><version>${json.version}</version></dependency>
                <dependency><groupId>org.boot</groupId><artifactId>web</artifactId><version>0.1</version></dependency>
              </dependencies></dependencyManagement>
            </project>"#,
        );
        write(
            &root,
            "pom.xml",
            r#"<project><parent><groupId>org.boot</groupId><artifactId>boot-parent</artifactId><version>3.0</version><relativePath/></parent>
              <groupId>com.example</groupId><artifactId>demo</artifactId><version>0.1-SNAPSHOT</version>
              <dependencies>
                <dependency><groupId>org.boot</groupId><artifactId>web</artifactId></dependency>
                <dependency><groupId>org.json</groupId><artifactId>json</artifactId></dependency>
                <dependency><groupId>unknown</groupId><artifactId>x</artifactId></dependency>
              </dependencies>
            </project>"#,
        );
        let wrapper = if cfg!(windows) { "mvnw.cmd" } else { "mvnw" };
        write(&root, wrapper, "#!/bin/sh");
        let model = load_with_repo(&root, Some(repo));
        let p = &model.projects[0];
        assert_eq!(p.java_version, Some(17));
        let versions: Vec<Option<&str>> = p.dependencies.iter().map(|d| d.version.as_deref()).collect();
        assert_eq!(versions, [Some("9.9"), Some("2.1"), None], "parent's own entry wins over its BOM");
        let boot = p.plugins.iter().find(|pl| pl.artifact_id == "boot-maven-plugin").unwrap();
        assert_eq!(boot.version.as_deref(), Some("0.1-SNAPSHOT"), "interpolated with the child's version");
        assert_eq!(boot.prefix, "boot");
        assert!(p.command.ends_with(wrapper) && Path::new(&p.command).is_absolute());
    }

    #[test]
    fn folders_of_separate_builds_and_module_cycles() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "a/pom.xml",
            "<project><groupId>g</groupId><artifactId>a</artifactId><modules><module>../b</module></modules></project>",
        );
        write(
            root,
            "b/pom.xml",
            "<project><groupId>g</groupId><artifactId>b</artifactId><modules><module>../a</module></modules></project>",
        );
        write(root, "c/target/pom.xml", "<project><artifactId>ignored</artifactId></project>");
        let model = load_with_repo(root, None);
        let names: Vec<&str> = model.projects.iter().map(|p| p.artifact_id.as_str()).collect();
        assert_eq!(names, ["a", "b"]);
        assert!(is_maven_project(root));
        assert!(!is_maven_project(&root.join("c")));
    }

    #[test]
    fn non_utf8_pom_with_declared_encoding_is_a_build() {
        // Issue #2439: a GBK `pom.xml` is not valid UTF-8; it must still load
        // instead of vanishing as "No maven project".
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (bytes, _, _) = encoding_rs::GBK.encode(
            "<?xml version=\"1.0\" encoding=\"GBK\"?>\n<project><groupId>g</groupId>\
             <artifactId>应用</artifactId><version>1</version><name>演示</name></project>",
        );
        std::fs::write(root.join("pom.xml"), bytes.as_ref()).unwrap();
        let model = load_with_repo(root, None);
        assert_eq!(model.projects.len(), 1);
        assert_eq!(model.projects[0].artifact_id, "应用");
        assert_eq!(model.projects[0].display_name, "演示");
        assert!(is_maven_project(root));
    }

    #[test]
    fn aggregate_pom_in_src_is_a_build() {
        // Issue #1001: `src/pom.xml` aggregating modules under `src/` is recognized,
        // with its modules loaded — while `src` stays unsearched otherwise.
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "src/pom.xml",
            "<project><groupId>g</groupId><artifactId>parent</artifactId><packaging>pom</packaging>\
             <modules><module>app</module></modules></project>",
        );
        write(root, "src/app/pom.xml", "<project><groupId>g</groupId><artifactId>app</artifactId></project>");
        let model = load_with_repo(root, None);
        let names: Vec<&str> = model.projects.iter().map(|p| p.artifact_id.as_str()).collect();
        assert_eq!(names, ["parent", "app"]);
        assert!(is_maven_project(root));
    }

    #[test]
    fn property_interpolation() {
        let props: HashMap<String, String> =
            [("a", "${b}-x"), ("b", "1"), ("project.version", "2"), ("self", "${self}")]
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect();
        assert_eq!(interpolate("v${a}/${pom.version}/${missing}/${", &props), "v1-x/2/${missing}/${");
        assert_eq!(interpolate("${self}", &props), "${self}");
    }

    #[test]
    fn prefixes() {
        assert_eq!(goal_prefix("maven-surefire-plugin"), "surefire");
        assert_eq!(goal_prefix("spring-boot-maven-plugin"), "spring-boot");
        assert_eq!(goal_prefix("frontend-plugin"), "frontend");
        assert_eq!(goal_prefix("odd"), "odd");
    }

    #[test]
    fn effective_pom_projects() {
        let text = r#"<?xml version="1.0"?><projects>
          <project><parent><groupId>demo</groupId><artifactId>p</artifactId><version>1</version></parent>
            <artifactId>core</artifactId>
            <dependencies><dependency><groupId>j</groupId><artifactId>junit</artifactId><version>5</version><scope>test</scope></dependency></dependencies>
            <build><plugins><plugin><artifactId>maven-clean-plugin</artifactId><version>3.2.0</version>
              <executions><execution><id>default-clean</id><phase>clean</phase><goals><goal>clean</goal></goals></execution></executions>
            </plugin></plugins></build>
          </project>
          <project><groupId>demo</groupId><artifactId>p</artifactId></project>
        </projects>"#;
        let projects = parse_effective_pom(text);
        assert_eq!(projects.len(), 2);
        let (key, plugins, deps) = &projects[0];
        assert_eq!(key, "demo:core");
        assert_eq!((plugins[0].prefix.as_str(), plugins[0].version.as_deref()), ("clean", Some("3.2.0")));
        assert_eq!(plugins[0].goals, ["clean", "help"]);
        assert_eq!((deps[0].artifact_id.as_str(), deps[0].scope.as_str()), ("junit", "test"));
        assert_eq!(projects[1].0, "demo:p");
    }

    #[test]
    fn classified_artifact_files_use_the_maven_handler_defaults() {
        let repo = Path::new("repo");
        let dir = repo.join("org/example/lib/1");
        for (kind, default) in
            [("java-source", "sources"), ("javadoc", "javadoc"), ("ejb-client", "client"), ("test-jar", "tests")]
        {
            let file = |classifier| artifact_file(repo, "org.example", "lib", "1", kind, classifier).unwrap();
            assert_eq!(file(None), dir.join(format!("lib-1-{default}.jar")), "{kind}");
            assert_eq!(file(Some("custom")), dir.join("lib-1-custom.jar"), "{kind}");
        }
    }

    #[test]
    fn dependency_tree_keeps_extended_and_whitespace_tokens() {
        // The same dependency:tree output with -Dtokens=extended and -Dtokens=whitespace.
        for (first, child, last) in [("├─ ", "│  └─ ", "└─ "), ("   ", "      ", "   ")] {
            let out = format!(
                "[INFO] --- dependency:3.8.1:tree (default-cli) @ app ---\n\
                 [INFO] demo:app:jar:1\n\
                 [INFO] {first}junit:junit:jar:4.13.2:test\n\
                 [INFO] {child}org.hamcrest:hamcrest-core:jar:1.3:test\n\
                 [INFO] {last}commons-io:commons-io:jar:2.11.0:compile\n"
            );
            let trees = parse_dependency_tree(&out);
            let deps = &trees[0].1;
            assert_eq!(deps.len(), 2, "{first:?}");
            assert_eq!(deps[0].artifact_id, "junit");
            assert_eq!(deps[0].children[0].artifact_id, "hamcrest-core");
            assert_eq!(deps[1].artifact_id, "commons-io");
        }
    }

    #[test]
    fn dependency_tree_output() {
        let out = "\
[INFO] --- dependency:3.7.0:tree (default-cli) @ multi-parent ---
[INFO] demo:multi-parent:pom:1.0-SNAPSHOT
[INFO]
[INFO] --- dependency:3.7.0:tree (default-cli) @ core ---
[INFO] demo:core:jar:1.0-SNAPSHOT
[INFO] +- org.junit.jupiter:junit-jupiter:jar:5.10.2:test
[INFO] |  +- org.junit.jupiter:junit-jupiter-api:jar:5.10.2:test
[INFO] |  |  \\- org.opentest4j:opentest4j:jar:1.3.0:test
[INFO] |  \\- org.junit.jupiter:junit-jupiter-engine:jar:5.10.2:test
[INFO] \\- com.x:native:jar:linux:1.0:compile (optional)
[INFO] ------------------------------------------------------------------------
[INFO] --- dependency:3.10.0:tree (default-cli) @ app ---
[INFO] Loaded 74 auto-discovered prefixes for remote repository apache.snapshots (prefixes-apache.snapshots.txt)
[INFO] demo:app:jar:1.0-SNAPSHOT
[INFO] \\- demo:core:jar:1.0-SNAPSHOT:compile
";
        let trees = parse_dependency_tree(out);
        let keys: Vec<&str> = trees.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, ["demo:multi-parent", "demo:core", "demo:app"]);
        assert!(trees[0].1.is_empty());
        let core = &trees[1].1;
        assert_eq!(core.len(), 2);
        assert_eq!(core[0].artifact_id, "junit-jupiter");
        let kids: Vec<&str> = core[0].children.iter().map(|d| d.artifact_id.as_str()).collect();
        assert_eq!(kids, ["junit-jupiter-api", "junit-jupiter-engine"]);
        assert_eq!(core[0].children[0].children[0].artifact_id, "opentest4j");
        let native = &core[1];
        assert_eq!(
            (native.classifier.as_deref(), native.version.as_deref(), native.optional),
            (Some("linux"), Some("1.0"), true)
        );
        assert_eq!(trees[2].1[0].scope, "compile");
    }

    /// `mvn org.apache.maven.plugins:maven-dependency-plugin:3.8.1:tree -Dverbose` on a project
    /// whose libraries ask for different commons-lang3 / commons-text / guava versions.
    #[test]
    fn verbose_dependency_tree_output() {
        let trees = parse_dependency_tree(include_str!("../testdata/dependency-tree-verbose.txt"));
        assert_eq!(trees.len(), 1);
        let (key, deps) = &trees[0];
        assert_eq!(key, "demo:conflict-demo");
        let direct: Vec<&str> = deps.iter().map(|d| d.artifact_id.as_str()).collect();
        assert_eq!(direct, ["hamcrest-core", "commons-text", "commons-configuration2", "guava", "guice", "junit"]);
        assert!(deps.iter().all(MavenDependency::resolved));

        let config = &deps[2].children;
        let lang3 = &config[0];
        assert_eq!(
            (lang3.artifact_id.as_str(), lang3.version.as_deref(), lang3.omitted, lang3.conflict_with.as_deref()),
            ("commons-lang3", Some("3.14.0"), Some(Omission::Conflict), Some("3.12.0"))
        );
        assert_eq!(lang3.scope, "compile");
        let logging = &config[2];
        assert_eq!(
            (logging.version.as_deref(), logging.managed_from.as_deref(), logging.omitted),
            (Some("1.2"), Some("1.3.0"), None)
        );
        let guava = &deps[4].children[2];
        assert_eq!((guava.version.as_deref(), guava.conflict_with.as_deref()), (Some("30.1-jre"), Some("32.1.3-jre")));
        let hamcrest = &deps[5].children[0];
        assert_eq!((hamcrest.omitted, hamcrest.scope.as_str()), (Some(Omission::Duplicate), "test"));
        assert_eq!(deps[1].children[0].omitted, None, "the winning commons-lang3");
    }

    #[test]
    fn verbose_annotations() {
        // (line, omitted, conflict winner, managed from, optional)
        type Case<'a> = (&'a str, Option<Omission>, Option<&'a str>, Option<&'a str>, bool);
        let cases: &[Case] = &[
            ("(g:a:jar:1:compile - omitted for cycle)", Some(Omission::Cycle), None, None, false),
            (
                "(g:a:jar:1:compile - version managed from 0.9; omitted for duplicate)",
                Some(Omission::Duplicate),
                None,
                Some("0.9"),
                false,
            ),
            ("g:a:jar:1:compile (optional)", None, None, None, true),
            (
                "(g:a:jar:1:runtime (optional) - omitted for conflict with 2)",
                Some(Omission::Conflict),
                Some("2"),
                None,
                true,
            ),
            (
                "(g:a:jar:1:compile - scope updated from runtime; omitted for duplicate)",
                Some(Omission::Duplicate),
                None,
                None,
                false,
            ),
            (
                "g:a:jar:1:compile (version managed from 0.9; scope managed from runtime)",
                None,
                None,
                Some("0.9"),
                false,
            ),
        ];
        for (line, omitted, winner, managed, optional) in cases {
            let d = parse_coords(line).unwrap();
            assert_eq!(
                (d.omitted, d.conflict_with.as_deref(), d.managed_from.as_deref(), d.optional),
                (*omitted, *winner, *managed, *optional),
                "{line}"
            );
            assert_eq!((d.group_id.as_str(), d.version.as_deref()), ("g", Some("1")), "{line}");
        }
    }

    // ---------------------------------------------------- goto declaration

    /// The position of the first character of `needle` (a click on it).
    fn at(text: &str, needle: &str) -> Pos {
        pos_at(text, text.find(needle).unwrap())
    }

    /// A parent POM and a child of it in `tmp`: the parent at `tmp/pom.xml`, the
    /// child at `tmp/app/pom.xml` (found through the default `../pom.xml`).
    fn write_parent_child(tmp: &Path, parent: &str, child: &str) {
        std::fs::create_dir_all(tmp.join("app")).unwrap();
        std::fs::write(tmp.join("pom.xml"), parent).unwrap();
        std::fs::write(tmp.join("app/pom.xml"), child).unwrap();
    }

    const CHILD_HEADER: &str = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent>
    <groupId>com.example</groupId>
    <artifactId>parent</artifactId>
    <version>1.0</version>
  </parent>
  <artifactId>app</artifactId>
"#;

    const PARENT_HEADER: &str = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <groupId>com.example</groupId>
  <artifactId>parent</artifactId>
  <version>1.0</version>
"#;

    #[test]
    fn parent_coordinate_aliases_navigate_to_the_effective_value() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("pom.xml");
        let text = "<project><parent><groupId>org.sample</groupId><artifactId>family</artifactId><version>1.0</version>\
            <relativePath/></parent><artifactId>app</artifactId><properties><parent.version>2.0</parent.version>\
            </properties></project>";
        for (name, value) in
            [("parent.artifactId", "family"), ("parent.version", "2.0"), ("project.parent.version", "1.0")]
        {
            let target = property_target(text, &path, name, &PomNavigationOptions::default()).unwrap();
            assert_eq!(target.range.start, at(text, value));
        }
    }

    #[test]
    fn a_property_reference_finds_its_definition_in_the_same_pom() {
        let text = format!(
            r#"{CHILD_HEADER}<properties>
    <example.version>1.2.3</example.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>lib</artifactId>
      <version>${{example.version}}</version>
    </dependency>
  </dependencies>
</project>"#
        );
        let path = Path::new("/tmp/pom.xml");
        let goto = goto_declaration(&text, path, at(&text, "${example.version}"), None).unwrap();
        assert_eq!(goto.kind, PomGotoKind::Property);
        assert_eq!(goto.label, "example.version");
        assert_eq!(goto.path, path);
        let from = text.find("<example.version>").unwrap() + "<example.version>".len();
        let to = text.find("</example.version>").unwrap();
        assert_eq!(goto.range, Range::new(pos_at(&text, from), pos_at(&text, to)));
    }

    #[test]
    fn a_custom_project_property_is_found_like_a_plain_one() {
        let text = format!(
            r#"{CHILD_HEADER}<properties>
    <project.port>8001</project.port>
  </properties>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>lib</artifactId>
      <version>${{project.port}}</version>
    </dependency>
  </dependencies>
</project>"#
        );
        let path = Path::new("/tmp/pom.xml");
        let goto = goto_declaration(&text, path, at(&text, "${project.port}"), None).unwrap();
        assert_eq!(goto.kind, PomGotoKind::Property);
        assert_eq!(goto.label, "project.port");
        assert_eq!(goto.path, path);
        let from = text.find("<project.port>").unwrap() + "<project.port>".len();
        let to = text.find("</project.port>").unwrap();
        assert_eq!(goto.range, Range::new(pos_at(&text, from), pos_at(&text, to)));
        // `${project.basedir}` has no element and no custom property: still nothing.
        let basedir = text.replace("${project.port}", "${project.basedir}");
        assert_eq!(goto_declaration(&basedir, path, at(&basedir, "${project.basedir}"), None), None);
    }

    #[test]
    fn the_bare_builtin_shorthand_resolves_to_the_coordinate_and_a_custom_property_wins() {
        let text = format!(
            r#"{CHILD_HEADER}<artifactId>app</artifactId>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>lib</artifactId>
    </dependency>
  </dependencies>
  <properties>
    <groupId>custom</groupId>
  </properties>
  <description>${{artifactId}}-${{groupId}} docs</description>
</project>"#
        );
        let path = Path::new("/tmp/pom.xml");
        // `@artifactId@` in a filtered resource resolves to the own coordinate.
        let goto = goto_declaration(&text, path, at(&text, "${artifactId}"), None).unwrap();
        assert_eq!(goto.label, "artifactId");
        let from = text.find("<artifactId>app").unwrap() + "<artifactId>".len();
        assert_eq!(goto.range.start, pos_at(&text, from));
        // A custom property of the bare name wins over the shorthand. The click
        // sits inside the reference: the second one's `$` is behind the first's
        // closing `}`, which `property_ref_at` does not take for the `$` itself.
        let goto = goto_declaration(&text, path, at(&text, "groupId} docs"), None).unwrap();
        assert_eq!(goto.label, "groupId");
        let from = text.find("<groupId>custom").unwrap() + "<groupId>".len();
        assert_eq!(goto.range.start, pos_at(&text, from));
    }

    #[test]
    fn an_inherited_property_reference_finds_its_definition_in_the_parent_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<properties>
    <example.version>1.2.3</example.version>
  </properties>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>lib</artifactId>
    <version>${{example.version}}</version>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let goto = goto_declaration(&text, &path, at(&text, "${example.version}"), None).unwrap();
        assert_eq!(goto.kind, PomGotoKind::Property);
        assert_eq!(goto.path, canon(&tmp.path().join("pom.xml")));
        let from = parent.find("<example.version>").unwrap() + "<example.version>".len();
        assert_eq!(goto.range.start, pos_at(&parent, from));
    }

    #[test]
    fn a_child_property_wins_over_the_parent_s_definition() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<properties>
    <example.version>1.0.0</example.version>
  </properties>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<properties>
    <example.version>2.0.0</example.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>lib</artifactId>
      <version>${{example.version}}</version>
    </dependency>
  </dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let goto = goto_declaration(&text, &path, at(&text, "${example.version}"), None).unwrap();
        assert_eq!(goto.path, canon(&path), "the child's own definition");
        let from = text.find("<example.version>").unwrap() + "<example.version>".len();
        let to = text.find("</example.version>").unwrap();
        assert_eq!(goto.range, Range::new(pos_at(&text, from), pos_at(&text, to)));
        assert_eq!(&text[from..to], "2.0.0");
    }

    #[test]
    fn a_managed_dependency_reference_finds_the_managing_declaration_in_the_parent() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<properties>
    <example.version>1.2.3</example.version>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>com.example</groupId>
        <artifactId>example-lib</artifactId>
        <version>${{example.version}}</version>
      </dependency>
    </dependencies>
  </dependencyManagement>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>example-lib</artifactId>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let goto = goto_declaration(&text, &path, at(&text, "<artifactId>example-lib"), None).unwrap();
        assert_eq!(goto.kind, PomGotoKind::ManagedDependency);
        assert_eq!(goto.label, "com.example:example-lib");
        assert_eq!(goto.path, canon(&tmp.path().join("pom.xml")));
        let from = parent.find("<artifactId>example-lib</artifactId>").unwrap();
        let to = from + "<artifactId>example-lib</artifactId>".len();
        assert_eq!(goto.range, Range::new(pos_at(&parent, from), pos_at(&parent, to)));
    }

    #[test]
    fn a_managed_plugin_reference_finds_the_managing_declaration_in_the_parent() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<build>
  <pluginManagement>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.13.0</version>
      </plugin>
    </plugins>
  </pluginManagement>
</build>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<build>
  <plugins>
    <plugin>
      <artifactId>maven-compiler-plugin</artifactId>
    </plugin>
  </plugins>
</build>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let goto = goto_declaration(&text, &path, at(&text, "<artifactId>maven-compiler-plugin"), None).unwrap();
        assert_eq!(goto.kind, PomGotoKind::ManagedPlugin);
        assert_eq!(goto.label, "org.apache.maven.plugins:maven-compiler-plugin");
        assert_eq!(goto.path, canon(&tmp.path().join("pom.xml")));
    }

    #[test]
    fn an_inherited_property_is_found_in_a_parent_pom_of_the_local_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repository");
        let parent_dir = repo.join("com/example/parent/1.0");
        std::fs::create_dir_all(&parent_dir).unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<properties>
    <example.version>1.2.3</example.version>
  </properties>
</project>"#
        );
        std::fs::write(parent_dir.join("parent-1.0.pom"), &parent).unwrap();
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>lib</artifactId>
    <version>${{example.version}}</version>
  </dependency>
</dependencies>
</project>"#
        );
        let path = tmp.path().join("app/pom.xml");
        std::fs::create_dir_all(tmp.path().join("app")).unwrap();
        std::fs::write(&path, &child).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let goto = goto_declaration(&text, &path, at(&text, "${example.version}"), Some(repo)).unwrap();
        assert_eq!(goto.kind, PomGotoKind::Property);
        assert_eq!(goto.path, canon(&parent_dir.join("parent-1.0.pom")));
        assert_eq!(
            goto.range.start,
            pos_at(&parent, parent.find("<example.version>").unwrap() + "<example.version>".len())
        );
    }

    #[test]
    fn project_version_resolves_to_the_first_pom_declaring_its_own_version() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(r#"{PARENT_HEADER}<packaging>pom</packaging></project>"#);
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>lib</artifactId>
    <version>${{project.version}}</version>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let goto = goto_declaration(&text, &path, at(&text, "${project.version}"), None).unwrap();
        assert_eq!(goto.path, canon(&tmp.path().join("pom.xml")), "the child has no own <version>");
        assert_eq!(goto.range.start, pos_at(&parent, parent.find("<version>").unwrap() + "<version>".len()));
    }

    #[test]
    fn property_navigation_lands_before_the_value_not_before_the_tag() {
        let text = format!(
            r#"{CHILD_HEADER}<properties>
    <commons-lang3.version>  3.22.0  </commons-lang3.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.apache.commons</groupId>
      <artifactId>commons-lang3</artifactId>
      <version>${{commons-lang3.version}}</version>
    </dependency>
  </dependencies>
</project>"#
        );
        let goto =
            goto_declaration(&text, Path::new("/tmp/pom.xml"), at(&text, "${commons-lang3.version}"), None).unwrap();
        assert_eq!(goto.kind, PomGotoKind::Property);
        let value_start = text.find("3.22.0").unwrap();
        let value_end = value_start + "3.22.0".len();
        assert_eq!(goto.range, Range::new(pos_at(&text, value_start), pos_at(&text, value_end)));
    }

    #[test]
    fn clicks_without_a_resolvable_declaration_find_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>managed-lib</artifactId>
      <version>1.0</version>
    </dependency>
  </dependencies>
</dependencyManagement>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>direct-lib</artifactId>
    <version>${{missing.key}}</version>
  </dependency>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>other-lib</artifactId>
    <version>2.0</version>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        // The property is declared nowhere along the chain.
        assert_eq!(goto_declaration(&text, &path, at(&text, "${missing.key}"), None), None);
        // The dependency names its own version and no local repository has its POM.
        assert_eq!(goto_declaration(&text, &path, at(&text, "<artifactId>other-lib"), None), None);
        // A management entry declares the version; its artifact's POM is not at hand either.
        let parent_path = tmp.path().join("pom.xml");
        let parent_text = std::fs::read_to_string(&parent_path).unwrap();
        assert_eq!(
            goto_declaration(&parent_text, &parent_path, at(&parent_text, "<artifactId>managed-lib"), None),
            None
        );
        // Offsets beyond the document, and non-POM documents, find nothing.
        assert_eq!(goto_declaration(&text, &path, Pos::new(999, 0), None), None);
        assert_eq!(goto_declaration("<project></project>", &path, Pos::new(0, 3), None), None);
    }

    #[test]
    fn an_explicit_version_never_falls_back_to_management() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<dependencyManagement>
  <dependencies>
    <dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>1.0</version></dependency>
  </dependencies>
</dependencyManagement>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>lib</artifactId>
    <version>2.0</version>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(goto_declaration(&text, &path, at(&text, "lib</artifactId>"), None), None);
    }

    #[test]
    fn packaging_profiles_supply_managed_versions_and_property_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<packaging>pom</packaging><profiles><profile><id>web</id>
              <activation><property><name>packaging</name><value>war</value></property></activation>
              <properties><web.version>2.0</web.version></properties>
              <dependencyManagement><dependencies><dependency>
                <groupId>demo</groupId><artifactId>lib</artifactId><version>${{web.version}}</version>
              </dependency></dependencies></dependencyManagement>
            </profile></profiles></project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<packaging>war</packaging><name>Web ${{web.version}}</name>
              <dependencies><dependency><groupId>demo</groupId><artifactId>lib</artifactId></dependency></dependencies></project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let links = managed_declarations_with(&child, &path, PomNavigationOptions::default(), Vec::new);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].version.as_deref(), Some("2.0"));
        let target = goto_declaration(&child, &path, at(&child, "${web.version}"), None).unwrap();
        assert_eq!(target.path, canon(&tmp.path().join("pom.xml")));
    }

    #[test]
    fn a_jdk_profile_controls_both_the_management_target_and_version() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<profiles>
  <profile>
    <id>jdk8</id>
    <activation><activeByDefault>true</activeByDefault></activation>
    <properties><managed.version>1.8</managed.version></properties>
    <dependencyManagement><dependencies>
      <dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>${{managed.version}}</version></dependency>
    </dependencies></dependencyManagement>
    <dependencies><dependency><groupId>com.example</groupId><artifactId>lib</artifactId></dependency></dependencies>
  </profile>
  <profile>
    <id>jdk21</id>
    <activation><jdk>21</jdk></activation>
    <properties><managed.version>21.0</managed.version></properties>
    <dependencyManagement><dependencies>
      <dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>${{managed.version}}</version></dependency>
    </dependencies></dependencyManagement>
  </profile>
</profiles></project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency><groupId>com.example</groupId><artifactId>lib</artifactId></dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let options = PomNavigationOptions { jdk_version: Some("21".into()), ..PomNavigationOptions::default() };
        let links = managed_declarations_with(&text, &path, options, Vec::new);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].version.as_deref(), Some("21.0"));
        assert_eq!(links[0].target.path, canon(&tmp.path().join("pom.xml")));

        let jdk8 = managed_declarations_with(
            &text,
            &path,
            PomNavigationOptions { jdk_version: Some("1.8".into()), ..PomNavigationOptions::default() },
            Vec::new,
        );
        assert_eq!(jdk8[0].version.as_deref(), Some("1.8"));

        let selected = managed_declarations_with(
            &text,
            &path,
            PomNavigationOptions { profiles: vec!["jdk21".into()], ..PomNavigationOptions::default() },
            Vec::new,
        );
        assert_eq!(selected[0].version.as_deref(), Some("21.0"));
    }

    #[test]
    fn jdk_profile_activation_supports_ranges_and_negation() {
        assert!(jdk_matches("21", Some("21")));
        assert!(jdk_matches("1.8", Some("1.8")));
        assert!(jdk_matches("[17,)", Some("21")));
        assert!(!jdk_matches("[17,21)", Some("21")));
        assert!(jdk_matches("![17,)", Some("1.8")));
        assert!(jdk_matches("![17.0.10,18)", Some("17.0.20.1")));
        assert!(!jdk_matches("!17.0.20", Some("17.0.20.1")));
        assert!(jdk_matches("1.8.0_37", Some("1.8.0_372")));
        assert!(jdk_matches("[17.0.9,17.0.20]", Some("17.0.20.1")));
        assert!(!jdk_matches("[17.0.10,18)", Some("17.0.9")));
        assert!(!jdk_matches("(17.0.20,18)", Some("17.0.20.1")));
        assert!(jdk_matches("[21,)", Some("21-ea")));
        assert!(!jdk_matches("!17.0.999", None));
    }

    #[test]
    fn jdk_profiles_distinguish_patch_versions_within_the_same_release() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut profiles = String::new();
        for (module, spec) in
            [("major", "17"), ("future", "17.0.999"), ("range", "[17.0.999,18)"), ("negated", "!17.0.999")]
        {
            profiles.push_str(&format!(
                "<profile><id>{module}</id><activation><jdk>{spec}</jdk></activation>\
                 <modules><module>{module}</module></modules></profile>"
            ));
            write(root, &format!("{module}/pom.xml"), &format!("<project><artifactId>{module}</artifactId></project>"));
        }
        write(
            root,
            "pom.xml",
            &format!(
                "<project><artifactId>root</artifactId><packaging>pom</packaging><profiles>{profiles}</profiles></project>"
            ),
        );

        let model = load_with_linked_jdk(root, None, &[], Some("17.0.20.1"), &[]);
        assert_eq!(model.projects[0].modules, ["major/pom.xml", "negated/pom.xml"]);
        assert_eq!(model.jdk_activations, ["17".to_owned(), "!17.0.999".to_owned()].into());
    }

    #[test]
    fn jdk_activated_profiles_contribute_modules_to_the_build_model() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("jdk21")).unwrap();
        std::fs::write(tmp.path().join("jdk21/pom.xml"), "<project><artifactId>jdk21</artifactId></project>").unwrap();
        std::fs::write(
            tmp.path().join("pom.xml"),
            r#"<project><groupId>com.example</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>
<profiles><profile><id>jdk21</id><activation><jdk>21</jdk></activation><modules><module>jdk21</module></modules></profile></profiles>
</project>"#,
        )
        .unwrap();
        let off = load_with_linked_jdk(tmp.path(), None, &[], Some("17"), &[]);
        assert!(!off.projects.iter().any(|project| project.artifact_id == "jdk21"));
        let on = load_with_linked_jdk(tmp.path(), None, &[], Some("21"), &[]);
        assert!(on.projects.iter().any(|project| project.artifact_id == "jdk21"));
    }

    #[test]
    fn jdk_profile_properties_select_modules_and_record_the_resolved_range() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><artifactId>root</artifactId><packaging>pom</packaging>
              <properties><min.jdk>21</min.jdk></properties>
              <profiles><profile><id>modern</id>
                <activation><jdk>[${min.jdk},)</jdk></activation>
                <modules><module>modern</module></modules>
              </profile></profiles>
            </project>"#,
        );
        write(root, "modern/pom.xml", "<project><artifactId>modern</artifactId></project>");
        let load = |jdk| load_with_linked_jdk(root, None, &[], Some(jdk), &[]);
        let off = load("17");
        assert!(off.projects[0].modules.is_empty());
        assert!(off.jdk_activations.is_empty());
        let on = load("21");
        assert_eq!(on.projects[0].modules, ["modern/pom.xml"]);
        assert!(on.jdk_activations.contains("[21,)"));
    }

    #[test]
    fn java_specification_version_activates_the_matching_maven_module() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>
              <profiles>
                <profile><id>legacy</id><activation><property><name>java.specification.version</name><value>1.8</value></property></activation>
                  <modules><module>legacy</module></modules></profile>
                <profile><id>modern</id><activation><property><name>java.specification.version</name><value>25</value></property></activation>
                  <modules><module>modern</module></modules></profile>
              </profiles>
            </project>"#,
        );
        write(root, "legacy/pom.xml", "<project><artifactId>legacy</artifactId></project>");
        write(root, "modern/pom.xml", "<project><artifactId>modern</artifactId></project>");
        let modules = |jdk| load_with_linked_jdk(root, None, &[], jdk, &[]).projects[0].modules.clone();
        assert_eq!(modules(Some("1.8")), ["legacy/pom.xml"]);
        assert_eq!(modules(Some("1.8.0_372")), ["legacy/pom.xml"]);
        assert_eq!(modules(Some("25")), ["modern/pom.xml"]);
        assert_eq!(modules(Some("25.0.1")), ["modern/pom.xml"]);
        assert!(modules(None).is_empty());
        write(root, ".mvn/maven.config", "-Djava.specification.version=1.8\n");
        assert_eq!(modules(Some("25")), ["legacy/pom.xml"]);
    }

    /// The `<os><family>` of the machine running the tests.
    fn os_family() -> &'static str {
        if cfg!(windows) {
            "windows"
        } else if cfg!(target_os = "macos") {
            "mac"
        } else {
            "unix"
        }
    }

    #[test]
    fn profiles_maven_turns_on_by_itself_bring_their_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let family = os_family();
        write(
            root,
            "pom.xml",
            &format!(
                r#"<project><groupId>demo</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>
              <modules><module>core</module></modules>
              <properties><docs>docs-src</docs></properties>
              <profiles>
                <profile><id>dev</id><activation><activeByDefault>true</activeByDefault></activation><modules><module>dev</module></modules></profile>
                <profile><id>full</id><activation><property><name>!quick</name></property></activation><modules><module>extras</module></modules></profile>
                <profile><id>flavor</id><activation><property><name>flavor</name><value>x</value></property></activation><modules><module>flavored</module></modules></profile>
                <profile><id>native</id><activation><os><family>{family}</family></os></activation><modules><module>native</module></modules></profile>
                <profile><id>as400</id><activation><os><family>os/400</family></os></activation><modules><module>as400</module></modules></profile>
                <profile><id>with-docs</id><activation><file><exists>${{basedir}}/${{docs}}</exists></file></activation><modules><module>docs</module></modules></profile>
                <profile><id>unlocked</id><activation><file><missing>build.lock</missing></file></activation><modules><module>unlocked</module></modules></profile>
                <profile><id>modern</id><activation><jdk>[17,)</jdk></activation><modules><module>modern</module></modules></profile>
                <profile><id>future</id><activation><os><family>{family}</family></os><jdk>[30,)</jdk></activation><modules><module>future</module></modules></profile>
                <profile><id>ci</id><modules><module>it</module></modules></profile>
              </profiles>
            </project>"#
            ),
        );
        for m in ["core", "dev", "extras", "flavored", "native", "as400", "docs", "unlocked", "modern", "future", "it"]
        {
            write(root, &format!("{m}/pom.xml"), &format!("<project><artifactId>{m}</artifactId></project>"));
        }
        std::fs::create_dir(root.join("docs-src")).unwrap();
        write(root, ".mvn/maven.config", "-Pci\n-Dflavor=x\n");
        let dirs = |m: &MavenModel| m.projects.iter().map(|p| p.dir.clone()).collect::<Vec<_>>();
        let on = |m: &MavenModel| {
            m.profiles.iter().filter(|p| p.active_by_default).map(|p| p.id.clone()).collect::<Vec<_>>()
        };

        // The reactor `mvn validate` builds from these POMs on JDK 21: every condition of a
        // profile has to hold, and `dev` steps aside because other profiles of its POM are on.
        let model = load_with_linked_jdk(root, None, &[], Some("21"), &[]);
        assert_eq!(dirs(&model), ["", "core", "extras", "flavored", "native", "docs", "unlocked", "modern", "it"]);
        assert_eq!(on(&model), ["full", "flavor", "native", "with-docs", "unlocked", "modern", "ci"]);

        write(root, ".mvn/maven.config", "-Dquick\n");
        std::fs::write(root.join("build.lock"), "").unwrap();
        let model = load_with_linked_jdk(root, None, &["!native".into(), "!with-docs".into()], Some("11"), &[]);
        assert_eq!(dirs(&model), ["", "core", "dev"]);
        assert_eq!(on(&model), ["dev"]);
    }

    #[test]
    fn packaging_profiles_use_the_module_being_built() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging>
              <name>parent-${flavor}</name><properties><flavor>base</flavor></properties>
              <modules><module>api</module><module>web</module></modules>
              <profiles>
                <profile><id>lib</id><activation><property><name>packaging</name><value>jar</value></property></activation>
                  <properties><flavor>lib</flavor></properties></profile>
                <profile><id>web</id><activation><property><name>packaging</name><value>war</value></property></activation>
                  <properties><flavor>web</flavor></properties></profile>
              </profiles>
            </project>"#,
        );
        for (id, packaging) in [("api", ""), ("web", "<packaging>war</packaging>")] {
            write(
                root,
                &format!("{id}/pom.xml"),
                &format!(
                    r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
                  <artifactId>{id}</artifactId>{packaging}<name>{id}-${{flavor}}</name></project>"#
                ),
            );
        }
        let names = |profiles: &[String]| {
            load_with(root, None, profiles).projects.into_iter().map(|p| p.display_name).collect::<Vec<_>>()
        };
        assert_eq!(names(&[]), ["parent-base", "api-lib", "web-web"]);
        assert_eq!(names(&["!web".into()]), ["parent-base", "api-lib", "web-base"]);
        write(root, ".mvn/maven.config", "-Dpackaging=war\n");
        assert_eq!(names(&[]), ["parent-web", "api-web", "web-web"]);
    }

    #[test]
    fn packaging_profiles_select_reactor_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><artifactId>root</artifactId><packaging>pom</packaging>
              <profiles><profile><id>all</id><activation><property><name>packaging</name><value>pom</value></property></activation>
                <modules><module>child</module></modules></profile></profiles></project>"#,
        );
        write(root, "child/pom.xml", "<project><artifactId>child</artifactId></project>");
        assert!(reactor_member_dirs(root, &ProfileActivation::default()).contains(&canon(&root.join("child"))));
        assert_eq!(load_with_repo(root, None).projects[0].modules, ["child/pom.xml"]);
    }

    #[test]
    fn profile_files_interpolate_packaging_and_its_user_override() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><artifactId>root</artifactId><packaging>pom</packaging><profiles>
              <profile><id>match</id><activation><file><exists>flags/${packaging}.enabled</exists></file></activation>
                <modules><module>match</module></modules></profile>
              <profile><id>fallback</id><activation><file><missing>flags/${packaging}.enabled</missing></file></activation>
                <modules><module>fallback</module></modules></profile>
            </profiles></project>"#,
        );
        for id in ["match", "fallback"] {
            write(root, &format!("{id}/pom.xml"), &format!("<project><artifactId>{id}</artifactId></project>"));
        }
        let modules = || load_with_repo(root, None).projects[0].modules.clone();
        assert_eq!(modules(), ["fallback/pom.xml"]);
        write(root, "flags/pom.enabled", "");
        assert_eq!(modules(), ["match/pom.xml"]);
        assert!(reactor_member_dirs(root, &ProfileActivation::default()).contains(&canon(&root.join("match"))));
        write(root, ".mvn/maven.config", "-Dpackaging=war\n");
        assert_eq!(modules(), ["fallback/pom.xml"]);
    }

    #[test]
    fn a_parent_profile_activated_by_a_file_looks_at_each_module() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging>
              <modules><module>app</module><module>docs</module></modules>
              <profiles><profile><id>java</id><activation><file><exists>src/main/java</exists></file></activation>
                <dependencies><dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0.16</version></dependency></dependencies>
              </profile></profiles>
            </project>"#,
        );
        for m in ["app", "docs"] {
            write(
                root,
                &format!("{m}/pom.xml"),
                &format!(
                    "<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>{m}</artifactId></project>"
                ),
            );
        }
        std::fs::create_dir_all(root.join("app/src/main/java")).unwrap();
        let model = load_with_linked_jdk(root, None, &[], None, &[]);
        let slf4j = |dir: &str| {
            model
                .projects
                .iter()
                .find(|p| p.dir == dir)
                .unwrap()
                .dependencies
                .iter()
                .any(|d| d.artifact_id == "slf4j-api")
        };
        // As in Maven, a parent's file condition is checked in the folder of the module being built.
        assert!(slf4j("app"));
        assert!(!slf4j("docs"));
        assert!(!slf4j(""));
    }

    #[test]
    fn a_module_is_matched_by_group_artifact_and_version() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(r#"{PARENT_HEADER}</project>"#);
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency><groupId>com.example</groupId><artifactId>core</artifactId><version>1.0</version></dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let v2 = tmp.path().join("core-v2/pom.xml");
        let v1 = tmp.path().join("core-v1/pom.xml");
        for (path, version) in [(&v2, "2.0"), (&v1, "1.0")] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(
                path,
                format!(
                    "<project><groupId>com.example</groupId><artifactId>core</artifactId><version>{version}</version></project>"
                ),
            )
            .unwrap();
        }
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let modules = || {
            vec![
                ModulePom {
                    group_id: "com.example".into(),
                    artifact_id: "core".into(),
                    version: "2.0".into(),
                    pom: v2.clone(),
                },
                ModulePom {
                    group_id: "com.example".into(),
                    artifact_id: "core".into(),
                    version: "1.0".into(),
                    pom: v1.clone(),
                },
            ]
        };
        let goto = goto_declaration_in(&text, &path, at(&text, "core</artifactId>"), None, modules).unwrap();
        assert_eq!(goto.path, v1);
    }

    #[test]
    fn a_managed_reactor_module_opens_its_pom_and_keeps_a_management_gutter() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>core</artifactId>
      <version>2.0</version>
    </dependency>
  </dependencies>
</dependencyManagement>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>core</artifactId>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let core = tmp.path().join("core/pom.xml");
        std::fs::create_dir_all(core.parent().unwrap()).unwrap();
        std::fs::write(
            &core,
            "<project><groupId>com.example</groupId><artifactId>core</artifactId><version>2.0</version></project>",
        )
        .unwrap();
        let modules = || {
            vec![ModulePom {
                group_id: "com.example".into(),
                artifact_id: "core".into(),
                version: "2.0".into(),
                pom: core.clone(),
            }]
        };

        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let goto = goto_declaration_in(&text, &path, at(&text, "core</artifactId>"), None, modules).unwrap();
        assert_eq!((goto.path.as_path(), goto.kind), (core.as_path(), PomGotoKind::ArtifactPom));

        let links = managed_declarations(&text, &path, None, modules);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].version.as_deref(), Some("2.0"));
        assert_eq!(links[0].target.path, canon(&tmp.path().join("pom.xml")));
        assert_eq!(links[0].target.kind, PomGotoKind::ManagedDependency);
    }

    /// A POM at `tmp/<rel>` with `artifactId`.
    fn write_pom(tmp: &Path, rel: &str, artifact_id: &str) -> PathBuf {
        let pom = tmp.join(rel);
        std::fs::create_dir_all(pom.parent().unwrap()).unwrap();
        std::fs::write(&pom, format!("<project>\n  <artifactId>{artifact_id}</artifactId>\n</project>")).unwrap();
        canon(&pom)
    }

    #[test]
    fn a_module_entry_opens_the_modules_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let core = write_pom(tmp.path(), "core/pom.xml", "core");
        let alt = write_pom(tmp.path(), "tools/pom-alt.xml", "tools");
        let sibling = write_pom(tmp.path(), "sibling/pom.xml", "sibling");
        let util = write_pom(tmp.path(), "root/libs/util/pom.xml", "util");
        let next = write_pom(tmp.path(), "root/next/pom.xml", "next");
        let text = r#"<project>
  <artifactId>root</artifactId>
  <properties><libs.dir>libs</libs.dir></properties>
  <modules>
    <module>../core</module>
    <module>../tools/pom-alt.xml</module>
    <module>../sibling/</module>
    <module>missing</module>
  </modules>
  <subprojects><subproject>next</subproject></subprojects>
  <profiles>
    <profile>
      <id>extra</id>
      <modules><module>${libs.dir}/util</module></modules>
    </profile>
  </profiles>
</project>"#;
        let path = write_pom(tmp.path(), "root/pom.xml", "root");
        std::fs::write(&path, text).unwrap();
        let goto = |needle: &str| {
            goto_declaration(text, &path, at(text, needle), None).map(|g| PomGoto { path: canon(&g.path), ..g })
        };

        let found = goto("core</module>").unwrap();
        assert_eq!((found.path.as_path(), found.kind), (core.as_path(), PomGotoKind::ArtifactPom));
        assert_eq!(found.label, "../core");
        let artifact_id = "<artifactId>core</artifactId>";
        assert_eq!(found.range.start, at(&std::fs::read_to_string(&core).unwrap(), artifact_id));
        assert_eq!(goto("pom-alt.xml</module>").unwrap().path, alt);
        assert_eq!(goto("sibling/</module>").unwrap().path, sibling);
        assert_eq!(goto("next</subproject>").unwrap().path, next);
        // A profile's module, interpolated with the POM's properties; the reference itself
        // still goes to the property.
        assert_eq!(goto("/util</module>").unwrap().path, util);
        assert_eq!(goto("libs.dir}/util").unwrap().kind, PomGotoKind::Property);
        // A module whose POM does not exist has nothing to open, and an empty entry is not
        // the POM itself.
        assert_eq!(goto("missing</module>"), None);
        let empty = text.replace("<module>missing</module>", "<module> </module>");
        assert_eq!(goto_declaration(&empty, &path, at(&empty, " </module>"), None), None);
    }

    #[test]
    fn a_module_element_outside_the_modules_list_is_not_a_module_entry() {
        let tmp = tempfile::tempdir().unwrap();
        write_pom(tmp.path(), "core/pom.xml", "core");
        let text = r#"<project>
  <artifactId>root</artifactId>
  <build><plugins><plugin>
    <artifactId>some-plugin</artifactId>
    <configuration><modules><module>core</module></modules></configuration>
  </plugin></plugins></build>
  <module>core</module>
</project>"#;
        let path = tmp.path().join("pom.xml");
        std::fs::write(&path, text).unwrap();
        let goto = |needle: &str| goto_declaration(text, &path, at(text, needle), None);
        assert_eq!(goto("core</module></modules></configuration>"), None);
        assert_eq!(goto("core</module>\n</project>"), None);
    }

    #[test]
    fn a_parent_module_in_the_workspace_wins_over_its_installed_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("app");
        let parent = tmp.path().join("parent/pom.xml");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(parent.parent().unwrap()).unwrap();
        let child = r#"<project>
  <parent>
    <groupId>com.example</groupId>
    <artifactId>parent</artifactId>
    <version>1.0</version>
    <relativePath/>
  </parent>
  <artifactId>app</artifactId>
</project>"#;
        std::fs::write(app.join("pom.xml"), child).unwrap();
        let parent_text =
            "<project><groupId>com.example</groupId><artifactId>parent</artifactId><version>1.0</version></project>";
        std::fs::write(&parent, parent_text).unwrap();
        let modules = || {
            vec![ModulePom {
                group_id: "com.example".into(),
                artifact_id: "parent".into(),
                version: "1.0".into(),
                pom: parent.clone(),
            }]
        };

        let path = app.join("pom.xml");
        let goto = goto_declaration_in(child, &path, at(child, "parent</artifactId>"), None, modules).unwrap();
        assert_eq!(goto.path, parent);
        assert_eq!(goto.range.start, at(parent_text, "<artifactId>parent"));
    }

    #[test]
    fn management_matches_the_classifier_that_actually_controls_the_version() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<properties>
    <active.classifier>jdk21</active.classifier>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>com.example</groupId>
        <artifactId>api</artifactId>
        <classifier>jdk8</classifier>
        <version>8.0</version>
      </dependency>
      <dependency>
        <groupId>com.example</groupId>
        <artifactId>api</artifactId>
        <classifier>jdk21</classifier>
        <version>21.0</version>
      </dependency>
    </dependencies>
  </dependencyManagement>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>api</artifactId>
    <classifier>${{active.classifier}}</classifier>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();

        let links = managed_declarations(&text, &path, None, Vec::new);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].version.as_deref(), Some("21.0"));
        assert_eq!(links[0].target.range.start, at(&parent, "<artifactId>api</artifactId>\n        <classifier>jdk21"));
    }

    #[test]
    fn an_imported_bom_supplies_the_gutter_target_and_version() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let bom_path = repo.join("com/example/platform-bom/1.0/platform-bom-1.0.pom");
        std::fs::create_dir_all(bom_path.parent().unwrap()).unwrap();
        let bom = r#"<project>
  <groupId>com.example</groupId>
  <artifactId>platform-bom</artifactId>
  <version>1.0</version>
  <properties><managed.version>2.3</managed.version></properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>com.example</groupId>
        <artifactId>bom-lib</artifactId>
        <version>${managed.version}</version>
      </dependency>
    </dependencies>
  </dependencyManagement>
</project>"#;
        std::fs::write(&bom_path, bom).unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>platform-bom</artifactId>
      <version>1.0</version>
      <type>pom</type>
      <scope>import</scope>
    </dependency>
  </dependencies>
</dependencyManagement>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>bom-lib</artifactId>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let links = managed_declarations(&text, &path, Some(repo), Vec::new);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].version.as_deref(), Some("2.3"));
        assert_eq!(links[0].target.path, canon(&bom_path));
        assert_eq!(links[0].target.range.start, at(bom, "<artifactId>bom-lib"));
    }

    #[test]
    fn an_import_without_a_version_does_not_hide_the_next_bom() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let bom_path = repo.join("com/example/platform-bom/1.0/platform-bom-1.0.pom");
        std::fs::create_dir_all(bom_path.parent().unwrap()).unwrap();
        let bom = "<project><groupId>com.example</groupId><artifactId>platform-bom</artifactId><version>1.0</version><dependencyManagement><dependencies><dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>3.0</version></dependency></dependencies></dependencyManagement></project>";
        std::fs::write(&bom_path, bom).unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<dependencyManagement><dependencies>
  <dependency><groupId>com.example</groupId><artifactId>unversioned-bom</artifactId><type>pom</type><scope>import</scope></dependency>
  <dependency><groupId>com.example</groupId><artifactId>platform-bom</artifactId><version>1.0</version><type>pom</type><scope>import</scope></dependency>
</dependencies></dependencyManagement></project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies><dependency><groupId>com.example</groupId><artifactId>lib</artifactId></dependency></dependencies></project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let links = managed_declarations(&text, &path, Some(repo), Vec::new);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].version.as_deref(), Some("3.0"));
        assert_eq!(links[0].target.path, canon(&bom_path));
    }

    #[test]
    fn a_workspace_bom_wins_over_an_installed_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let installed = repo.join("com/example/platform-bom/1.0/platform-bom-1.0.pom");
        std::fs::create_dir_all(installed.parent().unwrap()).unwrap();
        std::fs::write(
            &installed,
            "<project><groupId>com.example</groupId><artifactId>platform-bom</artifactId><version>1.0</version><dependencyManagement><dependencies><dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>1.0</version></dependency></dependencies></dependencyManagement></project>",
        )
        .unwrap();
        let workspace = tmp.path().join("platform-bom/pom.xml");
        std::fs::create_dir_all(workspace.parent().unwrap()).unwrap();
        let workspace_text = "<project><groupId>com.example</groupId><artifactId>platform-bom</artifactId><version>1.0</version><dependencyManagement><dependencies><dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>2.0</version></dependency></dependencies></dependencyManagement></project>";
        std::fs::write(&workspace, workspace_text).unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<dependencyManagement><dependencies>
  <dependency><groupId>com.example</groupId><artifactId>platform-bom</artifactId><version>1.0</version><type>pom</type><scope>import</scope></dependency>
</dependencies></dependencyManagement></project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies><dependency><groupId>com.example</groupId><artifactId>lib</artifactId></dependency></dependencies></project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let modules = || {
            vec![ModulePom {
                group_id: "com.example".into(),
                artifact_id: "platform-bom".into(),
                version: "1.0".into(),
                pom: workspace.clone(),
            }]
        };
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let links = managed_declarations(&text, &path, Some(repo), modules);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].version.as_deref(), Some("2.0"));
        assert_eq!(links[0].target.path, canon(&workspace));
    }

    /// Writes the BOM `com.example:{artifact}:1.0` with `body` to the local repository `repo`.
    fn write_bom(repo: &Path, artifact: &str, body: &str) -> PathBuf {
        let path = repo.join(format!("com/example/{artifact}/1.0/{artifact}-1.0.pom"));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text = format!(
            "<project><groupId>com.example</groupId><artifactId>{artifact}</artifactId><version>1.0</version>{body}</project>"
        );
        std::fs::write(&path, text).unwrap();
        path
    }

    fn management(entries: &str) -> String {
        format!("<dependencyManagement><dependencies>{entries}</dependencies></dependencyManagement>")
    }

    fn managed_lib(artifact: &str, version: &str) -> String {
        format!(
            "<dependency><groupId>demo</groupId><artifactId>{artifact}</artifactId><version>{version}</version></dependency>"
        )
    }

    fn bom_import(artifact: &str) -> String {
        format!(
            "<dependency><groupId>com.example</groupId><artifactId>{artifact}</artifactId><version>1.0</version><type>pom</type><scope>import</scope></dependency>"
        )
    }

    /// Unversioned dependencies on `demo:{artifact}`, one a line.
    fn unversioned<S: AsRef<str>>(artifacts: impl IntoIterator<Item = S>) -> String {
        let entries = artifacts.into_iter().map(|a| {
            format!("<dependency><groupId>demo</groupId><artifactId>{}</artifactId></dependency>\n", a.as_ref())
        });
        format!("<dependencies>\n{}</dependencies>", entries.collect::<String>())
    }

    /// The version and POM of each gutter link, in document order.
    fn link_sources(links: &[PomManagedDeclaration]) -> Vec<(Option<&str>, &Path)> {
        links.iter().map(|l| (l.version.as_deref(), l.target.path.as_path())).collect()
    }

    #[test]
    fn gutter_links_parse_no_more_poms_for_more_dependencies() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let names: Vec<String> = (0..12).map(|i| format!("lib{i}")).collect();
        write_bom(&repo, "bom", &management(&names.iter().map(|n| managed_lib(n, "1.0")).collect::<String>()));
        let parent = format!("{PARENT_HEADER}{}</project>", management(&bom_import("bom")));
        let parsed = |count: usize| {
            let child = format!("{CHILD_HEADER}{}</project>", unversioned(&names[..count]));
            write_parent_child(tmp.path(), &parent, &child);
            let before = xml::PARSED.get();
            let links = managed_declarations(&child, &tmp.path().join("app/pom.xml"), Some(repo.clone()), Vec::new);
            assert_eq!(links.len(), count);
            xml::PARSED.get() - before
        };
        assert_eq!(parsed(1), parsed(12));
    }

    #[test]
    fn gutter_links_keep_each_poms_own_properties_and_the_first_bom() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let first = write_bom(
            &repo,
            "first",
            &format!(
                "<properties><shared>bom</shared><only.bom>9</only.bom></properties>{}",
                management(&(managed_lib("both", "1") + &managed_lib("in-bom", "${shared}")))
            ),
        );
        let second = write_bom(&repo, "second", &management(&(managed_lib("both", "2") + &managed_lib("late", "2"))));
        let parent = format!(
            "{PARENT_HEADER}<properties><own.version>4</own.version></properties>{}</project>",
            management(
                &[
                    bom_import("first"),
                    bom_import("second"),
                    managed_lib("own", "${own.version}"),
                    managed_lib("leak", "${only.bom}"),
                ]
                .concat()
            )
        );
        let child = format!(
            "{CHILD_HEADER}<properties><shared>child</shared></properties>{}</project>",
            unversioned(["both", "in-bom", "late", "own", "leak", "both", "unknown"])
        );
        write_parent_child(tmp.path(), &parent, &child);
        let links = managed_declarations(&child, &tmp.path().join("app/pom.xml"), Some(repo), Vec::new);
        let parent = canon(&tmp.path().join("pom.xml"));
        let (first, second) = (canon(&first), canon(&second));
        assert_eq!(
            link_sources(&links),
            [
                (Some("1"), first.as_path()),
                (Some("bom"), first.as_path()),
                (Some("2"), second.as_path()),
                (Some("4"), parent.as_path()),
                (Some("${only.bom}"), parent.as_path()),
                (Some("1"), first.as_path()),
            ]
        );
    }

    #[test]
    fn gutter_links_read_unsaved_text_only_for_the_pom_itself() {
        let tmp = tempfile::tempdir().unwrap();
        // A BOM module whose parent is the POM being edited: it is read from disk, as saved.
        let root = |own: &str, inherited: &str| {
            format!(
                "{PARENT_HEADER}<properties><v>{inherited}</v></properties>{}{}</project>",
                management(&(bom_import("bom") + &managed_lib("own", own))),
                unversioned(["own", "in-bom", "own"])
            )
        };
        let bom = CHILD_HEADER.replace("app", "bom") + &management(&managed_lib("in-bom", "${v}")) + "</project>";
        write_parent_child(tmp.path(), &root("saved", "saved"), &bom);
        let module = tmp.path().join("app/pom.xml");
        let modules = || {
            vec![ModulePom {
                group_id: "com.example".into(),
                artifact_id: "bom".into(),
                version: "1.0".into(),
                pom: module.clone(),
            }]
        };
        let links = managed_declarations(&root("typed", "typed"), &tmp.path().join("pom.xml"), None, modules);
        let versions: Vec<_> = links.iter().map(|l| l.version.as_deref()).collect();
        assert_eq!(versions, [Some("typed"), Some("saved"), Some("typed")]);
    }

    #[test]
    fn gutter_links_follow_a_repository_parent_and_stop_at_a_parent_cycle() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let child = format!(
            "{}{}</project>",
            CHILD_HEADER.replace("</parent>", "<relativePath>../missing/pom.xml</relativePath></parent>"),
            unversioned(["lib", "lib"])
        );
        let installed = write_bom(&repo, "parent", &management(&managed_lib("lib", "3")));
        let path = tmp.path().join("app/pom.xml");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &child).unwrap();
        let links = managed_declarations(&child, &path, Some(repo), Vec::new);
        let installed = canon(&installed);
        assert_eq!(link_sources(&links), [(Some("3"), installed.as_path()); 2]);
        assert_eq!(managed_declarations(&child, &path, None, Vec::new).len(), 0);

        // The parent names the child as its own parent.
        let parent = format!(
            "{PARENT_HEADER}<parent><groupId>com.example</groupId><artifactId>app</artifactId><version>1.0</version><relativePath>app/pom.xml</relativePath></parent>{}</project>",
            management(&managed_lib("lib", "4"))
        );
        let child = format!("{CHILD_HEADER}{}</project>", unversioned(["lib", "missing", "lib"]));
        write_parent_child(tmp.path(), &parent, &child);
        let links = managed_declarations(&child, &path, None, Vec::new);
        let parent = canon(&tmp.path().join("pom.xml"));
        assert_eq!(link_sources(&links), [(Some("4"), parent.as_path()); 2]);
    }

    #[test]
    fn gutter_links_take_plugins_from_the_parents_not_from_boms() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let plugins =
            |entries: &str| format!("<build><pluginManagement><plugins>{entries}</plugins></pluginManagement></build>");
        let plugin = |artifact: &str, version: &str| managed_lib(artifact, version).replace("dependency>", "plugin>");
        // The BOM manages a plugin too, and a dependency whose type makes its key look like the plugin's.
        let typed = managed_lib("tool", "9").replace("</dependency>", "<type>plugin</type></dependency>");
        let body =
            management(&(managed_lib("lib", "1") + &typed)) + &plugins(&(plugin("tool", "8") + &plugin("other", "8")));
        let bom = write_bom(&repo, "bom", &body);
        write_bom(&repo, "grand", &plugins(&plugin("tool", "2")));
        let parent = format!(
            "{}{}</project>",
            CHILD_HEADER.replace("parent</artifactId>", "grand</artifactId>").replace("app", "parent"),
            management(&bom_import("bom"))
        );
        let child = format!(
            "{CHILD_HEADER}{}<build><plugins>\n{}\n{}</plugins></build></project>",
            unversioned(["lib"]),
            "<plugin><groupId>demo</groupId><artifactId>tool</artifactId></plugin>",
            "<plugin><groupId>demo</groupId><artifactId>other</artifactId></plugin>",
        );
        write_parent_child(tmp.path(), &parent, &child);
        let links = managed_declarations(&child, &tmp.path().join("app/pom.xml"), Some(repo.clone()), Vec::new);
        let grand = canon(&repo.join("com/example/grand/1.0/grand-1.0.pom"));
        assert_eq!(link_sources(&links), [(Some("1"), canon(&bom).as_path()), (Some("2"), grand.as_path())]);
    }

    #[test]
    fn gutter_links_cover_unversioned_dependencies_and_plugins_only() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<dependencyManagement>
  <dependencies>
    <dependency><groupId>com.example</groupId><artifactId>managed-lib</artifactId><version>1.0</version></dependency>
  </dependencies>
</dependencyManagement>
<build><pluginManagement><plugins>
  <plugin><groupId>com.example</groupId><artifactId>builder</artifactId><version>2.0</version></plugin>
</plugins></pluginManagement></build>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<properties><own.version>3.0</own.version></properties>
<dependencies>
  <dependency><groupId>com.example</groupId><artifactId>managed-lib</artifactId></dependency>
  <dependency><groupId>com.example</groupId><artifactId>explicit-lib</artifactId><version>3.0</version></dependency>
  <dependency><groupId>com.example</groupId><artifactId>property-lib</artifactId><version>${{own.version}}</version></dependency>
</dependencies>
<build><plugins>
  <plugin><groupId>com.example</groupId><artifactId>builder</artifactId></plugin>
</plugins></build>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let links = managed_declarations(&text, &path, None, Vec::new);
        assert_eq!(links.len(), 2);
        assert_eq!(
            links.iter().map(|l| (l.line, l.version.as_deref())).collect::<Vec<_>>(),
            [(9, Some("1.0")), (14, Some("2.0"))]
        );
        assert!(links.iter().all(|l| l.target.path == canon(&tmp.path().join("pom.xml"))));
    }

    #[test]
    fn artifacts_go_to_their_own_pom_in_the_project_or_the_local_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let bom_dir = repo.join("com/alibaba/cloud/spring-cloud-alibaba-dependencies/2.2.6.RELEASE");
        std::fs::create_dir_all(&bom_dir).unwrap();
        let bom = "<project>\n  <groupId>com.alibaba.cloud</groupId>\n  <artifactId>spring-cloud-alibaba-dependencies</artifactId>\n</project>";
        std::fs::write(bom_dir.join("spring-cloud-alibaba-dependencies-2.2.6.RELEASE.pom"), bom).unwrap();
        let parent = format!(
            r#"{PARENT_HEADER}<properties><alibaba.version>2.2.6.RELEASE</alibaba.version></properties>
<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>com.alibaba.cloud</groupId>
      <artifactId>spring-cloud-alibaba-dependencies</artifactId>
      <version>${{alibaba.version}}</version>
      <type>pom</type>
      <scope>import</scope>
    </dependency>
  </dependencies>
</dependencyManagement>
</project>"#
        );
        let child = format!(
            r#"{CHILD_HEADER}<dependencies>
  <dependency>
    <groupId>com.example</groupId>
    <artifactId>core</artifactId>
    <version>1.0</version>
  </dependency>
</dependencies>
</project>"#
        );
        write_parent_child(tmp.path(), &parent, &child);
        let core = tmp.path().join("core/pom.xml");
        std::fs::create_dir_all(core.parent().unwrap()).unwrap();
        std::fs::write(
            &core,
            "<project>\n  <groupId>com.example</groupId>\n  <artifactId>core</artifactId>\n</project>",
        )
        .unwrap();
        let modules = || {
            vec![ModulePom {
                group_id: "com.example".into(),
                artifact_id: "core".into(),
                version: "1.0".into(),
                pom: core.clone(),
            }]
        };

        // A BOM import in <dependencyManagement> opens the BOM from the local repository.
        let parent_path = tmp.path().join("pom.xml");
        let parent_text = std::fs::read_to_string(&parent_path).unwrap();
        let at_bom = at(&parent_text, "spring-cloud-alibaba-dependencies<");
        let goto = goto_declaration_in(&parent_text, &parent_path, at_bom, Some(repo.clone()), modules).unwrap();
        assert_eq!(goto.path, bom_dir.join("spring-cloud-alibaba-dependencies-2.2.6.RELEASE.pom"));
        assert_eq!(goto.kind, PomGotoKind::ArtifactPom);
        assert_eq!(goto.range.start, pos_at(bom, bom.find("<artifactId>").unwrap()));

        // A dependency on a project module opens the module's POM.
        let path = tmp.path().join("app/pom.xml");
        let text = std::fs::read_to_string(&path).unwrap();
        let goto =
            goto_declaration_in(&text, &path, at(&text, "core</artifactId>"), Some(repo.clone()), modules).unwrap();
        assert_eq!((goto.path.as_path(), goto.label.as_str()), (core.as_path(), "com.example:core"));

        // The <parent> section opens the parent POM.
        let goto = goto_declaration_in(&text, &path, at(&text, "parent</artifactId>"), Some(repo), modules).unwrap();
        assert_eq!(goto.path, canon(&parent_path));
        assert_eq!(goto.kind, PomGotoKind::ArtifactPom);
    }

    #[test]
    fn a_property_reference_after_non_ascii_text_is_still_found() {
        let text = format!(
            r#"{CHILD_HEADER}<properties>
    <!-- Версия сборки: сборка 2026 -->
    <example.version>1.2.3</example.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>lib</artifactId>
      <!-- Проверка: ссылка на свойство -->
      <version>${{example.version}}</version>
    </dependency>
  </dependencies>
</project>"#
        );
        let path = Path::new("/tmp/pom.xml");
        let goto = goto_declaration(&text, path, at(&text, "${example.version}"), None).unwrap();
        assert_eq!(goto.kind, PomGotoKind::Property);
        assert_eq!(goto.path, path);
    }
}

#[cfg(test)]
mod linkage_tests {
    use super::*;
    use ide_core::settings::MavenSettings;

    #[test]
    fn excludes_reactor_modules_and_profiles_but_keeps_other_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for (name, body) in [
            (
                "a",
                "<modules><module>child</module><module>../shared</module></modules><profiles><profile><id>only-a</id></profile></profiles>",
            ),
            ("a/child", ""),
            ("shared", ""),
            ("b", ""),
        ] {
            std::fs::create_dir_all(root.join(name)).unwrap();
            std::fs::write(
                root.join(name).join("pom.xml"),
                format!("<project><artifactId>{name}</artifactId>{body}</project>"),
            )
            .unwrap();
        }
        let original = load_with_repo(root, None);
        let settings = MavenSettings { unlinked_projects: vec!["./a/pom.xml".into()], ..Default::default() };
        let unlinked = UnlinkedProjects::from_model(&original, &settings);
        assert!(unlinked.contains("a/child/pom.xml"));
        assert!(unlinked.contains("shared/pom.xml"));
        assert!(unlinked.contains("a/../shared/pom.xml"));
        assert!(!unlinked.contains("b/pom.xml"));
        let mut model = original.clone();
        unlinked.filter(&mut model);
        assert_eq!(model.projects.iter().map(|p| p.pom.as_str()).collect::<Vec<_>>(), ["b/pom.xml"]);
        assert!(model.profiles.is_empty());
        let mut restored = original.clone();
        UnlinkedProjects::from_model(&original, &MavenSettings::default()).filter(&mut restored);
        assert_eq!(restored, original);
    }

    /// The roots of a project ask for the unlinked POMs on every search: only those are read.
    #[test]
    fn unlinked_poms_come_with_their_modules_without_reading_the_other_poms() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        for (name, body) in [
            ("app/a", "<modules><module>child</module><module>../../outside</module></modules>"),
            ("app/a/child", "<modules><module>leaf</module></modules>"),
            ("app/a/child/leaf", ""),
            ("app/b", "<modules><module>c</module></modules>"),
            ("app/b/c", ""),
            ("outside", ""),
        ] {
            std::fs::create_dir_all(tmp.path().join(name)).unwrap();
            std::fs::write(
                tmp.path().join(name).join("pom.xml"),
                format!("<project><artifactId>{}</artifactId>{body}</project>", name.replace('/', "-")),
            )
            .unwrap();
        }
        let settings = MavenSettings {
            unlinked_projects: vec!["./a/pom.xml".into(), "gone/pom.xml".into()],
            ..Default::default()
        };
        let sorted = |unlinked: &UnlinkedProjects| {
            let mut poms: Vec<String> = unlinked.poms().map(str::to_owned).collect();
            poms.sort();
            poms
        };
        let loaded = UnlinkedProjects::load(&root, &settings);
        assert_eq!(sorted(&loaded), sorted(&UnlinkedProjects::from_model(&load_linked(&root, &settings), &settings)));
        assert_eq!(loaded.poms().count(), 5, "{:?}", sorted(&loaded));
        assert!(!loaded.contains("b/pom.xml"));

        // A module added later is noticed.
        std::fs::create_dir_all(root.join("a/late")).unwrap();
        std::fs::write(root.join("a/late/pom.xml"), "<project><artifactId>late</artifactId></project>").unwrap();
        std::fs::write(
            root.join("a/pom.xml"),
            "<project><artifactId>a</artifactId><modules><module>late</module></modules></project>",
        )
        .unwrap();
        assert!(UnlinkedProjects::load(&root, &settings).contains("a/late/pom.xml"));
    }

    /// `cargo test -p ide-build --release -- --ignored unlinked_load_time --nocapture`
    #[test]
    #[ignore = "measurement"]
    fn unlinked_load_time() {
        let tmp = tempfile::tempdir().unwrap();
        for i in 0..800 {
            let dir = tmp.path().join(format!("m{i}"));
            for sub in 0..10 {
                std::fs::create_dir_all(dir.join(format!("src/main/java/p{sub}"))).unwrap();
            }
            std::fs::write(dir.join("pom.xml"), format!("<project><artifactId>m{i}</artifactId></project>")).unwrap();
        }
        let settings = MavenSettings { unlinked_projects: vec!["m1/pom.xml".into()], ..Default::default() };
        for _ in 0..3 {
            let t = std::time::Instant::now();
            UnlinkedProjects::from_model(&load_linked(tmp.path(), &settings), &settings);
            let before = t.elapsed();
            let t = std::time::Instant::now();
            UnlinkedProjects::load(tmp.path(), &settings);
            println!("whole project {before:?}, unlinked only {:?}", t.elapsed());
        }
    }

    #[test]
    fn language_server_imports_reactor_modules_individually_once_one_is_unlinked() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        // r ─┬─ x
        //    ├─ y ─┬─ y/y1
        //    │     └─ y/y2
        //    └─ z          other/ is a separate root.
        for (dir, modules) in [
            ("r", "<modules><module>x</module><module>y</module><module>z</module></modules>"),
            ("r/x", ""),
            ("r/y", "<modules><module>y1</module><module>y2</module></modules>"),
            ("r/y/y1", ""),
            ("r/y/y2", ""),
            ("r/z", ""),
            ("other", ""),
        ] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(
                root.join(dir).join("pom.xml"),
                format!("<project><artifactId>{dir}</artifactId>{modules}</project>"),
            )
            .unwrap();
        }
        let model = load_with_repo(root, None);
        let cases: [(&[&str], Option<&[&str]>); 5] = [
            // Nothing unlinked, or whole roots: the import exclusions do it.
            (&[], None),
            (&["other/pom.xml"], None),
            (&["r/pom.xml"], None),
            // A module of a linked reactor: every other linked POM, minus the aggregators above it.
            (&["r/y/y1/pom.xml"], Some(&["other/pom.xml", "r/x/pom.xml", "r/y/y2/pom.xml", "r/z/pom.xml"])),
            (&["./r/y/pom.xml"], Some(&["other/pom.xml", "r/x/pom.xml", "r/z/pom.xml"])),
        ];
        for (unlinked, expected) in cases {
            let settings = MavenSettings {
                unlinked_projects: unlinked.iter().map(|s| s.to_string()).collect(),
                ..Default::default()
            };
            let mut poms = UnlinkedProjects::from_model(&model, &settings).import_poms(&model);
            if let Some(poms) = &mut poms {
                poms.sort();
            }
            assert_eq!(poms, expected.map(|e| e.iter().map(|s| s.to_string()).collect::<Vec<_>>()), "{unlinked:?}");
        }
    }

    #[test]
    fn child_module_inherits_parent_declared_plugin_prefix_and_coordinates() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("child")).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            r#"<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>parent</artifactId>
  <version>1.0.0-SNAPSHOT</version>
  <packaging>pom</packaging>
  <modules><module>child</module></modules>
  <build>
    <plugins>
      <plugin>
        <groupId>io.spring.javaformat</groupId>
        <artifactId>spring-javaformat-maven-plugin</artifactId>
        <version>0.0.38</version>
      </plugin>
    </plugins>
  </build>
</project>"#,
        )
        .unwrap();
        std::fs::write(
            root.join("child/pom.xml"),
            r#"<project>
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.example</groupId>
    <artifactId>parent</artifactId>
    <version>1.0.0-SNAPSHOT</version>
  </parent>
  <artifactId>child</artifactId>
</project>"#,
        )
        .unwrap();

        let model = load_with_repo(root, None);
        for pom in ["pom.xml", "child/pom.xml"] {
            let proj = model.projects.iter().find(|p| p.pom == pom).expect(pom);
            let plugin = proj
                .plugins
                .iter()
                .find(|p| p.prefix == "spring-javaformat")
                .unwrap_or_else(|| panic!("spring-javaformat plugin missing on {pom}: {:?}", proj.plugins));
            assert_eq!(plugin.group_id, "io.spring.javaformat");
            assert_eq!(plugin.artifact_id, "spring-javaformat-maven-plugin");
            assert_eq!(plugin.version.as_deref(), Some("0.0.38"));
        }
    }
}

#[cfg(test)]
mod duplicate_dependency_tests {
    use super::*;

    #[test]
    fn duplicate_dependencies_flags_same_key_across_versions_and_scopes_with_exact_ranges() {
        let pom = r#"<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.30</version>
    </dependency>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <scope>test</scope>
    </dependency>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.34</version>
      <scope>provided</scope>
    </dependency>
  </dependencies>
</project>"#;
        let dups = duplicate_dependencies(pom, Path::new("/tmp/missing/pom.xml"), None);
        assert_eq!(dups.len(), 2);
        assert_eq!(dups[0].coordinate, "org.projectlombok:lombok");
        assert_eq!(dups[0].other_lines, vec![14]);
        assert_eq!(dups[0].extra_other_lines, 0);
        assert_eq!(dups[0].open_tag, Range::new(Pos::new(3, 4), Pos::new(3, 16)));
        assert_eq!(dups[0].element, Range::new(Pos::new(3, 4), Pos::new(7, 17)));

        assert_eq!(dups[1].coordinate, "org.projectlombok:lombok");
        assert_eq!(dups[1].other_lines, vec![4]);
        assert_eq!(dups[1].extra_other_lines, 0);
        assert_eq!(dups[1].open_tag, Range::new(Pos::new(13, 4), Pos::new(13, 16)));
        assert_eq!(dups[1].element, Range::new(Pos::new(13, 4), Pos::new(18, 17)));
    }

    #[test]
    fn duplicate_dependencies_lists_multiple_lines_and_handles_same_line_entries() {
        let pom = "<project>\n  <dependencies>\n    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>\n    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>\n    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>\n  </dependencies>\n</project>";
        let dups = duplicate_dependencies(pom, Path::new("pom.xml"), None);
        assert_eq!(
            dups.iter().map(|d| d.other_lines.clone()).collect::<Vec<_>>(),
            vec![vec![4, 5], vec![3, 5], vec![3, 4]]
        );

        let same_line = "<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency></dependencies></project>";
        let same = duplicate_dependencies(same_line, Path::new("pom.xml"), None);
        assert_eq!(same.len(), 2);
        assert_eq!(same[0].other_lines, vec![1]);
        assert_eq!(same[1].other_lines, vec![1]);
    }

    #[test]
    fn duplicate_dependencies_matches_maven_management_key_for_type_and_classifier() {
        let pom = r#"<project>
  <dependencies>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><type>jar</type></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><type>pom</type></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><classifier>linux-x86_64</classifier></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><classifier>osx-aarch_64</classifier></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><type>jar</type><classifier>linux-x86_64</classifier></dependency>
  </dependencies>
</project>"#;
        let dups = duplicate_dependencies(pom, Path::new("pom.xml"), None);
        assert_eq!(
            dups.iter().map(|d| (d.coordinate.as_str(), d.other_lines.as_slice())).collect::<Vec<_>>(),
            vec![
                ("io.netty:netty-transport", &[4][..]),
                ("io.netty:netty-transport", &[3][..]),
                ("io.netty:netty-transport:jar:linux-x86_64", &[8][..]),
                ("io.netty:netty-transport:jar:linux-x86_64", &[6][..]),
            ]
        );
    }

    #[test]
    fn duplicate_dependencies_scopes_independently_across_blocks_and_ignores_plugin_config_and_exclusions() {
        let pom = r#"<project>
  <dependencyManagement>
    <dependencies>
      <dependency><groupId>g</groupId><artifactId>shared</artifactId><version>1.0</version></dependency>
      <dependency><groupId>g</groupId><artifactId>bom</artifactId><type>pom</type><scope>import</scope></dependency>
      <dependency><groupId>g</groupId><artifactId>bom</artifactId><type>pom</type><scope>import</scope></dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>g</groupId>
      <artifactId>shared</artifactId>
      <exclusions>
        <exclusion><groupId>g</groupId><artifactId>excluded</artifactId></exclusion>
      </exclusions>
    </dependency>
    <dependency><groupId>g</groupId><artifactId>excluded</artifactId></dependency>
  </dependencies>
  <profiles>
    <profile>
      <id>dev</id>
      <dependencies>
        <dependency><groupId>g</groupId><artifactId>shared</artifactId><version>2.0</version></dependency>
      </dependencies>
    </profile>
    <profile>
      <id>prod</id>
      <dependencies>
        <dependency><groupId>g</groupId><artifactId>shared</artifactId><version>3.0</version></dependency>
        <dependency><groupId>g</groupId><artifactId>only-prod</artifactId></dependency>
        <dependency><groupId>g</groupId><artifactId>only-prod</artifactId></dependency>
      </dependencies>
    </profile>
  </profiles>
  <build>
    <plugins>
      <plugin>
        <artifactId>p1</artifactId>
        <configuration>
          <dependencies>
            <dependency><groupId>g</groupId><artifactId>cfg</artifactId></dependency>
            <dependency><groupId>g</groupId><artifactId>cfg</artifactId></dependency>
          </dependencies>
        </configuration>
        <dependencies>
          <dependency><groupId>g</groupId><artifactId>driver</artifactId></dependency>
          <dependency><groupId>g</groupId><artifactId>driver</artifactId></dependency>
        </dependencies>
      </plugin>
      <plugin>
        <artifactId>p2</artifactId>
        <dependencies>
          <dependency><groupId>g</groupId><artifactId>driver</artifactId></dependency>
        </dependencies>
      </plugin>
    </plugins>
    <pluginManagement>
      <plugins>
        <plugin>
          <artifactId>pm</artifactId>
          <dependencies>
            <dependency><groupId>g</groupId><artifactId>pm-dep</artifactId></dependency>
            <dependency><groupId>g</groupId><artifactId>pm-dep</artifactId></dependency>
          </dependencies>
        </plugin>
      </plugins>
    </pluginManagement>
  </build>
</project>"#;
        let dups = duplicate_dependencies(pom, Path::new("pom.xml"), None);
        assert_eq!(
            dups.iter().map(|d| (d.coordinate.as_str(), d.open_tag.start.line + 1)).collect::<Vec<_>>(),
            vec![
                ("g:bom:pom", 5),
                ("g:bom:pom", 6),
                ("g:only-prod", 30),
                ("g:only-prod", 31),
                ("g:driver", 46),
                ("g:driver", 47),
                ("g:pm-dep", 62),
                ("g:pm-dep", 63),
            ]
        );
    }

    #[test]
    fn duplicate_dependencies_handles_comments_cdata_namespaces_utf16_and_incomplete_xml() {
        let commented = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <dependencies>
    <!-- <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency> -->
    <dependency><groupId><![CDATA[g]]></groupId><artifactId>a</artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId><![CDATA[a&amp;b]]></artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId>a&amp;b</artifactId></dependency>
  </dependencies>
</project>"#;
        assert!(duplicate_dependencies(commented, Path::new("pom.xml"), None).is_empty());

        let prefixed = r#"<m:project xmlns:m="http://maven.apache.org/POM/4.0.0">
  <m:dependencies>
    <m:dependency desc="a>b"><m:groupId>g</m:groupId><m:artifactId>a</m:artifactId></m:dependency>
    <m:dependency><m:groupId>g</m:groupId><m:artifactId>a</m:artifactId></m:dependency>
  </m:dependencies>
</m:project>"#;
        let dups = duplicate_dependencies(prefixed, Path::new("pom.xml"), None);
        assert_eq!(dups.len(), 2);
        assert_eq!(dups[0].open_tag, Range::new(Pos::new(2, 4), Pos::new(2, 29)));

        // Non-Maven XML namespaces are rejected.
        let msbuild = r#"<Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
  </dependencies>
</Project>"#;
        assert!(duplicate_dependencies(msbuild, Path::new("pom.xml"), None).is_empty());

        let wrong_ns = r#"<project xmlns="http://example.com/other">
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
  </dependencies>
</project>"#;
        assert!(duplicate_dependencies(wrong_ns, Path::new("pom.xml"), None).is_empty());

        // Incomplete XML while typing returns empty cleanly.
        let incomplete = "<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency><dependency><groupId>g</groupId><artifactId>a</artifactId></dependencies></project>";
        assert!(duplicate_dependencies(incomplete, Path::new("pom.xml"), None).is_empty());

        // UTF-16 columns stay accurate after surrogate-pair emoji in a comment on the same line.
        let emoji = "<project>\n  <dependencies>\n    <!-- 🚀 --><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>\n    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>\n  </dependencies>\n</project>";
        let emoji_dups = duplicate_dependencies(emoji, Path::new("pom.xml"), None);
        assert_eq!(emoji_dups.len(), 2);
        // "    <!-- 🚀 -->" is 4 + 5 + 2 (UTF-16) + 4 = 15 UTF-16 code units.
        assert_eq!(emoji_dups[0].open_tag, Range::new(Pos::new(2, 15), Pos::new(2, 27)));
    }

    #[test]
    fn duplicate_dependencies_resolves_builtin_profile_parent_repo_and_unsaved_properties() {
        // Built-ins (`project.groupId`, `project.parent.*`, `parent.*`), late `<properties>`, and profile scoping.
        let self_contained = r#"<project>
  <parent>
    <groupId>com.acme</groupId>
    <artifactId>root</artifactId>
    <version>1.0.0</version>
  </parent>
  <groupId>${project.parent.groupId}.services</groupId>
  <dependencies>
    <dependency><groupId>${project.parent.groupId}</groupId><artifactId>${core.art}</artifactId></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>core</artifactId></dependency>
    <dependency><groupId>${project.groupId}</groupId><artifactId>auth</artifactId></dependency>
    <dependency><groupId>com.acme.services</groupId><artifactId>auth</artifactId></dependency>
  </dependencies>
  <profiles>
    <profile>
      <id>p1</id>
      <properties><scoped.group>org.one</scoped.group></properties>
      <dependencies>
        <dependency><groupId>${scoped.group}</groupId><artifactId>x</artifactId></dependency>
        <dependency><groupId>org.one</groupId><artifactId>x</artifactId></dependency>
      </dependencies>
    </profile>
    <profile>
      <id>p2</id>
      <dependencies>
        <dependency><groupId>${scoped.group}</groupId><artifactId>x</artifactId></dependency>
        <dependency><groupId>org.one</groupId><artifactId>x</artifactId></dependency>
      </dependencies>
    </profile>
  </profiles>
  <properties>
    <core.art>core</core.art>
  </properties>
</project>"#;
        let dups = duplicate_dependencies(self_contained, Path::new("/tmp/missing/pom.xml"), None);
        assert_eq!(
            dups.iter().map(|d| (d.coordinate.as_str(), d.open_tag.start.line + 1)).collect::<Vec<_>>(),
            vec![
                ("com.acme:core", 9),
                ("com.acme:core", 10),
                ("com.acme.services:auth", 11),
                ("com.acme.services:auth", 12),
                ("org.one:x", 19),
                ("org.one:x", 20),
            ]
        );

        // Parent POM inherited properties + active profile selection + unsaved open-buffer edits winning over disk.
        let tmp = tempfile::tempdir().unwrap();
        let parent_header = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <groupId>com.example</groupId>
  <artifactId>parent</artifactId>
  <version>1.0</version>
"#;
        let child_header = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent>
    <groupId>com.example</groupId>
    <artifactId>parent</artifactId>
    <version>1.0</version>
  </parent>
  <artifactId>app</artifactId>
"#;
        let parent = format!(
            r#"{parent_header}
  <properties>
    <inherited.group>com.inherited</inherited.group>
    <overridden.art>from-parent</overridden.art>
  </properties>
  <profiles>
    <profile>
      <id>jdk21</id>
      <activation><jdk>21</jdk></activation>
      <properties><jdk.classifier>jdk21</jdk.classifier></properties>
    </profile>
  </profiles>
</project>"#
        );
        let child_on_disk = format!(
            r#"{child_header}
  <dependencies>
    <dependency><groupId>com.other</groupId><artifactId>unique</artifactId></dependency>
  </dependencies>
</project>"#
        );
        std::fs::create_dir_all(tmp.path().join("app")).unwrap();
        std::fs::write(tmp.path().join("pom.xml"), &parent).unwrap();
        let child_path = tmp.path().join("app/pom.xml");
        std::fs::write(&child_path, &child_on_disk).unwrap();

        // Unsaved buffer defines `<overridden.art>` + duplicates resolved via parent and JDK-activated profile!
        let unsaved_child = format!(
            r#"{child_header}
  <properties>
    <overridden.art>from-unsaved-child</overridden.art>
  </properties>
  <dependencies>
    <dependency><groupId>${{inherited.group}}</groupId><artifactId>${{overridden.art}}</artifactId></dependency>
    <dependency><groupId>com.inherited</groupId><artifactId>from-unsaved-child</artifactId></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>native</artifactId><classifier>${{jdk.classifier}}</classifier></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>native</artifactId><classifier>jdk21</classifier></dependency>
  </dependencies>
</project>"#
        );
        let with_jdk21 = duplicate_dependencies_with(
            &unsaved_child,
            &child_path,
            PomNavigationOptions { jdk_version: Some("21".into()), ..PomNavigationOptions::default() },
        );
        assert_eq!(
            with_jdk21.iter().map(|d| d.coordinate.as_str()).collect::<Vec<_>>(),
            vec![
                "com.inherited:from-unsaved-child",
                "com.inherited:from-unsaved-child",
                "com.acme:native:jar:jdk21",
                "com.acme:native:jar:jdk21",
            ]
        );
        // Without JDK 21 (or `-Pjdk21`), `${jdk.classifier}` does not match `jdk21`.
        let with_jdk17 = duplicate_dependencies_with(
            &unsaved_child,
            &child_path,
            PomNavigationOptions { jdk_version: Some("17".into()), ..PomNavigationOptions::default() },
        );
        assert_eq!(
            with_jdk17.iter().map(|d| d.coordinate.as_str()).collect::<Vec<_>>(),
            vec!["com.inherited:from-unsaved-child", "com.inherited:from-unsaved-child"]
        );

        // Parent POM resolved from local repository (`local_repo`) when absent via `relativePath`.
        let repo = tmp.path().join("m2");
        let repo_parent_dir = repo.join("com/remote/base-parent/3.0.0");
        std::fs::create_dir_all(&repo_parent_dir).unwrap();
        std::fs::write(
            repo_parent_dir.join("base-parent-3.0.0.pom"),
            r#"<project>
  <groupId>com.remote</groupId>
  <artifactId>base-parent</artifactId>
  <version>3.0.0</version>
  <properties><remote.group>org.remote.lib</remote.group></properties>
</project>"#,
        )
        .unwrap();
        let standalone_child = r#"<project>
  <parent>
    <groupId>com.remote</groupId>
    <artifactId>base-parent</artifactId>
    <version>3.0.0</version>
    <relativePath/>
  </parent>
  <artifactId>svc</artifactId>
  <dependencies>
    <dependency><groupId>${remote.group}</groupId><artifactId>api</artifactId></dependency>
    <dependency><groupId>org.remote.lib</groupId><artifactId>api</artifactId></dependency>
  </dependencies>
</project>"#;
        let repo_dups = duplicate_dependencies(standalone_child, &tmp.path().join("svc/pom.xml"), Some(repo));
        assert_eq!(repo_dups.len(), 2);
        assert_eq!(repo_dups[0].coordinate, "org.remote.lib:api");

        // `.mvn/maven.config` `-D` user properties and later active profiles beat earlier profile `<properties>`,
        // and `<profile><properties>` cannot clobber built-in `project.*` properties.
        let cfg_dir = tmp.path().join("cfg");
        std::fs::create_dir_all(cfg_dir.join(".mvn")).unwrap();
        std::fs::write(cfg_dir.join(".mvn/maven.config"), "-Dshared.group=org.cli.override\n").unwrap();
        let precedence_pom = r#"<project>
  <groupId>com.real</groupId>
  <artifactId>app</artifactId>
  <profiles>
    <profile>
      <id>p1</id>
      <properties>
        <shared.group>org.from.p1</shared.group>
        <active.art>from-p1</active.art>
        <project.groupId>com.fake</project.groupId>
      </properties>
      <dependencies>
        <dependency><groupId>${shared.group}</groupId><artifactId>u</artifactId></dependency>
        <dependency><groupId>org.cli.override</groupId><artifactId>u</artifactId></dependency>
        <dependency><groupId>${shared.group}</groupId><artifactId>no-dup</artifactId></dependency>
        <dependency><groupId>org.from.p1</groupId><artifactId>no-dup</artifactId></dependency>
        <dependency><groupId>com.a</groupId><artifactId>${active.art}</artifactId></dependency>
        <dependency><groupId>com.a</groupId><artifactId>from-p2</artifactId></dependency>
        <dependency><groupId>${project.groupId}</groupId><artifactId>bi</artifactId></dependency>
        <dependency><groupId>com.real</groupId><artifactId>bi</artifactId></dependency>
      </dependencies>
    </profile>
    <profile>
      <id>p2</id>
      <properties>
        <active.art>from-p2</active.art>
      </properties>
    </profile>
    <profile>
      <id>inactive</id>
      <properties>
        <shared.group>org.from.inactive</shared.group>
        <project.groupId>com.fake</project.groupId>
      </properties>
      <dependencies>
        <dependency><groupId>${shared.group}</groupId><artifactId>k</artifactId></dependency>
        <dependency><groupId>org.cli.override</groupId><artifactId>k</artifactId></dependency>
        <dependency><groupId>${project.groupId}</groupId><artifactId>bi2</artifactId></dependency>
        <dependency><groupId>com.real</groupId><artifactId>bi2</artifactId></dependency>
      </dependencies>
    </profile>
  </profiles>
</project>"#;
        let prec_dups = duplicate_dependencies_with(
            precedence_pom,
            &cfg_dir.join("pom.xml"),
            PomNavigationOptions { profiles: vec!["p1".into(), "p2".into()], ..PomNavigationOptions::default() },
        );
        assert_eq!(
            prec_dups.iter().map(|d| d.coordinate.as_str()).collect::<Vec<_>>(),
            vec![
                "org.cli.override:u",
                "org.cli.override:u",
                "com.a:from-p2",
                "com.a:from-p2",
                "com.real:bi",
                "com.real:bi",
                "org.cli.override:k",
                "org.cli.override:k",
                "com.real:bi2",
                "com.real:bi2",
            ]
        );
    }

    #[test]
    fn duplicate_dependencies_bounds_exponential_properties_and_caps_thousands_of_duplicates() {
        let fan = |name: &str| format!("${{{name}}}").repeat(20);
        let bomb_pom = format!(
            r#"<project>
  <properties>
    <p0></p0>
    <p1>{}</p1>
    <p2>{}</p2>
    <p3>{}</p3>
    <p4>{}</p4>
    <p5>{}</p5>
    <p6>{}</p6>
    <bomb>{}</bomb>
    <cyc.a>${{cyc.b}}</cyc.a>
    <cyc.b>${{cyc.a}}</cyc.b>
  </properties>
  <dependencies>
    <dependency><groupId>g-${{p6}}</groupId><artifactId>dag</artifactId></dependency>
    <dependency><groupId>g-${{p6}}</groupId><artifactId>dag</artifactId></dependency>
    <dependency><groupId>${{bomb}}</groupId><artifactId>x</artifactId></dependency>
    <dependency><groupId>${{bomb}}</groupId><artifactId>x</artifactId></dependency>
    <dependency><groupId>${{cyc.a}}</groupId><artifactId>y</artifactId></dependency>
    <dependency><groupId>${{cyc.a}}</groupId><artifactId>y</artifactId></dependency>
  </dependencies>
</project>"#,
            fan("p0"),
            fan("p1"),
            fan("p2"),
            fan("p3"),
            fan("p4"),
            fan("p5"),
            "${bomb}".repeat(10),
        );
        let dups = duplicate_dependencies(&bomb_pom, Path::new("pom.xml"), None);
        assert_eq!(dups.len(), 6);

        // 3,000 duplicates stay O(K) and cap `other_lines` at 5 with exact `extra_other_lines`.
        let count = 3000usize;
        let mut big = String::from("<project>\n  <dependencies>\n");
        for _ in 0..count {
            big.push_str("    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>\n");
        }
        big.push_str("  </dependencies>\n</project>");
        let big_dups = duplicate_dependencies(&big, Path::new("pom.xml"), None);
        assert_eq!(big_dups.len(), count);
        assert_eq!(big_dups[0].other_lines, vec![4, 5, 6, 7, 8]);
        assert_eq!(big_dups[0].extra_other_lines, (count - 6) as u32);
    }

    #[test]
    fn undefined_properties_resolves_own_parent_profiles_builtins_and_comments() {
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <properties>
    <own.version>1.0</own.version>
    <indirect>${own.version}</indirect>
  </properties>
  <dependencies>
    <!-- commented ${in.comment} is not a reference -->
    <dependency>
      <groupId>${undefined.group}</groupId>
      <artifactId>lib</artifactId>
      <version>${own.version}</version>
    </dependency>
    <dependency>
      <groupId>${project.groupId}</groupId>
      <artifactId>lib2</artifactId>
      <version>${pom.version}</version>
    </dependency>
    <dependency>
      <groupId>${maven.build.timestamp}</groupId>
      <artifactId>lib3</artifactId>
      <version>${profile.only}</version>
    </dependency>
  </dependencies>
  <profiles>
    <profile>
      <id>extra</id>
      <properties>
        <profile.only>2.0</profile.only>
      </properties>
    </profile>
  </profiles>
</project>"#;
        let found = undefined_properties(pom, Path::new("pom.xml"), None);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "undefined.group");
        assert_eq!(found[0].range.start.line, 8);
        assert_eq!(found[0].range.start.col, 15);
        assert_eq!(found[0].range.end.col, 15 + "${undefined.group}".len() as u32);
    }

    #[test]
    fn undefined_properties_inherits_parent_and_ignores_invalid_poms() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("pom.xml"),
            r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <groupId>com.acme</groupId>
  <artifactId>parent</artifactId>
  <version>1.0.0</version>
  <packaging>pom</packaging>
  <properties>
    <shared.group>org.acme.shared</shared.group>
  </properties>
</project>"#,
        )
        .unwrap();
        let child = tmp.path().join("app/pom.xml");
        std::fs::create_dir_all(tmp.path().join("app")).unwrap();
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent>
    <groupId>com.acme</groupId>
    <artifactId>parent</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>app</artifactId>
  <dependencies>
    <dependency>
      <groupId>${shared.group}</groupId>
      <artifactId>core</artifactId>
      <version>${child.missing}</version>
    </dependency>
  </dependencies>
</project>"#;
        let found = undefined_properties(pom, &child, None);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "child.missing");

        assert!(undefined_properties("<project><a>${x}</a>", Path::new("pom.xml"), None).is_empty());
        assert!(
            undefined_properties(
                r#"<project xmlns="http://example.com"><a>${x}</a></project>"#,
                Path::new("pom.xml"),
                None
            )
            .is_empty()
        );
    }

    #[test]
    fn pom_model_problems_reports_missing_coordinates_versions_and_invalid_values() {
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <packaging>weird</packaging>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>com.acme</groupId>
        <artifactId>managed</artifactId>
        <version>2.0</version>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>com.acme</groupId>
      <artifactId>managed</artifactId>
    </dependency>
    <dependency>
      <artifactId>no-group</artifactId>
      <version>1.0</version>
    </dependency>
    <dependency>
      <groupId>com.acme</groupId>
      <artifactId>unmanaged</artifactId>
      <scope>runtime</scope>
    </dependency>
    <dependency>
      <groupId>com.acme</groupId>
      <artifactId>bad</artifactId>
      <version>1.0</version>
      <scope>compile-time</scope>
      <optional>perhaps</optional>
    </dependency>
  </dependencies>
</project>"#;
        let found = pom_model_problems(pom, Path::new("pom.xml"), None);
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::InvalidValue
            && p.detail == "packaging"
            && p.value.as_deref() == Some("weird")));
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::MissingCoordinate
            && p.detail == "groupId"
            && p.container.as_deref() == Some("dependency")));
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::MissingVersion
            && p.detail == "com.acme:unmanaged"
            && p.insert_at.is_some()));
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::InvalidValue
            && p.detail == "scope"
            && p.value.as_deref() == Some("compile-time")));
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::InvalidValue
            && p.detail == "optional"
            && p.value.as_deref() == Some("perhaps")));
        assert!(!found.iter().any(|p| p.kind == PomModelProblemKind::MissingVersion && p.detail == "com.acme:managed"));
        assert!(
            !found.iter().any(|p| p.kind == PomModelProblemKind::InvalidValue && p.value.as_deref() == Some("runtime"))
        );
    }

    #[test]
    fn pom_model_problems_reports_duplicates() {
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <properties>
    <used.version>1.0</used.version>
    <used.version>2.0</used.version>
    <maven.compiler.release>17</maven.compiler.release>
  </properties>
  <build>
    <plugins>
      <plugin><artifactId>maven-compiler-plugin</artifactId><version>3.13</version></plugin>
      <plugin><artifactId>maven-compiler-plugin</artifactId><version>3.13</version></plugin>
    </plugins>
  </build>
  <profiles>
    <profile><id>dev</id></profile>
    <profile><id>dev</id></profile>
  </profiles>
  <repositories>
    <repository><id>central</id><url>https://repo</url></repository>
    <repository><id>central</id><url>https://repo</url></repository>
  </repositories>
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>a</artifactId><version>${used.version}</version></dependency>
  </dependencies>
</project>"#;
        let found = pom_model_problems(pom, Path::new("pom.xml"), None);
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::DuplicateDefinition
            && p.detail == "property"
            && p.value.as_deref() == Some("used.version")
            && p.first_line == Some(3)
            // The values differ and Maven uses the last one, so neither is safe to remove.
            && p.element.is_none()));
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::DuplicateDefinition
            && p.detail == "plugin"
            && p.value.as_deref() == Some("org.apache.maven.plugins:maven-compiler-plugin")
            && p.element.is_some()));
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::DuplicateDefinition
            && p.detail == "profile"
            && p.value.as_deref() == Some("dev")));
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::DuplicateDefinition
            && p.detail == "repository"
            && p.value.as_deref() == Some("central")));
    }

    #[test]
    fn pom_model_problems_report_unknown_elements_and_a_bad_model_version() {
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>3.0.0</modelVersion>
  <dependancies>
    <dependency><groupId>g</groupId></dependency>
  </dependancies>
  <dependencies>
    <dependency>
      <groupId>g</groupId>
      <artifactId>a</artifactId>
      <version>1.0</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
  <properties><any.prop>x</any.prop></properties>
</project>"#;
        let found = pom_model_problems(pom, Path::new("pom.xml"), None);
        assert!(found.iter().any(|p| p.kind == PomModelProblemKind::InvalidValue
            && p.detail == "modelVersion"
            && p.value.as_deref() == Some("3.0.0")));
        // Typo of <dependencies>, with the closest known element suggested; its children
        // are not descended into and the free-form <properties> stays quiet.
        let unknown: Vec<_> = found.iter().filter(|p| p.kind == PomModelProblemKind::UnknownElement).cloned().collect();
        assert_eq!(unknown.len(), 1);
        assert_eq!(unknown[0].detail, "dependancies");
        assert_eq!(unknown[0].container.as_deref(), Some("project"));
        assert_eq!(unknown[0].value.as_deref(), Some("dependencies"));
    }

    #[test]
    fn pom_dependency_versions_reads_literal_versions_with_utf16_offsets() {
        let pom = "<project>\n  <dependencies>\n    <dependency>\n      <groupId>org.apache.commons</groupId>\n      <artifactId>commons-lang3</artifactId>\n      <version>3.14.0</version>\n    </dependency>\n    <dependency>\n      <groupId>g</groupId>\n      <artifactId>prop</artifactId>\n      <version>${ver}</version>\n    </dependency>\n    <dependency>\n      <groupId>g</groupId>\n      <artifactId>snap</artifactId>\n      <version>1.0-SNAPSHOT</version>\n    </dependency>\n    <dependency>\n      <groupId>g</groupId>\n      <artifactId>range</artifactId>\n      <version>[1.0,2.0)</version>\n    </dependency>\n  </dependencies>\n</project>";
        let found = pom_dependency_versions(pom);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].group_id, "org.apache.commons");
        assert_eq!(found[0].artifact_id, "commons-lang3");
        assert_eq!(found[0].version, "3.14.0");
        let start = pom.find("3.14.0").unwrap();
        let end = start + "3.14.0".len();
        assert_eq!(found[0].from, pom[..start].encode_utf16().count() as u32);
        assert_eq!(found[0].to, pom[..end].encode_utf16().count() as u32);

        assert!(pom_dependency_versions("<project><a>${x}</a>").is_empty());
    }

    #[test]
    fn effective_pom_project_extracts_the_requested_module_with_declaration() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<projects>
  <project>
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.acme</groupId>
    <artifactId>parent</artifactId>
    <version>1.0</version>
  </project>
  <project>
    <modelVersion>4.0.0</modelVersion>
    <parent>
      <groupId>com.acme</groupId>
      <artifactId>parent</artifactId>
      <version>1.0</version>
    </parent>
    <artifactId>app</artifactId>
    <dependencies>
      <dependency><groupId>g</groupId><artifactId>a</artifactId><version>1.2</version></dependency>
    </dependencies>
  </project>
</projects>"#;
        let app = effective_pom_project(xml, "com.acme:app").unwrap();
        assert!(app.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<project>"));
        assert!(app.contains("<artifactId>app</artifactId>"));
        assert!(app.contains("<version>1.2</version>"));
        assert_eq!(app.matches("<project>").count(), 1);
        assert!(!app.contains("<packaging>pom</packaging>"));
        let parent = effective_pom_project(xml, "com.acme:parent").unwrap();
        assert!(parent.contains("<artifactId>parent</artifactId>"));
        assert!(!parent.contains("<artifactId>app</artifactId>"));
        assert!(effective_pom_project(xml, "com.acme:missing").is_none());
        let single = r#"<project><groupId>g</groupId><artifactId>a</artifactId></project>"#;
        assert_eq!(effective_pom_project(single, "g:a").unwrap(), format!("{single}\n"));
    }

    #[test]
    fn undefined_properties_recognizes_jvm_encoding_language_and_runtime() {
        let pom = r#"<project>
  <name>${java.runtime.name} ${java.runtime.version} ${user.language}</name>
  <properties>
    <project.build.sourceEncoding>${file.encoding}</project.build.sourceEncoding>
    <typo>${file.encodng}</typo>
  </properties>
</project>"#;
        let found = undefined_properties(pom, Path::new("pom.xml"), None);
        assert_eq!(found.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["file.encodng"]);
    }

    #[test]
    fn undefined_properties_ignores_java_system_properties_and_plugin_generated_values() {
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <properties>
    <os.name>${os.name}</os.name>
    <user.home>${user.home}</user.home>
    <java.home>${java.home}</java.home>
    <java.version>${java.version}</java.version>
  </properties>
  <build>
    <plugins>
      <plugin>
        <artifactId>maven-surefire-plugin</artifactId>
        <configuration>
          <argLine>-Dconfig.dir=${git.dirty} -Dclassifier=${os.detected.classifier}</argLine>
        </configuration>
      </plugin>
    </plugins>
  </build>
  <dependencies>
    <dependency>
      <groupId>${really.missing}</groupId>
      <artifactId>a</artifactId>
    </dependency>
  </dependencies>
</project>"#;
        let found = undefined_properties(pom, Path::new("pom.xml"), None);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "really.missing");

        let with_plugin = pom.replace("maven-surefire-plugin", "git-commit-id-plugin");
        assert!(undefined_properties(&with_plugin, Path::new("pom.xml"), None).is_empty());
    }

    #[test]
    fn pom_model_problems_accepts_schema_containers_and_skips_interpolated_values() {
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>${model.ver}</modelVersion>
  <packaging>${packaging.type}</packaging>
  <licenses><license><name>Apache 2</name><url>https://apache.org</url></license></licenses>
  <developers><developer><id>dev</id><roles><role>maintainer</role></roles></developer></developers>
  <contributors><contributor><name>Ada</name></contributor></contributors>
  <mailingLists><mailingList><name>dev</name><otherArchives><otherArchive>https://a</otherArchive></otherArchives></mailingList></mailingLists>
  <ciManagement><system>jenkins</system><notifiers><notifier><type>mail</type><address>a@b</address></notifier></notifiers></ciManagement>
  <distributionManagement>
    <snapshotRepository><id>snap</id><url>https://repo</url></snapshotRepository>
  </distributionManagement>
  <repositories><repository><id>r</id><url>https://repo</url></repository></repositories>
  <pluginRepositories><pluginRepository><id>pr</id><url>https://repo</url></pluginRepository></pluginRepositories>
  <build><extensions><extension><groupId>g</groupId><artifactId>ext</artifactId></extension></extensions></build>
  <reporting><plugins><plugin><artifactId>p</artifactId><reportSets><reportSet><inherited>true</inherited><reports><report>r</report></reports></reportSet></reportSets></plugin></plugins></reporting>
</project>"#;
        let found = pom_model_problems(pom, Path::new("pom.xml"), None);
        assert!(found.is_empty(), "unexpected problems: {found:?}");
    }

    #[test]
    fn pom_model_problems_skips_missing_version_when_parent_or_bom_is_unreadable() {
        let tmp = tempfile::tempdir().unwrap();
        let child = tmp.path().join("app/pom.xml");
        std::fs::create_dir_all(tmp.path().join("app")).unwrap();
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent><groupId>com.acme</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
  <artifactId>app</artifactId>
  <dependencyManagement>
    <dependencies>
      <dependency><groupId>com.acme</groupId><artifactId>bom</artifactId><version>1.0</version><type>pom</type><scope>import</scope></dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency><groupId>com.acme</groupId><artifactId>unmanaged</artifactId></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>managed</artifactId><version>1.0</version><scope>runtime</scope><optional>${opt}</optional></dependency>
  </dependencies>
</project>"#;
        // Neither the parent POM nor the BOM is in the local repository: no version error.
        assert!(pom_model_problems(pom, &child, Some(tmp.path().join("m2"))).is_empty());

        // Write the parent and the BOM into that local repository; now the missing version is real.
        let repo = tmp.path().join("m2/com/acme");
        std::fs::create_dir_all(repo.join("parent/1.0")).unwrap();
        std::fs::write(
            repo.join("parent/1.0/parent-1.0.pom"),
            "<project><groupId>com.acme</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging></project>",
        )
        .unwrap();
        std::fs::create_dir_all(repo.join("bom/1.0")).unwrap();
        std::fs::write(
            repo.join("bom/1.0/bom-1.0.pom"),
            "<project><groupId>com.acme</groupId><artifactId>bom</artifactId><version>1.0</version><packaging>pom</packaging></project>",
        )
        .unwrap();
        let found = pom_model_problems(pom, &child, Some(tmp.path().join("m2")));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, PomModelProblemKind::MissingVersion);
        assert_eq!(found[0].detail, "com.acme:unmanaged");
    }

    #[test]
    fn pom_model_problems_allows_bom_and_extension_defined_packagings() {
        let pom = |packaging: &str, extra: &str| {
            format!(
                r#"<project xmlns="http://maven.apache.org/POM/4.0.0"><packaging>{packaging}</packaging>{extra}</project>"#
            )
        };
        assert!(pom_model_problems(&pom("bom", ""), Path::new("pom.xml"), None).is_empty());
        assert!(
            pom_model_problems(
                &pom("hpi", "<build><plugins><plugin><artifactId>maven-hpi-plugin</artifactId><extensions>true</extensions></plugin></plugins></build>"),
                Path::new("pom.xml"),
                None
            )
            .is_empty()
        );
        assert!(
            pom_model_problems(
                &pom("aar", "<build><extensions><extension><groupId>com.android.tools.build</groupId><artifactId>gradle</artifactId></extension></extensions></build>"),
                Path::new("pom.xml"),
                None
            )
            .is_empty()
        );
        assert!(pom_model_problems(&pom("weird", ""), Path::new("pom.xml"), None).iter().any(|p| {
            p.kind == PomModelProblemKind::InvalidValue
                && p.detail == "packaging"
                && p.value.as_deref() == Some("weird")
        }));
    }

    #[test]
    fn pom_inspections_wait_for_the_parent_chain_and_respect_its_extensions() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("app");
        std::fs::create_dir_all(&app).unwrap();
        let child = app.join("pom.xml");
        let m2 = Some(tmp.path().join("m2"));
        let pom = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent><groupId>com.acme</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
  <artifactId>app</artifactId>
  <packaging>hpi</packaging>
  <description>${from.parent}</description>
</project>"#;
        let counts =
            || (undefined_properties(pom, &child, m2.clone()).len(), pom_model_problems(pom, &child, m2.clone()).len());
        assert_eq!(counts(), (0, 0), "the parent isn't there yet");

        let parent = |build: &str| {
            let text = format!(
                "<project><groupId>com.acme</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging>{build}</project>"
            );
            std::fs::write(tmp.path().join("pom.xml"), text).unwrap();
        };
        parent("");
        assert_eq!(counts(), (1, 1));
        parent(
            "<build><plugins><plugin><artifactId>os-maven-plugin</artifactId><extensions>true</extensions></plugin></plugins></build>",
        );
        assert_eq!(counts(), (0, 0));

        parent("");
        std::fs::create_dir_all(tmp.path().join(".mvn")).unwrap();
        std::fs::write(tmp.path().join(".mvn/extensions.xml"), "<extensions/>").unwrap();
        assert_eq!(counts(), (0, 0));
    }

    #[test]
    fn pom_model_problems_leaves_inferred_and_profile_managed_versions_alone() {
        let dependency =
            "<dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency></dependencies>";
        let problems = |pom: String| pom_model_problems(&pom, Path::new("pom.xml"), None);
        let model = |version: &str| {
            format!("<project xmlns=\"http://maven.apache.org/POM/{version}\"><parent/>{dependency}</project>")
        };
        assert!(problems(model("4.1.0")).is_empty());
        assert!(!problems(model("4.0.0")).is_empty());

        let managed = dependency.replace("</artifactId>", "</artifactId><version>1</version>");
        let profile = |management: &str| {
            format!("<project><profiles><profile><id>p</id>{management}{dependency}</profile></profiles></project>")
        };
        assert!(problems(profile(&format!("<dependencyManagement>{managed}</dependencyManagement>"))).is_empty());
        assert_eq!(problems(profile("")).len(), 1);
    }

    #[test]
    fn pom_model_problems_adds_no_second_element_beside_an_empty_one() {
        let pom = "<project><dependencies><dependency><groupId></groupId><artifactId>a</artifactId></dependency>\
                   <dependency><groupId>g</groupId><artifactId>a</artifactId><version/></dependency></dependencies></project>";
        let found = pom_model_problems(pom, Path::new("pom.xml"), None);
        assert_eq!(found.len(), 2);
        assert!(found.iter().all(|p| p.insert_at.is_none()));
    }
}

#[cfg(test)]
mod load_coalescing_tests {
    use super::*;

    fn test_load_key(root: &Path, others: OpenParentsKey) -> LoadKey {
        LoadKey {
            root: root.to_path_buf(),
            local_repo: None,
            activation: ProfileActivation::default(),
            linked_projects: Vec::new(),
            unlinked_projects: Vec::new(),
            tops: vec![root.join("pom.xml")],
            others,
        }
    }

    fn test_model_version(version: &str) -> MavenModel {
        MavenModel {
            projects: vec![MavenProject { version: version.to_owned(), ..Default::default() }],
            ..Default::default()
        }
    }

    fn wait_for_flight_waiters(key: &LoadKey, expected: usize) {
        loop {
            let flight = load_flights().lock().unwrap_or_else(|e| e.into_inner()).get(key).cloned();
            let waiters = flight.map_or(0, |f| f.state.lock().unwrap_or_else(|e| e.into_inner()).waiters);
            if waiters >= expected {
                return;
            }
            std::thread::yield_now();
        }
    }

    #[test]
    fn concurrent_load_from_poms_with_same_key_runs_once_and_shares_result() {
        use std::sync::Barrier;
        use std::sync::atomic::AtomicUsize;

        let tmp = tempfile::tempdir().unwrap();
        let key = test_load_key(tmp.path(), OpenParentsKey::Empty);
        let runs = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));

        let leader = {
            let (key, runs, entered, release) = (key.clone(), runs.clone(), entered.clone(), release.clone());
            std::thread::spawn(move || {
                coalesce_load(key, || {
                    runs.fetch_add(1, Ordering::SeqCst);
                    entered.wait();
                    release.wait();
                    test_model_version("1.0")
                })
            })
        };

        entered.wait();
        let followers: Vec<_> = (0..3)
            .map(|_| {
                let (key, runs) = (key.clone(), runs.clone());
                std::thread::spawn(move || {
                    coalesce_load(key, || {
                        runs.fetch_add(1, Ordering::SeqCst);
                        test_model_version("unexpected")
                    })
                })
            })
            .collect();

        wait_for_flight_waiters(&key, 3);
        release.wait();

        let expected = test_model_version("1.0");
        assert_eq!(leader.join().unwrap(), expected);
        for follower in followers {
            assert_eq!(follower.join().unwrap(), expected);
        }
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn concurrent_load_from_poms_with_different_keys_run_in_parallel() {
        use std::sync::Barrier;

        let tmp = tempfile::tempdir().unwrap();
        let key_a = test_load_key(&tmp.path().join("a"), OpenParentsKey::Empty);
        let key_b = test_load_key(&tmp.path().join("b"), OpenParentsKey::Empty);
        let both_inside = Arc::new(Barrier::new(2));

        let ta = {
            let b = both_inside.clone();
            std::thread::spawn(move || {
                coalesce_load(key_a, || {
                    b.wait();
                    test_model_version("a")
                })
            })
        };
        let tb = std::thread::spawn(move || {
            coalesce_load(key_b, || {
                both_inside.wait();
                test_model_version("b")
            })
        });

        assert_eq!(ta.join().unwrap(), test_model_version("a"));
        assert_eq!(tb.join().unwrap(), test_model_version("b"));

        // Distinct `OpenParents::new` closures on the same root never coalesce with each other.
        let p1 = OpenParents::new(Vec::new);
        let p2 = OpenParents::new(Vec::new);
        let key_1 = test_load_key(tmp.path(), p1.key.clone());
        let key_2 = test_load_key(tmp.path(), p2.key.clone());
        let both_custom = Arc::new(Barrier::new(2));
        let t1 = {
            let b = both_custom.clone();
            std::thread::spawn(move || {
                coalesce_load(key_1, || {
                    b.wait();
                    test_model_version("p1")
                })
            })
        };
        let t2 = std::thread::spawn(move || {
            coalesce_load(key_2, || {
                both_custom.wait();
                test_model_version("p2")
            })
        });
        assert_eq!(t1.join().unwrap(), test_model_version("p1"));
        assert_eq!(t2.join().unwrap(), test_model_version("p2"));
    }

    #[test]
    fn invalidated_load_does_not_share_stale_result_with_new_callers() {
        use std::sync::Barrier;
        use std::sync::atomic::AtomicUsize;

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let scope = OpenParentsKey::Scope { root: root.clone(), cache: root.join("cache") };
        let key = test_load_key(&root, scope);
        let runs = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));

        let leader = {
            let (key, runs, entered, release) = (key.clone(), runs.clone(), entered.clone(), release.clone());
            std::thread::spawn(move || {
                coalesce_load(key, || {
                    runs.fetch_add(1, Ordering::SeqCst);
                    entered.wait();
                    release.wait();
                    test_model_version("v1")
                })
            })
        };

        entered.wait();
        let before = {
            let (key, runs) = (key.clone(), runs.clone());
            std::thread::spawn(move || {
                coalesce_load(key, || {
                    runs.fetch_add(1, Ordering::SeqCst);
                    test_model_version("unexpected")
                })
            })
        };
        wait_for_flight_waiters(&key, 1);

        invalidate_loads(&root);

        let after = {
            let (key, runs) = (key.clone(), runs.clone());
            std::thread::spawn(move || {
                coalesce_load(key, || {
                    runs.fetch_add(1, Ordering::SeqCst);
                    test_model_version("v2")
                })
            })
        };
        wait_for_flight_waiters(&key, 2);
        release.wait();

        assert_eq!(leader.join().unwrap(), test_model_version("v1"));
        assert_eq!(before.join().unwrap(), test_model_version("v1"));
        assert_eq!(after.join().unwrap(), test_model_version("v2"));
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn panicking_load_leader_wakes_waiters_and_recovers() {
        use std::sync::Barrier;

        let tmp = tempfile::tempdir().unwrap();
        let key = test_load_key(tmp.path(), OpenParentsKey::Empty);
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));

        let leader = {
            let (key, entered, release) = (key.clone(), entered.clone(), release.clone());
            std::thread::spawn(move || {
                coalesce_load(key, || {
                    entered.wait();
                    release.wait();
                    panic!("simulated leader panic");
                })
            })
        };

        entered.wait();
        let waiter = {
            let key = key.clone();
            std::thread::spawn(move || coalesce_load(key, || test_model_version("recovered")))
        };
        wait_for_flight_waiters(&key, 1);
        release.wait();

        assert!(leader.join().is_err());
        assert_eq!(waiter.join().unwrap(), test_model_version("recovered"));
    }

    #[test]
    fn load_from_poms_for_scope_key_and_sequential_reloads() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cache = root.join("cache");
        let a = OpenParents::for_scope(root.to_path_buf(), cache.clone(), Vec::new);
        let b = OpenParents::for_scope(root.to_path_buf(), cache.clone(), Vec::new);
        let other = OpenParents::for_scope(root.join("other"), cache, Vec::new);
        assert_eq!(a.key, b.key);
        assert_ne!(a.key, other.key);
        assert_ne!(a.key, OpenParents::default().key);
        assert_ne!(a.key, OpenParents::new(Vec::new).key);

        assert!(is_load_input_path(Path::new("pom.xml")));
        assert!(is_load_input_path(Path::new(".mvn/maven.config")));
        assert!(is_load_input_path(Path::new("settings.xml")));
        assert!(is_load_input_path(Path::new("custom.pom")));
        assert!(!is_load_input_path(Path::new("src/Main.java")));
        assert!(!is_load_input_path(Path::new("app.log")));

        let pom = |v: &str| {
            format!("<project><groupId>g</groupId><artifactId>a</artifactId><version>{v}</version></project>")
        };
        std::fs::write(root.join("pom.xml"), pom("1.0.0")).unwrap();
        let tops = vec![root.join("pom.xml")];
        let m1 = load_from_poms(root, None, &ProfileActivation::default(), &Default::default(), tops.clone(), &a);
        assert_eq!(m1.projects[0].version, "1.0.0");

        std::fs::write(root.join("pom.xml"), pom("2.0.0")).unwrap();
        let m2 = load_from_poms(root, None, &ProfileActivation::default(), &Default::default(), tops, &b);
        assert_eq!(m2.projects[0].version, "2.0.0");
    }

    #[test]
    fn property_usages_finds_definitions_and_references() {
        let pom = "<project>\n  <properties>\n    <commons.version>3.14.0</commons.version>\n  </properties>\n  <dependencies>\n    <dependency>\n      <version>${commons.version}</version>\n    </dependency>\n    <plugin>\n      <version>${commons.version}</version>\n    </plugin>\n  </dependencies>\n</project>";
        let at = pom.find("${commons.version}").unwrap();
        let line = pom[..at].matches('\n').count() as u32;
        let col = pom[..at].rsplit('\n').next().unwrap().encode_utf16().count() as u32;
        let pos = Pos::new(line, col + 3);
        assert_eq!(property_name_at(pom, pos).as_deref(), Some("commons.version"));
        let decl_line = pom.find("<commons.version>").unwrap();
        let decl_pos = Pos::new(
            pom[..decl_line].matches('\n').count() as u32,
            pom[..decl_line + 4].rsplit('\n').next().unwrap().encode_utf16().count() as u32,
        );
        assert_eq!(property_name_at(pom, decl_pos).as_deref(), Some("commons.version"));
        assert_eq!(property_name_at(pom, Pos::new(0, 0)), None);

        let usages = property_usages_in(pom, "commons.version");
        assert_eq!(usages.len(), 3);
        assert_eq!(usages[0].start.line, 2);
        assert_eq!(usages[0].start.col, 5);
        assert_eq!(usages[0].end.col, 5 + "commons.version".len() as u32);
        assert_eq!(usages[1].start.line, 6);
        assert_eq!(usages[2].start.line, 9);
        assert!(property_usages_in(pom, "other.version").is_empty());
    }

    #[test]
    fn property_usages_treat_pom_and_project_prefixes_as_aliases_both_ways() {
        let pom = "<project>\n  <name>App</name>\n  <properties>\n    <version>${pom.version}</version>\n  </properties>\n</project>";
        assert_eq!(property_usages_in(pom, "pom.version").len(), 1);
        assert_eq!(property_usages_in(pom, "project.version").len(), 1);
        assert!(property_usages_in(pom, "project.other").is_empty());
    }
}
