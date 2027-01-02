//! Repository version lookups for manifest inspections and completion.
use super::build::workspace::pom_scope;
use crate::Host;
use ide_build::pom_edit::ArtifactKey;
use ide_command::command;
use ide_core::{CancellationToken, DocId, FileEdit, IdeError, IdeResult, RequestId, WorkspaceEdit};
use ide_workspace::dependencies::{
    DependencyVersionSource, DependencyVersions, ManifestDependency, PythonRequirements, UnsatisfiedRequirement, cargo,
    go, gradle, maven, npm, pypi, python,
};
use std::collections::BTreeMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Command;

/// Cargo discovers its config from the invocation directory up through its
/// ancestors, then CARGO_HOME. Suppress the public lookup for any applicable
/// replacement/unknown source instead of translating Cargo's configuration.
fn cargo_public_lookup_allowed(manifest: &Path, cargo_home: Option<&Path>) -> bool {
    let public = |dir: &Path| {
        ["config", "config.toml"].into_iter().all(|name| match std::fs::read_to_string(dir.join(name)) {
            Ok(text) => cargo::allows_public_registry(&text),
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        })
    };
    manifest.ancestors().skip(1).all(|dir| public(&dir.join(".cargo"))) && cargo_home.is_none_or(public)
}

fn cargo_public_environment_allowed(var: impl Fn(&str) -> Option<std::ffi::OsString>) -> bool {
    var("CARGO_REGISTRIES_CRATES_IO_INDEX").is_none_or(|value| value.to_str().is_some_and(cargo::public_registry_index))
        && var("CARGO_SOURCE_CRATES_IO_REPLACE_WITH").is_none()
        && var("CARGO_SOURCE_CRATES_IO_REGISTRY")
            .is_none_or(|value| value.to_str().is_some_and(cargo::public_registry_index))
}

struct CratesIo;
impl DependencyVersionSource for CratesIo {
    fn id(&self) -> &'static str {
        "crates-io"
    }

    fn fetch(&self, package: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let path = cargo::index_path(package).ok_or_else(|| IdeError::internal("invalid crate name"))?;
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        let text = ide_tools::Http::new(&search_path)?.https_only().get_text_limited(
            &format!("https://index.crates.io/{path}"),
            Some(16 * 1024 * 1024),
            cancel,
        )?;
        cargo::parse_index(&text).ok_or_else(|| IdeError::internal("invalid sparse index"))
    }
}

/// A cache key for a `package` that is not a filesystem-safe name (a Maven
/// coordinate with dots, a query): hashed under the source's id.
pub(crate) fn hashed_key(id: &str, package: &str) -> String {
    let mut hash = DefaultHasher::new();
    package.hash(&mut hash);
    format!("{id}-{:016x}", hash.finish())
}

/// Maven Central's group-id suggestions: the search endpoint's groups matching
/// a typed prefix, most recently updated first.
pub(crate) struct MavenCentralGroups;
impl DependencyVersionSource for MavenCentralGroups {
    fn id(&self) -> &'static str {
        "maven-central-groups"
    }

    fn cache_key(&self, prefix: &str) -> Option<String> {
        Some(hashed_key(self.id(), prefix))
    }

    fn fetch(&self, prefix: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let url = maven::groups_url(prefix).ok_or_else(|| IdeError::internal("invalid group prefix"))?;
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        let text =
            ide_tools::Http::new(&search_path)?.https_only().get_text_limited(&url, Some(1024 * 1024), cancel)?;
        maven::parse_search_groups(&text).ok_or_else(|| IdeError::internal("invalid search response"))
    }
}

/// The artifacts of one group matching a typed prefix, from the same endpoint.
pub(crate) struct MavenCentralArtifacts {
    pub group: String,
}
impl DependencyVersionSource for MavenCentralArtifacts {
    fn id(&self) -> &'static str {
        "maven-central-artifacts-v2"
    }

    fn cache_key(&self, prefix: &str) -> Option<String> {
        Some(hashed_key(self.id(), &format!("{}\u{1}{prefix}", self.group)))
    }

    fn fetch(&self, prefix: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let url =
            maven::artifacts_url(&self.group, prefix).ok_or_else(|| IdeError::internal("invalid artifact prefix"))?;
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        let text =
            ide_tools::Http::new(&search_path)?.https_only().get_text_limited(&url, Some(1024 * 1024), cancel)?;
        let entries = maven::parse_search_artifacts_with_versions(&text)
            .ok_or_else(|| IdeError::internal("invalid search response"))?;
        Ok(entries.into_iter().map(|(a, v)| maven::encode_artifact_version(&a, v.as_deref())).collect())
    }
}

/// Artifacts across all groups matching a typed `artifactId` prefix, from the same endpoint
/// (for completing `<artifactId>` before `<groupId>` is filled).
pub(crate) struct MavenCentralArtifactsByName;
impl DependencyVersionSource for MavenCentralArtifactsByName {
    fn id(&self) -> &'static str {
        "maven-central-artifacts-by-name"
    }

    fn cache_key(&self, prefix: &str) -> Option<String> {
        Some(hashed_key(self.id(), prefix))
    }

    fn fetch(&self, prefix: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let url =
            maven::artifacts_by_prefix_url(prefix).ok_or_else(|| IdeError::internal("invalid artifact prefix"))?;
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        let text =
            ide_tools::Http::new(&search_path)?.https_only().get_text_limited(&url, Some(1024 * 1024), cancel)?;
        let entries = maven::parse_search_artifact_entries(&text, prefix)
            .ok_or_else(|| IdeError::internal("invalid search response"))?;
        Ok(entries.iter().map(maven::encode_artifact_entry).collect())
    }
}

/// Google Maven's master index of group ids, cached like a version list.
pub(crate) struct GoogleMavenGroups;
impl DependencyVersionSource for GoogleMavenGroups {
    fn id(&self) -> &'static str {
        "google-maven-groups"
    }

    fn cache_key(&self, _: &str) -> Option<String> {
        Some(hashed_key(self.id(), "groups"))
    }

    fn fetch(&self, _: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        let text = ide_tools::Http::new(&search_path)?.https_only().get_text_limited(
            maven::GOOGLE_MAVEN_GROUPS_URL,
            Some(1024 * 1024),
            cancel,
        )?;
        Ok(maven::parse_google_groups(&text))
    }
}

/// The artifacts of one group in Google Maven's group index.
pub(crate) struct GoogleMavenArtifacts {
    pub group: String,
}
impl DependencyVersionSource for GoogleMavenArtifacts {
    fn id(&self) -> &'static str {
        "google-maven-artifacts"
    }

    fn cache_key(&self, _: &str) -> Option<String> {
        Some(hashed_key(self.id(), &self.group))
    }

    fn fetch(&self, _: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let url =
            maven::google_artifacts_url(&self.group).ok_or_else(|| IdeError::internal("invalid Google Maven group"))?;
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        let text =
            ide_tools::Http::new(&search_path)?.https_only().get_text_limited(&url, Some(2 * 1024 * 1024), cancel)?;
        Ok(maven::parse_google_artifacts(&text))
    }
}

/// Every version published of one `group:artifact` on Central, newest first.
pub(crate) struct MavenCentralVersions;
impl DependencyVersionSource for MavenCentralVersions {
    fn id(&self) -> &'static str {
        "maven-central-versions"
    }

    fn cache_key(&self, coordinates: &str) -> Option<String> {
        Some(hashed_key(self.id(), coordinates))
    }

    fn fetch(&self, coordinates: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let (group, artifact) = coordinates.split_once(':').ok_or_else(|| IdeError::internal("invalid coordinates"))?;
        let url = maven::metadata_url(group, artifact).ok_or_else(|| IdeError::internal("invalid coordinates"))?;
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        let text =
            ide_tools::Http::new(&search_path)?.https_only().get_text_limited(&url, Some(2 * 1024 * 1024), cancel)?;
        Ok(maven::parse_metadata_versions(&text))
    }
}

/// One Maven repository's version metadata (Google Maven, Maven Central or a plugin portal).
struct MavenRepository {
    id: &'static str,
    base: &'static str,
}
impl DependencyVersionSource for MavenRepository {
    fn id(&self) -> &'static str {
        self.id
    }

    fn cache_key(&self, coordinates: &str) -> Option<String> {
        Some(hashed_key(self.id(), coordinates))
    }

    fn fetch(&self, coordinates: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        fetch_maven_versions(self.base, coordinates, cancel)
    }
}

fn fetch_maven_versions(base: &str, coordinates: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
    let (group, artifact) = coordinates.split_once(':').ok_or_else(|| IdeError::internal("invalid coordinates"))?;
    let url = maven::repository_metadata_url(base, group, artifact)
        .ok_or_else(|| IdeError::internal("invalid coordinates"))?;
    let search_path = std::env::var_os("PATH").unwrap_or_default();
    let text =
        ide_tools::Http::new(&search_path)?.https_only().get_text_limited(&url, Some(2 * 1024 * 1024), cancel)?;
    let mut versions = maven::parse_metadata_versions(&text);
    versions.sort_by(|a, b| maven::compare_versions(b, a));
    Ok(versions)
}

/// A Maven repository declared by the project's Gradle settings or build scripts.
struct ExternalMaven {
    base: String,
}
impl DependencyVersionSource for ExternalMaven {
    fn id(&self) -> &'static str {
        "gradle-maven"
    }

    fn cache_key(&self, coordinates: &str) -> Option<String> {
        Some(hashed_key(self.id(), &format!("{}\u{1}{coordinates}", self.base)))
    }

    fn fetch(&self, coordinates: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        fetch_maven_versions(&self.base, coordinates, cancel)
    }
}

/// The folder, settings and build scripts of the build that declares the catalog `path`: the nearest one
/// around it, else the window's.
pub(crate) fn gradle_project_files(project: &crate::Project, path: &Path) -> (PathBuf, String, String) {
    let read = |dir: &Path, names: &[&str]| -> String {
        for name in names {
            if let Ok(text) = project.text_of(&dir.join(name))
                && !text.is_empty()
            {
                return text;
            }
        }
        String::new()
    };
    let settings = |dir: &Path| read(dir, &["settings.gradle.kts", "settings.gradle"]);
    let nearest = |root: &Path| {
        path.ancestors().skip(1).take_while(|dir| dir.starts_with(root)).find(|dir| {
            let text = settings(dir);
            !text.is_empty() && is_declared_gradle_catalog(&text, path)
        })
    };
    let mut root = project.root.clone();
    let mut settings_dir = nearest(&root).unwrap_or(&project.root);
    // A project next to the window's folder, unless the window's settings name the file.
    if !path.starts_with(&root) && !names_outside(&settings(&root), &root, path) {
        let member = pom_scope(project, path).root;
        if let Some(dir) = nearest(&member) {
            settings_dir = dir;
            root = member;
        }
    }
    let root = &root;
    let settings_text = settings(settings_dir);
    let mut build_text = String::new();
    let mut current = path.parent().map(Path::to_path_buf);
    while let Some(dir) = current {
        if dir.starts_with(root) {
            let text = read(&dir, &["build.gradle.kts", "build.gradle"]);
            if !text.is_empty() {
                build_text.push_str(&text);
                build_text.push('\n');
            }
        }
        if dir == settings_dir {
            break;
        }
        let Some(parent) = dir.parent() else { break };
        current = Some(parent.to_path_buf());
    }
    if !path.starts_with(root) {
        let text = read(root, &["build.gradle.kts", "build.gradle"]);
        if !text.is_empty() {
            build_text.push_str(&text);
        }
    }
    (settings_dir.to_path_buf(), settings_text, build_text)
}

/// Whether the settings in `root` hold the path of `path`, a file outside that folder.
fn names_outside(settings_text: &str, root: &Path, path: &Path) -> bool {
    let slashes = |path: &Path| path.to_string_lossy().replace('\\', "/");
    let relative = root.ancestors().enumerate().find_map(|(up, dir)| {
        let rest = path.strip_prefix(dir).ok()?;
        Some("../".repeat(up) + &slashes(rest))
    });
    relative.is_some_and(|file| settings_text.contains(&file)) || settings_text.contains(&slashes(path))
}

pub(crate) fn is_declared_gradle_catalog(settings_text: &str, path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else { return false };
    let conventional = name.to_ascii_lowercase().ends_with(".versions.toml")
        && path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .is_some_and(|dir| dir.eq_ignore_ascii_case("gradle"));
    if conventional {
        return true;
    }
    settings_text.contains(name) || settings_text.contains(&path.to_string_lossy().replace('\\', "/"))
}

/// The IDE's direct Central metadata calls cannot reproduce Maven's effective
/// repository routing. Read only candidate configuration and parent POMs;
/// never run Maven or resolve repository credentials to decide permission.
pub(super) fn maven_public_lookup_allowed(project: &crate::project::Project, path: &Path, text: &str) -> bool {
    use ide_build::maven::metadata_policy::{public_pom, public_settings};
    use ide_core::maven_config::MavenConfig;

    let scope = pom_scope(project, path);
    let dir = super::build::workspace::maven_dir(project, &scope, path);
    let m = &scope.settings.languages.java.maven;
    let home = dirs::home_dir();
    let check_settings = |path: &Path, optional: bool| match std::fs::read_to_string(path) {
        Ok(text) => public_settings(&text),
        Err(error) => optional && error.kind() == std::io::ErrorKind::NotFound,
    };

    // Global settings options are not resolved by MavenConfig. Unknown options
    // that may override routing are not a reason to fall back to Central.
    let settings_option = |arg: &str| arg.starts_with("-s") || arg.starts_with("--settings");
    let global_option = |arg: &str| arg.starts_with("-gs") || arg.starts_with("--global-settings");
    if std::env::var_os("MAVEN_ARGS").is_some_and(|args| {
        args.to_string_lossy().split_whitespace().any(|arg| settings_option(arg) || global_option(arg))
    }) {
        return false;
    }
    let mut settings_repository = None;
    let mut invocation_repository = None;
    let explicit_repository = ide_sdk::apply::setting_path(&scope.root, &m.local_repository);
    // Before the build model is available a nested POM may have its own .mvn
    // directory. Inspect the known invocation directory, the manifest's, and
    // any intermediate .mvn roots that a nested invocation could select. The
    // known invocation gets first choice of the local repository for parents.
    let manifest_dir = path.parent().unwrap_or(&dir);
    let intermediate = manifest_dir
        .ancestors()
        .take_while(|ancestor| ancestor.starts_with(&scope.root))
        .filter(|ancestor| ancestor.join(".mvn").is_dir());
    for dir in [&dir as &Path, manifest_dir].into_iter().chain(intermediate) {
        let config_path = MavenConfig::file(dir);
        let config = match std::fs::read_to_string(&config_path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(_) => return false,
        };
        if config.split_whitespace().any(global_option) {
            return false;
        }
        if explicit_repository.is_none() {
            let jvm = match std::fs::read_to_string(config_path.with_file_name("jvm.config")) {
                Ok(text) => text,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
                Err(_) => return false,
            };
            let names_repo = MavenConfig::parse(&config).properties.contains_key("maven.repo.local")
                || jvm.contains("maven.repo.local")
                || ["MAVEN_OPTS", "MAVEN_ARGS"].iter().any(|name| {
                    std::env::var_os(name).is_some_and(|value| value.to_string_lossy().contains("maven.repo.local"))
                });
            if names_repo {
                let Some(repo) = home
                    .as_deref()
                    .and_then(|home| MavenConfig::local_repository_in(dir, home, |name| std::env::var_os(name)))
                else {
                    return false;
                };
                if invocation_repository.as_ref().is_some_and(|known| known != &repo) {
                    return false;
                }
                invocation_repository = Some(repo);
            }
        }
        let override_file =
            ide_sdk::apply::setting_path(&scope.root, &m.user_settings).or_else(|| MavenConfig::user_settings_in(dir));
        if let Some(file) = override_file {
            if !check_settings(&file, false) {
                return false;
            }
            settings_repository = settings_repository.or_else(|| ide_build::maven::local_repository_of(&file));
        } else {
            if !m.user_settings.is_empty() || config.split_whitespace().any(settings_option) {
                return false;
            }
            if let Some(home) = &home {
                let file = home.join(".m2/settings.xml");
                if !check_settings(&file, true) {
                    return false;
                }
                settings_repository = settings_repository.or_else(|| ide_build::maven::local_repository_of(&file));
            }
        }
    }
    // An explicit Maven installation may supply another settings.xml. Do not
    // launch a wrapper, shell or version manager to find it.
    let maven_home = if !m.home.is_empty() {
        ide_sdk::apply::setting_path(&scope.root, &m.home)
    } else {
        std::env::var_os("MAVEN_HOME").or_else(|| std::env::var_os("M2_HOME")).map(PathBuf::from).or_else(|| {
            std::env::var_os("PATH")
                .into_iter()
                .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
                .map(|dir| dir.join(if cfg!(windows) { "mvn.cmd" } else { "mvn" }))
                .find_map(|mvn| ide_core::canonicalize(&mvn).ok())
        })
    };
    if let Some(home) = maven_home {
        let home = if home.is_file() {
            home.parent().and_then(Path::parent).map(Path::to_path_buf).unwrap_or(home)
        } else {
            home
        };
        let file = home.join("conf/settings.xml");
        if !check_settings(&file, true) {
            return false;
        }
        settings_repository = settings_repository.or_else(|| ide_build::maven::local_repository_of(&file));
    }

    let repo = explicit_repository
        .or(invocation_repository)
        .or(settings_repository)
        .or_else(|| home.map(|home| home.join(".m2/repository")))
        .and_then(|path| ide_core::canonicalize(&path).ok());
    let root = ide_core::canonicalize(&scope.root).unwrap_or(scope.root);
    public_pom(path, text, &root, repo.as_deref(), &|path| project.text_of(path).ok())
}

/// Upgrades `group_id:artifact_id` to the latest published version, editing the POM that
/// declares its version (or adding a `<dependencyManagement>` entry for a transitive dependency).
/// Returns the new version, or `None` when no newer version is available.
#[command(trust = trusted)]
pub async fn maven_update_dependency_version(
    host: &Host,
    window: &str,
    pom: String,
    group_id: String,
    artifact_id: String,
    current_version: String,
    request: RequestId,
) -> IdeResult<Option<String>> {
    let project = host.project(window)?;
    let config = host.config_dir.clone();
    let cache = host.dependency_versions.clone();
    let public_registries = !host.configured_registries_only();
    let cancel = host.begin_project_request(window, request);
    let result = host
        .blocking(move || {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if !public_registries {
                return Err(IdeError::invalid("Maven Central is not used: only the configured package registries are"));
            }
            let path = project.root.join(&pom);
            let text = project.text_of(&path)?;
            if !maven_public_lookup_allowed(&project, &path, &text) {
                return Err(IdeError::invalid(
                    "Maven Central is not used: the project's repository routing is not known to be public",
                ));
            }
            let package = format!("{group_id}:{artifact_id}");
            let central = MavenRepository { id: "maven-central-versions", base: maven::MAVEN_CENTRAL };
            let versions = cache.versions(&central, &package, &cancel)?;
            let Some(update) = gradle::update(&current_version, &versions) else { return Ok(None) };
            let key = ArtifactKey::new(&group_id, &artifact_id);
            let poms = super::build::pom_and_parents(&project, &config, &pom)?;
            let texts: Vec<&str> = poms.iter().map(|(_, text)| text.as_str()).collect();
            let Some(edits) = ide_build::pom_edit::update_version(&texts, &key, &current_version, &update.latest)
            else {
                return Err(IdeError::not_found(format!(
                    "Version {current_version} of {key} is not defined in a pom.xml of this project"
                )));
            };
            let files = poms.iter().enumerate().filter_map(|(i, (path, _))| {
                let edits: Vec<_> = edits.iter().filter(|(at, _)| *at == i).map(|(_, edit)| edit.clone()).collect();
                (!edits.is_empty()).then(|| FileEdit::Edit { path: path.clone().into(), edits, version: None })
            });
            let changes = WorkspaceEdit { files: files.collect(), ..Default::default() };
            project.documents.apply_workspace_edit(&changes)?;
            Ok(Some(update.latest))
        })
        .await;
    host.end_request(request);
    result
}

/// Version lookups for Gradle catalogs: Google Maven for Android/Google groups, the plugin
/// portal for plugin markers, and Maven Central as the general fallback.
fn gradle_versions(
    cache: &ide_workspace::dependencies::VersionCache,
    package: &str,
    cancel: &CancellationToken,
    repositories: &gradle::RepositorySet,
) -> IdeResult<Vec<String>> {
    use gradle::RepositoryKind;
    let google = MavenRepository { id: "google-maven", base: maven::GOOGLE_MAVEN };
    let central = MavenRepository { id: "maven-central-versions", base: maven::MAVEN_CENTRAL };
    let portal = MavenRepository { id: "gradle-plugin-portal", base: maven::GRADLE_PLUGIN_PORTAL };
    gradle_versions_with(package, repositories, |kind| match kind {
        RepositoryKind::Google => cache.versions(&google, package, cancel),
        RepositoryKind::MavenCentral => cache.versions(&central, package, cancel),
        RepositoryKind::PluginPortal => cache.versions(&portal, package, cancel),
        RepositoryKind::MavenLocal => Ok(Vec::new()),
        RepositoryKind::Maven { url } if url.starts_with("https://") => {
            cache.versions(&ExternalMaven { base: url.clone() }, package, cancel)
        }
        RepositoryKind::Maven { .. } => Ok(Vec::new()),
    })
}

fn gradle_versions_with(
    package: &str,
    repositories: &gradle::RepositorySet,
    mut fetch: impl FnMut(&gradle::RepositoryKind) -> IdeResult<Vec<String>>,
) -> IdeResult<Vec<String>> {
    use gradle::RepositoryKind;
    let group = package.split_once(':').map(|(group, _)| group).unwrap_or("");
    let artifact = package.split_once(':').map(|(_, artifact)| artifact).unwrap_or("");
    let plugin_marker = !group.is_empty() && artifact == format!("{group}.gradle.plugin");
    if let Some(declared) = repositories.repositories_for(group, plugin_marker) {
        for repository in declared {
            let versions = fetch(&repository.kind)?;
            if !versions.is_empty() {
                return Ok(versions);
            }
        }
        return Ok(Vec::new());
    }
    let google_group = group.starts_with("androidx.")
        || group.starts_with("com.android.")
        || group.starts_with("android.arch.")
        || group.starts_with("com.google.android.")
        || group.starts_with("com.google.firebase")
        || group.starts_with("com.google.gms");
    let order = if plugin_marker {
        if google_group {
            vec![RepositoryKind::Google, RepositoryKind::PluginPortal, RepositoryKind::MavenCentral]
        } else {
            vec![RepositoryKind::PluginPortal, RepositoryKind::Google, RepositoryKind::MavenCentral]
        }
    } else if google_group {
        vec![RepositoryKind::Google, RepositoryKind::MavenCentral]
    } else {
        vec![RepositoryKind::MavenCentral, RepositoryKind::Google]
    };
    for source in order {
        let versions = fetch(&source)?;
        if !versions.is_empty() {
            return Ok(versions);
        }
    }
    Ok(Vec::new())
}

/// Check each project npmrc from the manifest directory to the workspace root.
/// A nested workspace can have its own routing, so even a warm public cache
/// must not supply versions for packages configured to use another registry.
fn npm_public_lookup_allowed(root: &Path, manifest: &Path, package: &str) -> bool {
    if !manifest.starts_with(root) {
        return false;
    }
    manifest.ancestors().skip(1).take_while(|dir| dir.starts_with(root)).all(|dir| {
        match std::fs::read_to_string(dir.join(".npmrc")) {
            Ok(text) => !npm::has_non_public_registry(&text, package),
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        }
    })
}

struct NpmRegistry;
impl DependencyVersionSource for NpmRegistry {
    fn id(&self) -> &'static str {
        "npm"
    }

    /// Scoped names (`@scope/name`) aren't file-name safe.
    fn cache_key(&self, package: &str) -> Option<String> {
        let mut hash = DefaultHasher::new();
        package.hash(&mut hash);
        Some(format!("{}-{:016x}", self.id(), hash.finish()))
    }

    fn fetch(&self, package: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let path = npm::registry_path(package).ok_or_else(|| IdeError::internal("invalid package name"))?;
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        // The abbreviated metadata: the full document of a large package runs to tens of megabytes.
        let text = ide_tools::Http::new(&search_path)?
            .https_only()
            .accept("application/vnd.npm.install-v1+json")
            .get_text_limited(&format!("https://registry.npmjs.org/{path}"), Some(32 * 1024 * 1024), cancel)?;
        npm::registry_versions(&text).ok_or_else(|| IdeError::internal("invalid registry metadata"))
    }
}

/// PyPI, unless the project installs from another index: a private package may have a public
/// namesake, and its name is not sent anywhere unasked.
struct PypiSource<'a> {
    /// Asked before the first request only; it can start pip.
    private_index: &'a (dyn Fn() -> IdeResult<bool> + Sync),
}
impl DependencyVersionSource for PypiSource<'_> {
    fn id(&self) -> &'static str {
        "pypi"
    }

    /// PEP 503 names may contain dots or underscores, so hash the normalized name.
    fn cache_key(&self, package: &str) -> Option<String> {
        Some(hashed_key(self.id(), &pypi::normalize(package)))
    }

    fn fetch(&self, package: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        if (self.private_index)()? {
            return Err(IdeError::unavailable("the project installs packages from another index than PyPI"));
        }
        let url = pypi::project_url(package).ok_or_else(|| IdeError::internal("invalid package name"))?;
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        let text = ide_tools::Http::new(&search_path)?.https_only().get_text_limited_or_empty_on_404(
            &url,
            16 * 1024 * 1024,
            cancel,
        )?;
        // The helper's body for a 404.
        if text == "[]" {
            return Ok(Vec::new());
        }
        let project = pypi::parse_project(&text).ok_or_else(|| IdeError::internal("invalid PyPI response"))?;
        Ok(pypi::sorted_versions(&project.versions))
    }
}

struct GoModules {
    root: PathBuf,
    env: BTreeMap<String, String>,
}

impl DependencyVersionSource for GoModules {
    fn id(&self) -> &'static str {
        "go-modules"
    }

    fn cache_key(&self, package: &str) -> Option<String> {
        let mut hash = DefaultHasher::new();
        (&self.root, &self.env, package).hash(&mut hash);
        Some(format!("{}-{:016x}", self.id(), hash.finish()))
    }

    fn fetch(&self, package: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
        let search = self
            .env
            .get("PATH")
            .map(std::ffi::OsString::from)
            .unwrap_or_else(|| ide_core::tool_path::search_path_in(&self.root));
        let go = ide_core::tool_path::find_command("go", &search, &self.root)
            .ok_or_else(|| IdeError::unavailable("Go SDK is unavailable"))?;
        // A partially edited go.mod is often invalid. Query outside it while
        // keeping the SDK and proxy/private module configuration.
        let dir = tempfile::tempdir()?;
        let mut cmd = Command::new(go);
        cmd.current_dir(dir.path())
            .env("PATH", search)
            .envs(&self.env)
            .env("GO111MODULE", "on")
            .env("GOFLAGS", "")
            .env("GOWORK", "off")
            .env("GIT_TERMINAL_PROMPT", "0")
            .args(["list", "-m", "-versions", "-f", "{{range .Versions}}{{println .}}{{end}}", "--", package]);
        let query = cancel.child_token();
        // Fetches run on Host::blocking's Tokio pool, which keeps a runtime current.
        let deadline = tokio::spawn({
            let query = query.clone();
            async move {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                query.cancel();
            }
        });
        let output = ide_tools::run_streamed(cmd, &query, &|_| {});
        deadline.abort();
        Ok(go::listed_versions(&output?))
    }
}

#[cfg(test)]
mod catalog_tests;

#[cfg(all(test, unix))]
#[path = "dependencies/go_tests.rs"]
mod go_tests;

/// The workspace member `path` is in, else the project, with its settings.
pub(crate) fn go_project(
    project: &crate::Project,
    config_dir: &Path,
    path: &Path,
) -> IdeResult<(PathBuf, ide_core::settings::Settings)> {
    let member = ide_workspace::workspace::Workspace::load(&project.root)?.and_then(|workspace| {
        workspace
            .projects
            .into_iter()
            .filter(|root| **root != project.root && path.starts_with(root))
            .max_by_key(|root| root.components().count())
    });
    let settings = match &member {
        Some(root) => ide_workspace::SettingsStore::load(config_dir, Some(root)).effective(),
        None => project.settings.effective(),
    };
    Ok((member.unwrap_or_else(|| project.root.clone()), settings))
}

fn go_source(project: &crate::Project, config_dir: &Path, path: &Path) -> IdeResult<GoModules> {
    let (root, settings) = go_project(project, config_dir, path)?;
    let mut env = BTreeMap::new();
    ide_sdk::go::configure_environment(&root, &settings, &mut env);
    Ok(GoModules { root, env })
}

#[command(trust = trusted)]
pub async fn dependency_versions(
    host: &Host,
    window: &str,
    doc: DocId,
    offset: Option<u32>,
    request: RequestId,
) -> IdeResult<Vec<DependencyVersions>> {
    // `offset` limits a completion request to its version string; inspections omit it.
    let project = host.project(window)?;
    let cache = host.dependency_versions.clone();
    let config_dir = host.config_dir.clone();
    // npm and crates.io are asked directly; `go` goes through the configured GOPROXY.
    let public_registries = !host.configured_registries_only();
    let cancel = host.begin_project_read_request(window, request);
    let result = host
        .blocking(move || {
            let snap = project.documents.snapshot(doc)?;
            if snap.large || snap.read_only {
                return Ok(Vec::new());
            }
            if snap.path.file_name().is_some_and(|name| name == "go.mod") {
                let Some(dependency) = offset.and_then(|offset| go::dependency_at(&snap.text, offset)) else {
                    return Ok(Vec::new());
                };
                project.require_trust()?;
                let source = go_source(&project, &config_dir, snap.path.as_ref())?;
                let versions = cache.versions(&source, &dependency.package, &cancel)?;
                return Ok(vec![DependencyVersions { dependency, versions, update: None }]);
            }
            if snap.path.file_name().and_then(|name| name.to_str()).is_some_and(ide_build::maven::pom_name_ok) {
                if !public_registries || !maven_public_lookup_allowed(&project, snap.path.as_ref(), &snap.text) {
                    return Ok(Vec::new());
                }
                let central = MavenRepository { id: "maven-central-versions", base: maven::MAVEN_CENTRAL };
                let mut out = Vec::new();
                let declared = ide_build::maven::pom_dependency_versions(&snap.text);
                let wanted =
                    declared.into_iter().filter(|dep| offset.is_none_or(|pos| (dep.from..=dep.to).contains(&pos)));
                for dep in wanted {
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    let package = format!("{}:{}", dep.group_id, dep.artifact_id);
                    let mut versions = cache.versions(&central, &package, &cancel)?;
                    versions.sort_by(|a, b| maven::compare_versions(b, a));
                    let update = gradle::update(&dep.version, &versions);
                    out.push(DependencyVersions {
                        dependency: ManifestDependency {
                            package,
                            requirement: dep.version,
                            from: dep.from,
                            to: dep.to,
                        },
                        versions,
                        update,
                    });
                }
                return Ok(out);
            }
            let manifest = python::manifest(snap.path.as_ref(), &snap.text, &|path| std::fs::read_to_string(path).ok());
            if !manifest.requirements.is_empty() {
                if !public_registries || python::names_index(&snap.text) {
                    return Ok(Vec::new());
                }
                let private = std::sync::OnceLock::new();
                let private_index = || -> IdeResult<bool> {
                    if let Some(known) = private.get() {
                        return Ok(*known);
                    }
                    // Asking pip runs the project's interpreter.
                    project.require_trust()?;
                    let found = match super::sdk::effective_python(&config_dir, &project, Some(snap.path.as_ref())) {
                        Some(python) => {
                            ide_sdk::python::configured_index(&python, Some(&project.root), &cancel)?.is_some()
                        }
                        None => false,
                    };
                    Ok(*private.get_or_init(|| found))
                };
                let source = PypiSource { private_index: &private_index };
                let mut out = Vec::new();
                for python::PythonRequirement { dependency, specifier, .. } in manifest.requirements {
                    if offset.is_some_and(|pos| pos < dependency.from || pos > dependency.to) {
                        continue;
                    }
                    if !python::registry_requirement(&dependency.requirement) {
                        continue;
                    }
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    let versions = cache.versions(&source, &dependency.package, &cancel)?;
                    let update = match specifier.as_deref() {
                        Some(specifier) => python::update_specifier(specifier, &versions),
                        None => python::update(&dependency.requirement, &versions),
                    };
                    out.push(DependencyVersions { dependency, versions, update });
                }
                return Ok(out);
            }
            if !snap.path.file_name().is_some_and(|name| name == "Cargo.toml")
                && snap
                    .path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("toml"))
            {
                let (dir, settings_text, build_text) = gradle_project_files(&project, &snap.path);
                if !is_declared_gradle_catalog(&settings_text, &snap.path) {
                    return Ok(Vec::new());
                }
                let scope = pom_scope(&project, &dir);
                let maven_repo = ide_sdk::apply::maven_local_repository(&scope.root, &scope.settings)
                    .or_else(ide_sdk::apply::default_maven_repository);
                let gradle_home = ide_sdk::apply::gradle_user_home(&scope.root, &scope.settings);
                let repositories = gradle::repository_set(&settings_text, &build_text);
                let mut out = Vec::new();
                for dependency in gradle::dependencies(&snap.text) {
                    if offset.is_some_and(|pos| pos < dependency.from || pos > dependency.to) {
                        continue;
                    }
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    let mut versions =
                        gradle::local_versions(maven_repo.as_deref(), gradle_home.as_deref(), &dependency.package);
                    if public_registries {
                        for version in gradle_versions(&cache, &dependency.package, &cancel, &repositories)? {
                            if !versions.contains(&version) {
                                versions.push(version);
                            }
                        }
                    }
                    versions.sort_by(|a, b| maven::compare_versions(b, a));
                    let versions = gradle::compatible_versions(&dependency.requirement, &versions);
                    let update = gradle::update(&dependency.requirement, &versions);
                    out.push(DependencyVersions { dependency, versions, update });
                }
                return Ok(out);
            }
            if !public_registries {
                return Ok(Vec::new());
            }
            if snap.path.file_name().is_some_and(|name| name == "package.json") {
                let Some(dependency) = offset.and_then(|offset| npm::dependency_at(&snap.text, offset)) else {
                    return Ok(Vec::new());
                };
                if !npm_public_lookup_allowed(&project.root, snap.path.as_ref(), &dependency.package) {
                    return Ok(Vec::new());
                }
                let versions = cache.versions(&NpmRegistry, &dependency.package, &cancel)?;
                return Ok(vec![DependencyVersions { dependency, versions, update: None }]);
            }
            if snap.path.file_name().is_some_and(|name| name == "Cargo.toml") {
                // Do not launch Cargo or a login shell to discover configuration.
                let var = |name: &str| std::env::var_os(name);
                let cargo_home = var("CARGO_HOME")
                    .map(|home| project.root.join(home))
                    .or_else(|| dirs::home_dir().map(|home| home.join(".cargo")));
                if !cargo_public_environment_allowed(var)
                    || !cargo_public_lookup_allowed(snap.path.as_ref(), cargo_home.as_deref())
                {
                    return Ok(Vec::new());
                }
                let mut out = Vec::new();
                for dependency in cargo::dependencies(&snap.text) {
                    if offset.is_some_and(|pos| pos < dependency.from || pos > dependency.to) {
                        continue;
                    }
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    let versions = cache.versions(&CratesIo, &dependency.package, &cancel)?;
                    let update = cargo::update(&dependency.requirement, &versions);
                    out.push(DependencyVersions { dependency, versions, update });
                }
                return Ok(out);
            }
            Ok(Vec::new())
        })
        .await;
    host.end_request(request);
    result
}

/// The feature string at a position of a `Cargo.toml` and what its dependency offers.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CargoDependencyFeatures {
    pub package: String,
    /// UTF-16 offsets of the string's contents (quotes excluded).
    pub from: u32,
    pub to: u32,
    /// The other features the array lists.
    pub listed: Vec<String>,
    /// The dependency's own manifest, which `features` have their ranges in.
    pub manifest: ide_core::IpcPath,
    pub features: Vec<cargo::CargoPackageFeature>,
}

/// The features offered to the `features = […]` string at UTF-16 `offset` of a `Cargo.toml`, read
/// from the dependency's downloaded sources; `None` elsewhere, or when it isn't downloaded.
#[command(trust = trusted)]
pub async fn cargo_dependency_features(
    host: &Host,
    window: &str,
    doc: DocId,
    offset: u32,
    request: RequestId,
) -> IdeResult<Option<CargoDependencyFeatures>> {
    let project = host.project(window)?;
    let cancel = host.begin_project_read_request(window, request);
    let result = host
        .blocking(move || {
            let snap = project.documents.snapshot(doc)?;
            if snap.large || snap.path.file_name().is_none_or(|name| name != "Cargo.toml") {
                return Ok(None);
            }
            let Some(reference) = cargo::feature_at(&snap.text, offset) else { return Ok(None) };
            let Some(dir) = snap.path.parent() else { return Ok(None) };
            let Some((source, base)) = cargo_dependency_source(reference.source, &reference.key, &snap.text, dir)
            else {
                return Ok(None);
            };
            let manifest = match &source.path {
                Some(path) => base.join(path).join("Cargo.toml"),
                None => {
                    // Cargo runs what the project's configuration names.
                    project.require_trust()?;
                    let settings = project.settings.effective();
                    let packages = ide_sdk::libraries::cargo_packages(dir, &project.root, &settings, &cancel);
                    let names = packages.iter().map(|package| package.name.as_str());
                    let Some(at) = cargo_package(names, &source.package, source.requirement.as_deref()) else {
                        return Ok(None);
                    };
                    packages[at].path.join("Cargo.toml")
                }
            };
            let Ok(text) = std::fs::read_to_string(&manifest) else { return Ok(None) };
            Ok(Some(CargoDependencyFeatures {
                package: source.package,
                from: reference.from,
                to: reference.to,
                listed: reference.listed,
                manifest: ide_core::canonicalize(&manifest).unwrap_or(manifest).into(),
                features: cargo::features(&text),
            }))
        })
        .await;
    host.end_request(request);
    result
}

/// Where a dependency of the manifest in `dir` is declared, and the folder its `path` is relative
/// to: the manifest itself, or for `workspace = true` the nearest one with `[workspace.dependencies]`.
fn cargo_dependency_source(
    source: cargo::DependencySource,
    key: &str,
    text: &str,
    dir: &Path,
) -> Option<(cargo::DependencySource, PathBuf)> {
    if !source.inherited {
        return Some((source, dir.to_path_buf()));
    }
    if let Some(own) = cargo::workspace_dependency(text, key) {
        return Some((own, dir.to_path_buf()));
    }
    dir.ancestors().skip(1).find_map(|root| {
        let text = std::fs::read_to_string(root.join("Cargo.toml")).ok()?;
        Some((cargo::workspace_dependency(&text, key)?, root.to_path_buf()))
    })
}

/// Of packages named `name version`, the newest of `name` that `requirement` allows.
fn cargo_package<'a>(packages: impl Iterator<Item = &'a str>, name: &str, requirement: Option<&str>) -> Option<usize> {
    let requirement = requirement.map(semver::VersionReq::parse).transpose().ok()?;
    packages
        .enumerate()
        .filter_map(|(at, package)| {
            let (package, version) = package.rsplit_once(' ')?;
            let version = semver::Version::parse(version).ok().filter(|_| package == name)?;
            requirement.as_ref().is_none_or(|r| r.matches(&version)).then_some((version, at))
        })
        .max()
        .map(|(_, at)| at)
}

/// The requirements of a `requirements*.txt`, `pyproject.toml` or `Pipfile` the project's
/// interpreter doesn't satisfy; `None` for other files, or with no local interpreter to ask.
#[command(trust = trusted)]
pub async fn python_requirements(
    host: &Host,
    window: &str,
    doc: DocId,
    request: RequestId,
) -> IdeResult<Option<PythonRequirements>> {
    let project = host.project(window)?;
    let config_dir = host.config_dir.clone();
    let cancel = host.begin_project_read_request(window, request);
    let result = host
        .blocking(move || {
            let snap = project.documents.snapshot(doc)?;
            if snap.large || snap.read_only {
                return Ok(None);
            }
            let manifest = python::manifest(snap.path.as_ref(), &snap.text, &|path| std::fs::read_to_string(path).ok());
            if manifest.requirements.is_empty() {
                return Ok(None);
            }
            // Running the interpreter runs project code (sitecustomize, .pth files).
            project.require_trust()?;
            let near = snap.path.parent().unwrap_or(std::path::Path::new(""));
            let Some(environment) = super::python::recent_effective_python(&config_dir, &project, near) else {
                return Ok(None);
            };
            let python = environment.interpreter;
            let requirements: Vec<&str> =
                manifest.requirements.iter().map(|r| r.dependency.requirement.as_str()).collect();
            let states = ide_sdk::python::unsatisfied_requirements(&python, &requirements, &cancel)?;
            let unsatisfied = manifest
                .requirements
                .into_iter()
                .zip(states)
                .filter_map(|(r, state)| {
                    state.map(|s| UnsatisfiedRequirement {
                        dependency: r.dependency,
                        installed: s.installed,
                        install: r.install,
                    })
                })
                .collect();
            let options = manifest.options;
            Ok(Some(PythonRequirements { python: python.into(), unsatisfied, options }))
        })
        .await;
    host.end_request(request);
    result
}

/// A project on pypi.org by its exact name; `None` when PyPI has no such project.
#[command(trust = outside_restricted)]
pub async fn pypi_package(
    host: &Host,
    window: &str,
    name: String,
    request: RequestId,
) -> IdeResult<Option<pypi::PypiPackage>> {
    let url = pypi::project_url(name.trim()).ok_or_else(|| IdeError::invalid("not a package name"))?;
    if host.configured_registries_only() {
        return Ok(None);
    }
    let cancel = host.begin_project_read_request(window, request);
    let result = host
        .blocking(move || {
            let search_path = std::env::var_os("PATH").unwrap_or_default();
            let text = ide_tools::Http::new(&search_path)?.https_only().get_text_limited_or_empty_on_404(
                &url,
                16 * 1024 * 1024,
                &cancel,
            )?;
            // The helper's body for a 404.
            if text == "[]" {
                return Ok(None);
            }
            pypi::parse_project(&text).map(Some).ok_or_else(|| IdeError::internal("invalid PyPI response"))
        })
        .await;
    host.end_request(request);
    result
}

/// PyPI project names containing `query`, best match first, 51 at most (50 are shown). Answers from a cached copy of
/// PyPI's name list, which the first search downloads and a search a day later refreshes.
#[command(trust = outside_restricted)]
pub async fn pypi_search(host: &Host, window: &str, query: String, request: RequestId) -> IdeResult<Vec<String>> {
    if host.configured_registries_only() {
        return Ok(Vec::new());
    }
    let names = host.pypi_names.clone();
    let cancel = host.begin_project_read_request(window, request);
    let result = host
        .blocking(move || {
            let fetch: pypi::Fetch = std::sync::Arc::new(|cancel: &CancellationToken| {
                let search_path = std::env::var_os("PATH").unwrap_or_default();
                ide_tools::Http::new(&search_path)?
                    .https_only()
                    .accept(pypi::SIMPLE_INDEX_ACCEPT)
                    .compressed()
                    .get_text_limited(pypi::SIMPLE_INDEX_URL, Some(256 * 1024 * 1024), cancel)
            });
            let index = names.index(&cancel, fetch)?;
            // One more than shown, so the UI can tell the list was cut.
            index.search(&query, 51, &cancel)
        })
        .await;
    host.end_request(request);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;

    struct Source;
    impl DependencyVersionSource for Source {
        fn id(&self) -> &'static str {
            "crates-io"
        }
        fn fetch(&self, _: &str, _: &CancellationToken) -> IdeResult<Vec<String>> {
            Ok(vec!["1.10.0".into(), "0.2.1".into()])
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn host_uses_synced_document_cache_and_cursor_filter_without_network() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let text = "# 中文 😀\n[dependencies]\ntokio = { version = \"0.2\", features = [\"full\"] }\nserde = \"1.0.100\"\nlocal = { path = \"../x\", version = \"0.2\" }\n";
        let path = root.join("Cargo.toml");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        for package in ["tokio", "serde"] {
            host.dependency_versions.versions(&Source, package, &CancellationToken::new()).unwrap();
        }
        let all = dependency_versions(&host, "main", info.id, None, RequestId(410)).await.unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].update.as_ref().unwrap().replacement, "1.10");
        assert!(all[1].update.is_none());
        let offset = all[1].dependency.from;
        let at_cursor = dependency_versions(&host, "main", info.id, Some(offset), RequestId(411)).await.unwrap();
        assert_eq!(at_cursor.len(), 1);
        assert_eq!(at_cursor[0].dependency.package, "serde");
        assert!(dependency_versions(&host, "main", info.id, Some(0), RequestId(412)).await.unwrap().is_empty());
        host.cancel_request(RequestId(413));
        assert!(dependency_versions(&host, "main", info.id, None, RequestId(413)).await.is_err());
        let other = root.join("other.toml");
        std::fs::write(&other, "[package]\nname = \"x\"\n").unwrap();
        let info = project.documents.open(&other).unwrap();
        assert!(dependency_versions(&host, "main", info.id, None, RequestId(414)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn requirements_are_checked_against_the_project_virtualenv() {
        let Some(base) = ide_core::tool_path::find_command(
            "python3",
            &ide_core::tool_path::search_path_in(&std::env::temp_dir()),
            &std::env::temp_dir(),
        ) else {
            return;
        };
        let temp = tempfile::tempdir().unwrap();
        let base_dir = ide_core::canonicalize(temp.path()).unwrap();
        let root = base_dir.join("project");
        std::fs::create_dir(&root).unwrap();
        let status = std::process::Command::new(base)
            .args(["-I", "-m", "venv", "--without-pip"])
            .arg(root.join(".venv"))
            .status()
            .unwrap();
        assert!(status.success());
        let text = "# 中文\nopenidea-missing-xyz>=1\n-r other.txt\n";
        let path = root.join("requirements.txt");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base_dir.join("local"), ..HostConfig::for_test(&base_dir) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        // Restricted Mode never runs the interpreter.
        assert!(python_requirements(&host, "main", info.id, RequestId(429)).await.is_err());
        project.trusted.store(true, std::sync::atomic::Ordering::Release);
        let found = python_requirements(&host, "main", info.id, RequestId(430)).await.unwrap().unwrap();
        assert!(found.python.0.starts_with(root.join(".venv")));
        assert_eq!(found.unsatisfied.len(), 1);
        assert_eq!(found.unsatisfied[0].dependency.package, "openidea-missing-xyz");
        assert_eq!(found.unsatisfied[0].installed, None);
        assert_eq!(found.unsatisfied[0].install.as_deref(), Some("openidea-missing-xyz>=1"));
        assert!(found.options.is_empty());
        // A repeated check answers from the Python environment cache.
        let again = python_requirements(&host, "main", info.id, RequestId(432)).await.unwrap().unwrap();
        assert_eq!(again.python, found.python);
        assert_eq!(again.unsatisfied.len(), 1);
        // Another manifest in the same directory shares that cached interpreter.
        let pyproject = root.join("pyproject.toml");
        std::fs::write(&pyproject, "[project]\ndependencies = [\"openidea-missing-xyz>=1\"]\n").unwrap();
        let info = project.documents.open(&pyproject).unwrap();
        let shared = python_requirements(&host, "main", info.id, RequestId(433)).await.unwrap().unwrap();
        assert_eq!(shared.python, found.python);
        assert_eq!(shared.unsatisfied.len(), 1);
        let other = root.join("notes.txt");
        std::fs::write(&other, text).unwrap();
        let info = project.documents.open(&other).unwrap();
        assert!(python_requirements(&host, "main", info.id, RequestId(431)).await.unwrap().is_none());
        host.close_project("main");
    }

    struct CachedPypi;
    impl DependencyVersionSource for CachedPypi {
        fn id(&self) -> &'static str {
            "pypi"
        }
        fn cache_key(&self, package: &str) -> Option<String> {
            PypiSource { private_index: &|| Ok(false) }.cache_key(package)
        }
        fn fetch(&self, package: &str, _: &CancellationToken) -> IdeResult<Vec<String>> {
            Ok(match pypi::normalize(package).as_str() {
                "requests" => vec!["3.0.0".into(), "2.32.3".into()],
                "django" => vec!["5.1.0".into(), "4.2.10".into(), "4.2.0".into()],
                "typing-extensions" => vec!["4.12.2".into()],
                "pytest" => vec!["8.3.0".into()],
                _ => vec![],
            })
        }
    }

    struct CachedNpm;
    impl DependencyVersionSource for CachedNpm {
        fn id(&self) -> &'static str {
            "npm"
        }
        fn cache_key(&self, package: &str) -> Option<String> {
            NpmRegistry.cache_key(package)
        }
        fn fetch(&self, _: &str, _: &CancellationToken) -> IdeResult<Vec<String>> {
            Ok(vec!["20.11.0".into(), "18.19.3".into()])
        }
    }

    struct CachedGoogle;
    impl DependencyVersionSource for CachedGoogle {
        fn id(&self) -> &'static str {
            "google-maven"
        }
        fn cache_key(&self, coordinates: &str) -> Option<String> {
            Some(hashed_key(self.id(), coordinates))
        }
        fn fetch(&self, _: &str, _: &CancellationToken) -> IdeResult<Vec<String>> {
            Ok(vec!["1.10.0".into(), "1.9.0".into()])
        }
    }

    struct CachedMavenCentral;
    impl DependencyVersionSource for CachedMavenCentral {
        fn id(&self) -> &'static str {
            "maven-central-versions"
        }
        fn cache_key(&self, coordinates: &str) -> Option<String> {
            Some(hashed_key(self.id(), coordinates))
        }
        fn fetch(&self, _: &str, _: &CancellationToken) -> IdeResult<Vec<String>> {
            Ok(vec!["2.1.0".into(), "2.0.0".into()])
        }
    }

    #[test]
    fn gradle_exclusive_private_group_does_not_use_public_cache() {
        let temp = tempfile::tempdir().unwrap();
        let cache = ide_workspace::dependencies::VersionCache::new(temp.path().to_path_buf());
        let cancel = CancellationToken::new();
        let settings = r#"
dependencyResolutionManagement {
    repositories {
        mavenCentral()
        exclusiveContent {
            forRepository { maven { url = uri("http://packages.invalid/maven") } }
            filter { includeGroup("com.synthetic.private") }
        }
    }
}
"#;
        let repositories = gradle::repository_set(settings, "");
        let private = "com.synthetic.private:fixture";
        let public = "com.synthetic.public:fixture";
        // The public cache is synthetic. HTTP is deliberately unsupported for metadata
        // requests, so no real package name or network request is involved in this test.
        for coordinate in [private, public] {
            cache.versions(&CachedMavenCentral, coordinate, &cancel).unwrap();
        }
        assert_eq!(gradle_versions(&cache, public, &cancel, &repositories).unwrap(), ["2.1.0", "2.0.0"]);
        assert!(
            gradle_versions(&cache, private, &cancel, &repositories).unwrap().is_empty(),
            "exclusive private coordinates must not consume even a warm public cache"
        );
    }

    #[test]
    fn gradle_exclusive_routes_do_not_fetch_unapproved_metadata() {
        use gradle::RepositoryKind;
        let settings = r#"
pluginManagement {
    repositories {
        gradlePluginPortal()
        exclusiveContent {
            forRepository { maven { url = uri("https://plugins.invalid/maven") } }
            filter { includeGroup("synthetic.plugin") }
        }
    }
}
dependencyResolutionManagement {
    repositories {
        mavenCentral()
        exclusiveContent {
            forRepository { maven { url = uri("https://packages.invalid/maven") } }
            filter { includeGroup("synthetic.private") }
        }
        exclusiveContent {
            forRepository { maven { url = uri(unresolvedUrl) } }
            filter { includeGroup("synthetic.unknown") }
        }
    }
}
"#;
        let repositories = gradle::repository_set(settings, "");
        for (coordinate, expected) in [
            ("synthetic.private:fixture", vec![RepositoryKind::Maven { url: "https://packages.invalid/maven".into() }]),
            ("synthetic.unknown:fixture", vec![]),
            ("synthetic.public:fixture", vec![RepositoryKind::MavenCentral]),
            (
                "synthetic.plugin:synthetic.plugin.gradle.plugin",
                vec![RepositoryKind::Maven { url: "https://plugins.invalid/maven".into() }],
            ),
            ("synthetic.plugin:library", vec![RepositoryKind::MavenCentral]),
        ] {
            let mut calls = Vec::new();
            let result = gradle_versions_with(coordinate, &repositories, |kind| {
                calls.push(kind.clone());
                // Even an empty/unavailable exclusive source may not fall
                // through to another repository.
                Ok(Vec::new())
            })
            .unwrap();
            assert!(result.is_empty());
            assert_eq!(calls, expected, "{coordinate}");
        }
    }

    #[test]
    fn gates_backend_catalog_paths_by_gradle_convention_or_settings() {
        assert!(is_declared_gradle_catalog("", Path::new("/p/gradle/libs.versions.toml")));
        assert!(is_declared_gradle_catalog(
            "versionCatalogs { create(\"tools\") { from(files(\"gradle/deps.toml\")) } }",
            Path::new("/p/gradle/deps.toml")
        ));
        assert!(is_declared_gradle_catalog(
            "versionCatalogs { create(\"shared\") { from(files(\"../shared/deps.toml\")) } }",
            Path::new("/shared/deps.toml")
        ));
        assert!(!is_declared_gradle_catalog("", Path::new("/p/gradle/deps.toml")));
        assert!(!is_declared_gradle_catalog("", Path::new("/p/config/deps.versions.toml")));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn gradle_catalog_exclusive_route_preserves_local_and_configured_only() {
        struct CachedExclusive;
        impl DependencyVersionSource for CachedExclusive {
            fn id(&self) -> &'static str {
                "gradle-maven"
            }
            fn cache_key(&self, coordinates: &str) -> Option<String> {
                ExternalMaven { base: "https://packages.invalid/maven".into() }.cache_key(coordinates)
            }
            fn fetch(&self, _: &str, _: &CancellationToken) -> IdeResult<Vec<String>> {
                Ok(vec!["3.0.0".into()])
            }
        }

        for configured_only in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(temp.path()).unwrap();
            let root = base.join("project");
            std::fs::create_dir_all(root.join("gradle")).unwrap();
            std::fs::create_dir_all(base.join("config")).unwrap();
            let m2 = base.join("m2");
            std::fs::create_dir_all(m2.join("com/synthetic/private/fixture/1.2.0")).unwrap();
            std::fs::write(m2.join("com/synthetic/private/fixture/1.2.0/fixture-1.2.0.pom"), "").unwrap();
            std::fs::write(
                base.join("config/settings.toml"),
                format!(
                    r#"[languages.java.gradle]
userHome = "{}"
[languages.java.maven]
localRepository = "{}"
[toolDownloads]
configuredRegistriesOnly = {configured_only}
"#,
                    base.join("gradle-home").to_string_lossy().replace('\\', "/"),
                    m2.to_string_lossy().replace('\\', "/"),
                ),
            )
            .unwrap();
            std::fs::write(
                root.join("settings.gradle.kts"),
                r#"
dependencyResolutionManagement {
    repositories {
        mavenCentral()
        exclusiveContent {
            forRepository { maven { url = uri("https://packages.invalid/maven") } }
            filter { includeGroup("com.synthetic.private") }
        }
    }
}
"#,
            )
            .unwrap();
            let path = root.join("gradle/libs.versions.toml");
            std::fs::write(
                &path,
                r#"[libraries]
private = "com.synthetic.private:fixture:1.0.0"
public = "com.synthetic.public:fixture:1.0.0"
"#,
            )
            .unwrap();
            let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
            let project = host.open_project("main", &root).unwrap();
            let info = project.documents.open(&path).unwrap();
            let cancel = CancellationToken::new();
            for coordinate in ["com.synthetic.private:fixture", "com.synthetic.public:fixture"] {
                host.dependency_versions.versions(&CachedMavenCentral, coordinate, &cancel).unwrap();
            }
            host.dependency_versions.versions(&CachedExclusive, "com.synthetic.private:fixture", &cancel).unwrap();
            let all = dependency_versions(&host, "main", info.id, None, RequestId(434)).await.unwrap();
            assert_eq!(all.len(), 2);
            let private = all.iter().find(|d| d.dependency.package == "com.synthetic.private:fixture").unwrap();
            let public = all.iter().find(|d| d.dependency.package == "com.synthetic.public:fixture").unwrap();
            if configured_only {
                assert_eq!(private.versions, ["1.2.0"]);
                assert!(public.versions.is_empty());
            } else {
                assert_eq!(private.versions, ["3.0.0", "1.2.0"]);
                assert_eq!(public.versions, ["2.1.0", "2.0.0"]);
            }
            host.close_project("main");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn gradle_catalog_checks_shared_versions_and_filters_the_cursor() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::create_dir_all(base.join("config")).unwrap();
        std::fs::write(
            base.join("config/settings.toml"),
            format!(
                r#"[languages.java.gradle]
userHome = "{}"
[languages.java.maven]
localRepository = "{}"
"#,
                base.join("gradle-home").to_string_lossy().replace('\\', "/"),
                base.join("m2").to_string_lossy().replace('\\', "/"),
            ),
        )
        .unwrap();
        let text = "[versions]\nandroidx-core = \"1.9.0\"\n\n[libraries]\ncore = { module = \"androidx.core:core-ktx\", version.ref = \"androidx-core\" }\nkotlin = \"org.jetbrains.kotlin:kotlin-stdlib:2.0.0\"\n";
        let path = root.join("gradle/libs.versions.toml");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        host.dependency_versions.versions(&CachedGoogle, "androidx.core:core-ktx", &CancellationToken::new()).unwrap();
        host.dependency_versions
            .versions(&CachedMavenCentral, "org.jetbrains.kotlin:kotlin-stdlib", &CancellationToken::new())
            .unwrap();
        let all = dependency_versions(&host, "main", info.id, None, RequestId(430)).await.unwrap();
        assert_eq!(all.len(), 2);
        let core = all.iter().find(|d| d.dependency.package == "androidx.core:core-ktx").unwrap();
        assert_eq!(core.dependency.requirement, "1.9.0");
        assert_eq!(core.update.as_ref().unwrap().replacement, "1.10.0");
        assert_eq!(&text[core.dependency.from as usize..core.dependency.to as usize], "1.9.0");
        let kotlin = all.iter().find(|d| d.dependency.package == "org.jetbrains.kotlin:kotlin-stdlib").unwrap();
        assert_eq!(kotlin.update.as_ref().unwrap().latest, "2.1.0");
        let at_cursor =
            dependency_versions(&host, "main", info.id, Some(kotlin.dependency.from), RequestId(431)).await.unwrap();
        assert_eq!(at_cursor.len(), 1);
        assert_eq!(at_cursor[0].dependency.package, "org.jetbrains.kotlin:kotlin-stdlib");
        assert!(dependency_versions(&host, "main", info.id, Some(0), RequestId(432)).await.unwrap().is_empty());
        let other = root.join("deps.toml");
        std::fs::write(&other, "[package]\nname = \"x\"\n").unwrap();
        let info = project.documents.open(&other).unwrap();
        // A TOML file with no catalog tables is not inspected.
        assert!(dependency_versions(&host, "main", info.id, None, RequestId(433)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cargo_config_source_replacement_suppresses_public_cache() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        let member = root.join("member");
        std::fs::create_dir_all(root.join(".cargo")).unwrap();
        std::fs::create_dir_all(&member).unwrap();
        let path = member.join("Cargo.toml");
        let text = "[dependencies]\nsynthetic-private = '1'\n";
        std::fs::write(&path, text).unwrap();
        let config = root.join(".cargo/config.toml");
        std::fs::write(
            &config,
            "[source.crates-io]\nreplace-with='corp'\n[source.corp]\nregistry='sparse+https://example.invalid/'",
        )
        .unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        host.dependency_versions.versions(&Source, "synthetic-private", &CancellationToken::new()).unwrap();
        assert_eq!(dependency_versions(&host, "main", info.id, None, RequestId(450)).await.unwrap().len(), 0);
        host.close_project("main");
    }

    #[test]
    fn cargo_project_and_global_config_routes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        let member = root.join("member");
        let home = temp.path().join("home");
        std::fs::create_dir_all(root.join(".cargo")).unwrap();
        std::fs::create_dir_all(&member).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let path = member.join("Cargo.toml");
        assert!(cargo_public_lookup_allowed(&path, Some(&home)));
        std::fs::write(root.join(".cargo/config"), "[source.crates-io]\nreplace-with='corp'").unwrap();
        assert!(!cargo_public_lookup_allowed(&path, Some(&home)));
        std::fs::remove_file(root.join(".cargo/config")).unwrap();
        std::fs::write(home.join("config.toml"), "[registries.crates-io]\nindex='https://example.invalid/'").unwrap();
        assert!(!cargo_public_lookup_allowed(&path, Some(&home)));
        assert!(!cargo_public_environment_allowed(
            |key| (key == "CARGO_REGISTRIES_CRATES_IO_INDEX").then(|| "https://example.invalid/".into())
        ));
        assert!(cargo_public_environment_allowed(|_| None));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn package_json_completes_the_version_at_the_cursor() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let text = "{\n  \"devDependencies\": { \"@types/node\": \"^20\" }\n}\n";
        let path = root.join("package.json");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        host.dependency_versions.versions(&CachedNpm, "@types/node", &CancellationToken::new()).unwrap();
        let offset = text.find("^20").unwrap() as u32 + 2;
        let found = dependency_versions(&host, "main", info.id, Some(offset), RequestId(420)).await.unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].dependency.package, "@types/node");
        assert_eq!(found[0].versions, ["20.11.0", "18.19.3"]);
        // Inspections (no offset) and positions outside a version ask nothing.
        assert!(dependency_versions(&host, "main", info.id, None, RequestId(421)).await.unwrap().is_empty());
        assert!(dependency_versions(&host, "main", info.id, Some(2), RequestId(422)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn package_json_skips_public_versions_for_project_registry_routes() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        let member = root.join("packages/member");
        std::fs::create_dir_all(&member).unwrap();
        let text = r#"{"dependencies":{"@private/synthetic":"^1","@public/synthetic":"^2"}}"#;
        let path = member.join("package.json");
        std::fs::write(&path, text).unwrap();
        std::fs::write(root.join(".npmrc"), "@private:registry=https://packages.invalid/\n").unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        // Seed both public cache entries so a regression fails locally without network traffic.
        for package in ["@private/synthetic", "@public/synthetic"] {
            host.dependency_versions.versions(&CachedNpm, package, &CancellationToken::new()).unwrap();
        }
        let private = text.find("^1").unwrap() as u32;
        let public = text.find("^2").unwrap() as u32;
        assert!(dependency_versions(&host, "main", info.id, Some(private), RequestId(440)).await.unwrap().is_empty());
        let found = dependency_versions(&host, "main", info.id, Some(public), RequestId(441)).await.unwrap();
        assert_eq!(found[0].dependency.package, "@public/synthetic");
        std::fs::write(member.join(".npmrc"), "registry=https://packages.invalid/\n").unwrap();
        assert!(dependency_versions(&host, "main", info.id, Some(public), RequestId(442)).await.unwrap().is_empty());
        // An unreadable/malformed encoding is not permission to send a name elsewhere.
        std::fs::write(member.join(".npmrc"), [0xff]).unwrap();
        assert!(dependency_versions(&host, "main", info.id, Some(public), RequestId(443)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn maven_private_cached_parent_uses_invocation_local_repository() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        let repo = root.join("repository");
        let parent = repo.join("org/synthetic/parent/1/parent-1.pom");
        std::fs::create_dir_all(root.join(".mvn")).unwrap();
        std::fs::create_dir_all(parent.parent().unwrap()).unwrap();
        std::fs::write(root.join(".mvn/maven.config"), "-Dmaven.repo.local=repository\n--settings=.mvn/settings.xml\n")
            .unwrap();
        std::fs::write(root.join(".mvn/settings.xml"), "<settings/>").unwrap();
        let public_parent =
            "<project><groupId>org.synthetic</groupId><artifactId>parent</artifactId><version>1</version></project>";
        let private_parent = "<project><groupId>org.synthetic</groupId><artifactId>parent</artifactId><version>1</version><repositories><repository><id>corp</id><url>https://example.invalid/</url></repository></repositories></project>";
        std::fs::write(&parent, public_parent).unwrap();
        let path = root.join("pom.xml");
        let text = "<project><parent><groupId>org.synthetic</groupId><artifactId>parent</artifactId><version>1</version><relativePath/></parent><dependencies><dependency><groupId>org.synthetic</groupId><artifactId>private</artifactId><version>1.0</version></dependency></dependencies></project>";
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        host.dependency_versions
            .versions(&CachedMavenCentral, "org.synthetic:private", &CancellationToken::new())
            .unwrap();
        assert!(maven_public_lookup_allowed(&project, &path, text));
        std::fs::write(&parent, private_parent).unwrap();
        assert!(!maven_public_lookup_allowed(&project, &path, text));
        assert!(dependency_versions(&host, "main", info.id, None, RequestId(455)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn maven_private_intermediate_invocation_config_suppresses_public_cache() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        let middle = root.join("reactor");
        let leaf = middle.join("module");
        for dir in [&root, &middle, &leaf] {
            std::fs::create_dir_all(dir.join(".mvn")).unwrap();
            std::fs::write(dir.join(".mvn/maven.config"), "--settings=.mvn/settings.xml\n").unwrap();
            std::fs::write(dir.join(".mvn/settings.xml"), "<settings/>").unwrap();
        }
        let path = leaf.join("pom.xml");
        let text = "<project><dependencies><dependency><groupId>org.synthetic</groupId><artifactId>private</artifactId><version>1.0</version></dependency></dependencies></project>";
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        host.dependency_versions
            .versions(&CachedMavenCentral, "org.synthetic:private", &CancellationToken::new())
            .unwrap();
        assert!(maven_public_lookup_allowed(&project, &path, text));
        std::fs::write(middle.join(".mvn/settings.xml"), "<settings><mirrors><mirror><id>corp</id><mirrorOf>*</mirrorOf><url>https://example.invalid/</url></mirror></mirrors></settings>").unwrap();
        assert!(!maven_public_lookup_allowed(&project, &path, text));
        assert!(dependency_versions(&host, "main", info.id, None, RequestId(454)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn maven_private_repo_suppresses_public_versions_and_updates() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("pom.xml");
        let text = "<project><repositories><repository><id>corp</id><url>https://example.invalid/</url></repository></repositories><dependencies><dependency><groupId>org.synthetic</groupId><artifactId>private</artifactId><version>1.0</version></dependency></dependencies></project>";
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        host.dependency_versions
            .versions(&CachedMavenCentral, "org.synthetic:private", &CancellationToken::new())
            .unwrap();
        assert!(dependency_versions(&host, "main", info.id, None, RequestId(452)).await.unwrap().is_empty());
        let error = maven_update_dependency_version(
            &host,
            "main",
            "pom.xml".into(),
            "org.synthetic".into(),
            "private".into(),
            "1.0".into(),
            RequestId(453),
        )
        .await
        .unwrap_err();
        assert!(error.message.contains("repository routing is not known to be public"), "{error:?}");
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pom_xml_inspects_newer_versions_and_completes_at_the_cursor() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let text = "<project>\n  <dependencies>\n    <dependency>\n      <groupId>org.apache.commons</groupId>\n      <artifactId>commons-lang3</artifactId>\n      <version>1.9.0</version>\n    </dependency>\n    <dependency>\n      <groupId>g</groupId>\n      <artifactId>prop</artifactId>\n      <version>${ver}</version>\n    </dependency>\n  </dependencies>\n</project>\n";
        let path = root.join("pom.xml");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        host.dependency_versions
            .versions(&CachedMavenCentral, "org.apache.commons:commons-lang3", &CancellationToken::new())
            .unwrap();
        let all = dependency_versions(&host, "main", info.id, None, RequestId(440)).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].dependency.package, "org.apache.commons:commons-lang3");
        assert_eq!(all[0].dependency.requirement, "1.9.0");
        assert_eq!(all[0].update.as_ref().unwrap().replacement, "2.1.0");
        assert_eq!(all[0].versions, ["2.1.0", "2.0.0"]);
        assert_eq!(&text[all[0].dependency.from as usize..all[0].dependency.to as usize], "1.9.0");
        let at_cursor = dependency_versions(&host, "main", info.id, Some(all[0].dependency.from + 1), RequestId(441))
            .await
            .unwrap();
        assert_eq!(at_cursor.len(), 1);
        assert!(dependency_versions(&host, "main", info.id, Some(0), RequestId(442)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn requirements_txt_inspects_newer_versions_and_completes_at_the_cursor() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let text = "# 中文 😀\nrequests[socks]>=2.31 ; python_version >= \"3.10\"\nDjango>=4.2,<5\nlocal @ https://example.com/local.whl\n";
        let path = root.join("requirements.txt");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        // `django` differs from the manifest's `Django` in case: the cache key normalizes names.
        for package in ["requests", "django"] {
            host.dependency_versions.versions(&CachedPypi, package, &CancellationToken::new()).unwrap();
        }
        let all = dependency_versions(&host, "main", info.id, None, RequestId(460)).await.unwrap();
        assert_eq!(all.len(), 2);
        let units: Vec<u16> = text.encode_utf16().collect();
        let span = |from: u32, to: u32| String::from_utf16(&units[from as usize..to as usize]).unwrap();
        let requests = &all[0];
        assert_eq!(requests.dependency.package, "requests");
        assert_eq!(requests.dependency.requirement, "requests[socks]>=2.31 ; python_version >= \"3.10\"");
        assert_eq!(span(requests.dependency.from, requests.dependency.to), requests.dependency.requirement);
        assert_eq!(requests.versions, ["3.0.0", "2.32.3"]);
        assert_eq!(requests.update.as_ref().unwrap().latest, "3.0.0");
        assert_eq!(
            requests.update.as_ref().unwrap().replacement,
            "requests[socks]>=3.0.0 ; python_version >= \"3.10\""
        );
        let django = &all[1];
        assert_eq!(django.dependency.package, "Django");
        assert_eq!(django.dependency.requirement, "Django>=4.2,<5");
        assert_eq!(span(django.dependency.from, django.dependency.to), "Django>=4.2,<5");
        assert_eq!(django.update.as_ref().unwrap().latest, "4.2.10");
        assert_eq!(django.update.as_ref().unwrap().replacement, "Django>=4.2.10,<5");
        let at_cursor = dependency_versions(&host, "main", info.id, Some(django.dependency.from + 7), RequestId(461))
            .await
            .unwrap();
        assert_eq!(at_cursor.len(), 1);
        assert_eq!(at_cursor[0].dependency.package, "Django");
        assert!(dependency_versions(&host, "main", info.id, Some(0), RequestId(462)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pyproject_toml_inspects_project_dependencies_without_being_a_gradle_toml() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let text = "[project]\nname = \"demo\"\ndependencies = [\n  \"requests>=2.31\",\n  \"typing_extensions[extra]>=4.0 ; python_version < '3.11'\",\n  \"local @ https://example.com/local.whl\",\n]\n";
        let path = root.join("pyproject.toml");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        for package in ["requests", "typing_extensions"] {
            host.dependency_versions.versions(&CachedPypi, package, &CancellationToken::new()).unwrap();
        }
        let all = dependency_versions(&host, "main", info.id, None, RequestId(470)).await.unwrap();
        assert_eq!(all.len(), 2);
        let requests = all.iter().find(|d| d.dependency.package == "requests").unwrap();
        assert_eq!(requests.update.as_ref().unwrap().replacement, "requests>=3.0.0");
        assert_eq!(&text[requests.dependency.from as usize..requests.dependency.to as usize], "requests>=2.31");
        let typing = all.iter().find(|d| d.dependency.package == "typing_extensions").unwrap();
        assert_eq!(typing.dependency.requirement, "typing_extensions[extra]>=4.0 ; python_version < '3.11'");
        assert_eq!(
            typing.update.as_ref().unwrap().replacement,
            "typing_extensions[extra]>=4.12.2 ; python_version < '3.11'"
        );
        let at_cursor = dependency_versions(&host, "main", info.id, Some(typing.dependency.from + 2), RequestId(471))
            .await
            .unwrap();
        assert_eq!(at_cursor.len(), 1);
        assert_eq!(at_cursor[0].dependency.package, "typing_extensions");
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pipfile_inspects_packages_and_completes_the_specifier() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let text = "[[source]]\nurl = \"https://pypi.org/simple\"\nname = \"pypi\"\n\n\
            [packages]\nrequests = \">=2.31\"\nDjango = {version = \">=4.2,<5\", extras = [\"argon2\"]}\n\
            [dev-packages]\npytest = \"*\"\n";
        let path = root.join("Pipfile");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        for package in ["requests", "django", "pytest"] {
            host.dependency_versions.versions(&CachedPypi, package, &CancellationToken::new()).unwrap();
        }
        let all = dependency_versions(&host, "main", info.id, None, RequestId(490)).await.unwrap();
        assert_eq!(all.len(), 3);
        let units: Vec<u16> = text.encode_utf16().collect();
        let span = |from: u32, to: u32| String::from_utf16(&units[from as usize..to as usize]).unwrap();
        let requests = &all[0];
        assert_eq!(requests.dependency.package, "requests");
        assert_eq!(requests.dependency.requirement, "requests>=2.31");
        assert_eq!(span(requests.dependency.from, requests.dependency.to), ">=2.31");
        assert_eq!(requests.versions, ["3.0.0", "2.32.3"]);
        assert_eq!(requests.update.as_ref().unwrap().latest, "3.0.0");
        assert_eq!(requests.update.as_ref().unwrap().replacement, ">=3.0.0");
        let django = &all[1];
        assert_eq!(django.dependency.package, "Django");
        assert_eq!(django.dependency.requirement, "Django[argon2]>=4.2,<5");
        assert_eq!(span(django.dependency.from, django.dependency.to), ">=4.2,<5");
        assert_eq!(django.update.as_ref().unwrap().latest, "4.2.10");
        assert_eq!(django.update.as_ref().unwrap().replacement, ">=4.2.10,<5");
        let pytest = &all[2];
        assert_eq!(pytest.dependency.package, "pytest");
        assert_eq!(pytest.dependency.requirement, "pytest");
        assert_eq!(span(pytest.dependency.from, pytest.dependency.to), "*");
        assert_eq!(pytest.versions, ["8.3.0"]);
        assert!(pytest.update.is_none());
        let at_cursor = dependency_versions(&host, "main", info.id, Some(django.dependency.from + 3), RequestId(491))
            .await
            .unwrap();
        assert_eq!(at_cursor.len(), 1);
        assert_eq!(at_cursor[0].dependency.package, "Django");
        assert!(dependency_versions(&host, "main", info.id, Some(0), RequestId(492)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn poetry_pyproject_inspects_packages_and_completes_the_specifier() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let text = "[tool.poetry.dependencies]\n\
            requests = \"^2.31\"\ndjango = \"~4.2\"\n\n\
            [tool.poetry.group.dev.dependencies]\npytest = \"^8.0\"\n";
        let path = root.join("pyproject.toml");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        for package in ["requests", "django", "pytest"] {
            host.dependency_versions.versions(&CachedPypi, package, &CancellationToken::new()).unwrap();
        }
        let all = dependency_versions(&host, "main", info.id, None, RequestId(495)).await.unwrap();
        assert_eq!(all.len(), 3);
        let units: Vec<u16> = text.encode_utf16().collect();
        let span = |from: u32, to: u32| String::from_utf16(&units[from as usize..to as usize]).unwrap();
        let requests = &all[0];
        assert_eq!(requests.dependency.package, "requests");
        assert_eq!(requests.dependency.requirement, "requests>=2.31,<3.0");
        assert_eq!(span(requests.dependency.from, requests.dependency.to), "^2.31");
        assert_eq!(requests.update.as_ref().unwrap().latest, "2.32.3");
        assert_eq!(requests.update.as_ref().unwrap().replacement, "^2.32.3");
        let django = &all[1];
        assert_eq!(django.dependency.package, "django");
        assert_eq!(django.dependency.requirement, "django>=4.2,<4.3");
        assert_eq!(span(django.dependency.from, django.dependency.to), "~4.2");
        assert_eq!(django.update.as_ref().unwrap().latest, "4.2.10");
        assert_eq!(django.update.as_ref().unwrap().replacement, "~4.2.10");
        let pytest = &all[2];
        assert_eq!(pytest.dependency.package, "pytest");
        assert_eq!(pytest.dependency.requirement, "pytest>=8.0,<9.0");
        assert_eq!(span(pytest.dependency.from, pytest.dependency.to), "^8.0");
        assert_eq!(pytest.update.as_ref().unwrap().latest, "8.3.0");
        assert_eq!(pytest.update.as_ref().unwrap().replacement, "^8.3.0");
        let at_cursor = dependency_versions(&host, "main", info.id, Some(django.dependency.from + 2), RequestId(496))
            .await
            .unwrap();
        assert_eq!(at_cursor.len(), 1);
        assert_eq!(at_cursor[0].dependency.package, "django");
        assert!(dependency_versions(&host, "main", info.id, Some(0), RequestId(497)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn features_of_a_path_dependency_are_read_from_its_manifest() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        for dir in ["app", "own"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(
            root.join("Cargo.toml"),
            "[workspace]\nmembers = [\"app\", \"own\"]\n[workspace.dependencies]\nown = { path = \"own\" }\n",
        )
        .unwrap();
        std::fs::write(root.join("own/Cargo.toml"), "[package]\nname = \"own\"\n[features]\nfast = []\n").unwrap();
        let text = "[dependencies]\nown = { workspace = true, features = [\"\"] }\n";
        let path = root.join("app/Cargo.toml");
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let doc = project.documents.open(&path).unwrap().id;
        let at = text.find("\"\"").unwrap() as u32 + 1;
        let found = cargo_dependency_features(&host, "main", doc, at, RequestId(501)).await.unwrap().unwrap();
        assert_eq!((found.package.as_str(), found.from, found.to), ("own", at, at));
        assert_eq!(found.features[0].name, "fast");
        assert_eq!(AsRef::<Path>::as_ref(&found.manifest), root.join("own/Cargo.toml"));
        assert!(cargo_dependency_features(&host, "main", doc, 3, RequestId(502)).await.unwrap().is_none());
        host.close_project("main");
    }

    #[test]
    fn the_newest_package_a_requirement_allows_is_read() {
        let packages = ["rand 0.8.5", "rand 0.9.1", "rand_core 0.9.0", "rand 0.8.4"];
        let find = |name, requirement| cargo_package(packages.into_iter(), name, requirement);
        assert_eq!(find("rand", Some("0.8")), Some(0));
        assert_eq!(find("rand", None), Some(1));
        assert_eq!(find("rand", Some("1")), None);
        assert_eq!(find("serde", None), None);
    }

    #[test]
    fn a_private_index_keeps_package_names_from_pypi() {
        let source = PypiSource { private_index: &|| Ok(true) };
        let error = source.fetch("acme-internal", &CancellationToken::new()).unwrap_err();
        assert!(error.message.contains("another index"), "{error:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn configured_registries_only_skips_pypi_lookups() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(base.join("config")).unwrap();
        std::fs::write(base.join("config/settings.toml"), "[toolDownloads]\nconfiguredRegistriesOnly = true\n")
            .unwrap();
        let path = root.join("requirements.txt");
        std::fs::write(&path, "requests>=2.31\n").unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        // With no cache entry, reaching PypiSource would ask the network.
        assert!(dependency_versions(&host, "main", info.id, None, RequestId(480)).await.unwrap().is_empty());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn analyzer_updates_declared_version_and_managed_transitive_version() {
        use crate::HostConfig;

        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let path = root.join("pom.xml");
        let text = "<project>\n  <dependencies>\n    <dependency>\n      <groupId>org.apache.commons</groupId>\n      <artifactId>commons-lang3</artifactId>\n      <version>1.9.0</version>\n    </dependency>\n  </dependencies>\n</project>\n";
        std::fs::write(&path, text).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        host.dependency_versions
            .versions(&CachedMavenCentral, "org.apache.commons:commons-lang3", &CancellationToken::new())
            .unwrap();
        host.dependency_versions
            .versions(&CachedMavenCentral, "org.example:transitive", &CancellationToken::new())
            .unwrap();

        let updated = maven_update_dependency_version(
            &host,
            "main",
            "pom.xml".into(),
            "org.apache.commons".into(),
            "commons-lang3".into(),
            "1.9.0".into(),
            RequestId(450),
        )
        .await
        .unwrap();
        assert_eq!(updated.as_deref(), Some("2.1.0"));
        assert!(std::fs::read_to_string(&path).unwrap().contains("<version>2.1.0</version>"));

        // A transitive dependency is not declared directly: add a dependencyManagement entry.
        let managed = maven_update_dependency_version(
            &host,
            "main",
            "pom.xml".into(),
            "org.example".into(),
            "transitive".into(),
            "1.0.0".into(),
            RequestId(451),
        )
        .await
        .unwrap();
        assert_eq!(managed.as_deref(), Some("2.1.0"));
        let pom = std::fs::read_to_string(&path).unwrap();
        assert!(pom.contains("<dependencyManagement>"));
        assert!(pom.contains("<artifactId>transitive</artifactId>"));
        assert_eq!(pom.matches("<version>2.1.0</version>").count(), 2);
        host.close_project("main");
    }
}

ide_command::domain!(dependencies: dependency_versions, cargo_dependency_features, maven_update_dependency_version, python_requirements, pypi_package, pypi_search);
