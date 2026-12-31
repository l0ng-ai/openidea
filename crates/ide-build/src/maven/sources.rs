//! On-demand sources resolution using the project's Maven launcher and repositories.

use super::MavenProject;
use crate::process;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::collections::HashSet;
use std::fs::{self, File};
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

const SOURCE_REFRESH_WORKERS: usize = 4;

#[derive(Debug, PartialEq, Eq)]
pub struct Artifact {
    pub group: String,
    pub name: String,
    pub version: String,
    pub sources: PathBuf,
    binary: PathBuf,
}

fn valid_component(part: &str, punctuation: &str) -> bool {
    !part.is_empty()
        && part != "."
        && part != ".."
        && part.chars().all(|c| c.is_ascii_alphanumeric() || punctuation.contains(c))
}

fn valid_part(part: &str) -> bool {
    valid_component(part, "_.-")
}

fn valid_version(version: &str) -> bool {
    valid_component(version, "_.-+")
}

fn modified_file(path: &Path) -> Option<SystemTime> {
    let metadata = fs::metadata(path).ok()?;
    if metadata.is_file() { metadata.modified().ok() } else { None }
}

impl Artifact {
    fn stale_binary(&self) -> Option<SystemTime> {
        stale_binary(&self.binary, &self.sources)
    }
}

fn stale_binary(binary: &Path, attachment: &Path) -> Option<SystemTime> {
    if !binary.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with("-SNAPSHOT.jar")) {
        return None;
    }
    let binary = modified_file(binary)?;
    (modified_file(attachment)? < binary).then_some(binary)
}

/// Resolve only jars inside the selected local repository, including custom repositories.
pub fn artifact(jar: &Path, repository: &Path) -> Option<Artifact> {
    let (jar, relative) = match jar.strip_prefix(repository) {
        Ok(rel) => (jar.to_path_buf(), rel.to_path_buf()),
        Err(_) => {
            let canon_repo = ide_core::canonicalize(repository).ok()?;
            let canon_jar = ide_core::canonicalize(jar).unwrap_or_else(|_| jar.to_path_buf());
            let rel = canon_jar.strip_prefix(&canon_repo).ok()?.to_path_buf();
            (canon_jar, rel)
        }
    };
    let parts: Vec<&str> = relative
        .components()
        .map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect::<Option<_>>()?;
    if parts.len() < 4 {
        return None;
    }
    let n = parts.len();
    let (name, version, file) = (parts[n - 3], parts[n - 2], parts[n - 1]);
    if !parts[..n - 2].iter().all(|s| valid_part(s))
        || !valid_version(version)
        || file != format!("{name}-{version}.jar")
    {
        return None;
    }
    Some(Artifact {
        group: parts[..n - 3].join("."),
        name: name.into(),
        version: version.into(),
        sources: jar.with_file_name(format!("{name}-{version}-sources.jar")),
        binary: jar,
    })
}

pub fn download(
    root: &Path,
    project: &MavenProject,
    artifact: &Artifact,
    repository: &Path,
    cancel: &CancellationToken,
) -> IdeResult<Option<PathBuf>> {
    resolve(root, project, artifact, repository, &[], artifact.stale_binary(), cancel)
}

/// Downloads a `sources` or `javadoc` attachment of an artifact into the local repository,
/// returning its path or `None` when the repository has no such attachment.
#[allow(clippy::too_many_arguments)]
pub fn download_attachment(
    root: &Path,
    project: &MavenProject,
    group: &str,
    name: &str,
    version: &str,
    classifier: &str,
    repository: &Path,
    cancel: &CancellationToken,
) -> IdeResult<Option<PathBuf>> {
    if !matches!(classifier, "sources" | "javadoc")
        || !valid_part(group)
        || !group.split('.').all(valid_part)
        || !valid_part(name)
        || !valid_version(version)
    {
        return Err(IdeError::invalid("invalid Maven artifact coordinates"));
    }
    let mut dir = repository.to_path_buf();
    for part in group.split('.') {
        dir.push(part);
    }
    let dir = dir.join(name).join(version);
    let binary = dir.join(format!("{name}-{version}.jar"));
    let attachment = dir.join(format!("{name}-{version}-{classifier}.jar"));
    resolve_attachment(
        root,
        project,
        group,
        name,
        version,
        classifier,
        &attachment,
        repository,
        &[],
        stale_binary(&binary, &attachment),
        cancel,
    )
}

fn resolve(
    root: &Path,
    project: &MavenProject,
    artifact: &Artifact,
    repository: &Path,
    profile_args: &[String],
    stale: Option<SystemTime>,
    cancel: &CancellationToken,
) -> IdeResult<Option<PathBuf>> {
    resolve_attachment(
        root,
        project,
        &artifact.group,
        &artifact.name,
        &artifact.version,
        "sources",
        &artifact.sources,
        repository,
        profile_args,
        stale,
        cancel,
    )
}

#[allow(clippy::too_many_arguments)]
fn resolve_attachment(
    root: &Path,
    project: &MavenProject,
    group: &str,
    name: &str,
    version: &str,
    classifier: &str,
    attachment: &Path,
    repository: &Path,
    profile_args: &[String],
    stale: Option<SystemTime>,
    cancel: &CancellationToken,
) -> IdeResult<Option<PathBuf>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if stale.is_none() && attachment.is_file() {
        return Ok(Some(attachment.to_path_buf()));
    }
    let mut args = vec!["-B".into(), "-N".into(), "-Dstyle.color=never".into()];
    args.extend(project.options.iter().cloned());
    args.extend(profile_args.iter().cloned());
    args.push(format!("-Dmaven.repo.local={}", repository.display()));
    let coordinate = format!("-Dartifact={group}:{name}:{version}:jar:{classifier}");
    // The newest `maven-dependency-plugin` the project's Maven can load (#8114).
    let plugin = format!(
        "org.apache.maven.plugins:maven-dependency-plugin:{}",
        super::pinned_plugin("maven-dependency-plugin", super::maven_version(&project.command))
    );
    let stage = if let Some(binary) = stale {
        // Keep the existing attachment readable while Maven resolves the timestamped snapshot.
        // Disable Resolver's in-place copy to the base -SNAPSHOT filename.
        let stage = tempfile::Builder::new()
            .prefix(&format!(".openidea-{classifier}-"))
            .tempdir_in(attachment.parent().unwrap())?;
        args.extend([
            "-U".into(),
            "-Daether.artifactResolver.snapshotNormalization=false".into(),
            format!("{plugin}:copy"),
            coordinate,
            "-Dmdep.useBaseVersion=true".into(),
            format!("-DoutputDirectory={}", stage.path().display()),
        ]);
        Some((stage, binary))
    } else {
        args.extend([format!("{plugin}:get"), coordinate, "-Dtransitive=false".into()]);
        None
    };
    let output = process::run(&project.command, &args, &root.join(&project.dir), &project.env, cancel, |_, _| {})?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if let Some((stage, binary)) = stage {
        let resolved = stage.path().join(attachment.file_name().unwrap());
        if output.success && resolved.is_file() {
            let current = binary_of_attachment(attachment, classifier).and_then(|p| stale_binary(&p, attachment));
            return replace_stale_attachment(attachment, &resolved, binary, current, cancel);
        }
    } else if attachment.is_file() {
        return Ok(Some(attachment.to_path_buf()));
    }
    let coordinate = format!("{group}:{name}:jar:{classifier}:{version}");
    if output.success
        || output.text.lines().any(|line| {
            line.contains(&coordinate) && (line.contains("Could not find artifact") || line.contains("was not found"))
        })
    {
        return Ok(None);
    }
    Err(IdeError::unavailable(
        output.text.lines().rev().take(20).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n"),
    ))
}

fn binary_of_attachment(attachment: &Path, classifier: &str) -> Option<PathBuf> {
    let suffix = format!("-{classifier}.jar");
    let base = attachment.file_name()?.to_str()?.strip_suffix(&suffix)?;
    Some(attachment.parent()?.join(format!("{base}.jar")))
}

fn replace_stale_attachment(
    attachment: &Path,
    resolved: &Path,
    binary: SystemTime,
    current: Option<SystemTime>,
    cancel: &CancellationToken,
) -> IdeResult<Option<PathBuf>> {
    // Maven can fall back to a locally installed snapshot. Keep its timestamp if it returned
    // the same bytes so a later reload can retry when newer attachments are available.
    let hash = |path| -> std::io::Result<_> { Ok(blake3::Hasher::new().update_reader(File::open(path)?)?.finalize()) };
    if hash(resolved)? == hash(attachment)? {
        return Ok(None);
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    match current {
        Some(now) if now == binary => {
            File::options().write(true).open(resolved)?.set_modified(SystemTime::now().max(binary))?;
            fs::rename(resolved, attachment)?;
            Ok(Some(attachment.to_path_buf()))
        }
        None if attachment.is_file() => Ok(Some(attachment.to_path_buf())),
        _ => Ok(None),
    }
}

/// Resolved Maven dependencies with an existing attachment. Binaries may still be
/// updating during import, so freshness is checked when the refresh runs.
pub fn cached_snapshots<'a>(
    repository: &Path,
    projects: impl Iterator<Item = (usize, &'a MavenProject)>,
) -> Vec<(usize, Artifact)> {
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    for (owner, project) in projects {
        let mut dependencies: Vec<_> = project.dependencies.iter().collect();
        while let Some(dep) = dependencies.pop() {
            if !dep.resolved() {
                continue;
            }
            dependencies.extend(&dep.children);
            let Some(version) = dep.version.as_deref().filter(|v| v.ends_with("-SNAPSHOT") && valid_version(v)) else {
                continue;
            };
            if dep.scope == "system"
                || dep.classifier.is_some()
                || !matches!(dep.kind.as_str(), "jar" | "bundle" | "maven-plugin" | "ejb")
                || !valid_part(&dep.artifact_id)
                || !dep.group_id.split('.').all(valid_part)
            {
                continue;
            }
            let name = &dep.artifact_id;
            let jar = repository
                .join(dep.group_id.replace('.', "/"))
                .join(name)
                .join(version)
                .join(format!("{name}-{version}.jar"));
            if let Some(artifact) = artifact(&jar, repository)
                && artifact.sources.is_file()
                && seen.insert(jar)
            {
                candidates.push((owner, artifact));
            }
        }
    }
    candidates
}

/// Refresh only previously attached snapshots. Maven subprocesses are bounded
/// and share the build reload's cancellation token.
pub fn refresh_snapshots(
    root: &Path,
    projects: &[MavenProject],
    repository: &Path,
    candidates: &[(usize, Artifact)],
    profiles: &[String],
    cancel: &CancellationToken,
) -> Vec<PathBuf> {
    let profile_args = if profiles.is_empty() { vec![] } else { vec![format!("-P{}", profiles.join(","))] };
    let profile_args = &profile_args;
    let stale: Vec<_> = candidates.iter().filter(|(_, artifact)| artifact.stale_binary().is_some()).collect();
    let batch_size = stale.len().div_ceil(SOURCE_REFRESH_WORKERS).max(1);
    std::thread::scope(|scope| {
        let workers: Vec<_> = stale
            .chunks(batch_size)
            .map(|batch| {
                scope.spawn(move || {
                    let mut refreshed = Vec::new();
                    for (owner, artifact) in batch.iter().copied() {
                        if cancel.is_cancelled() {
                            break;
                        }
                        let Some(binary) = artifact.stale_binary() else { continue };
                        match resolve(root, &projects[*owner], artifact, repository, profile_args, Some(binary), cancel)
                        {
                            Ok(Some(_)) => refreshed.push(artifact.binary.clone()),
                            Ok(None) => {}
                            Err(e) => tracing::debug!(path = %artifact.sources.display(), "Maven sources refresh: {e}"),
                        }
                    }
                    refreshed
                })
            })
            .collect();
        workers.into_iter().flat_map(|worker| worker.join().expect("Maven sources worker")).collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_sources_coordinates_from_maven_layouts() {
        for repository in ["/home/me/.m2/repository", "/tmp/project repo", "C:/Users/me/.m2/repository"] {
            for (group, name, version) in [
                ("org/apache/commons", "commons-lang3", "3.17.0"),
                ("com/example", "example-lib", "1.0-SNAPSHOT"),
                ("single", "lib", "1.0.0-rc.1"),
                ("org/example", "demo", "1.2.3+build.4"),
            ] {
                let repository = Path::new(repository);
                let dir = repository.join(group).join(name).join(version);
                let found = artifact(&dir.join(format!("{name}-{version}.jar")), repository).unwrap();
                assert_eq!(found.group, group.replace('/', "."));
                assert_eq!(found.name, name);
                assert_eq!(found.version, version);
                assert_eq!(found.sources, dir.join(format!("{name}-{version}-sources.jar")));
            }
        }
    }

    #[test]
    fn rejects_non_artifacts_and_paths_outside_the_repository() {
        let repository = Path::new("/m2/repository");
        for path in [
            "/m2/repository-other/g/a/1/a-1.jar",
            "/m2/repository/g/a/1/a-1-sources.jar",
            "/m2/repository/g/a/1/other.jar",
            "/m2/repository/g/a/../a-1.jar",
            "/m2/repository/g/a/1/a-1.pom",
            "/m2/repository/g/a+b/1/a+b-1.jar",
            "/m2/repository/g/a-1.jar",
            "/gradle/caches/modules-2/files-2.1/g/a/1/hash/a-1.jar",
        ] {
            assert_eq!(artifact(Path::new(path), repository), None, "{path}");
        }
    }

    #[test]
    fn resolves_canonicalized_jar_against_non_canonical_repository() {
        let dir = tempfile::tempdir().unwrap();
        let real_repo = dir.path().join("real-repo");
        let sibling = dir.path().join("other");
        let jar = real_repo.join("org/example/demo/1.2.3/demo-1.2.3.jar");
        fs::create_dir_all(jar.parent().unwrap()).unwrap();
        fs::create_dir_all(&sibling).unwrap();
        fs::write(&jar, b"").unwrap();
        let canon_jar = ide_core::canonicalize(&jar).unwrap();
        let non_canon_repo = sibling.join("..").join("real-repo");

        let found = artifact(&canon_jar, &non_canon_repo).expect("should match via canonicalized repo fallback");
        assert_eq!(found.group, "org.example");
        assert_eq!(found.name, "demo");
        assert_eq!(found.version, "1.2.3");
        assert_eq!(found.sources, canon_jar.with_file_name("demo-1.2.3-sources.jar"));

        #[cfg(unix)]
        {
            let link_repo = dir.path().join("m2-link");
            std::os::unix::fs::symlink(&real_repo, &link_repo).unwrap();
            let linked = artifact(&canon_jar, &link_repo).expect("should match through symlinked Maven repo");
            assert_eq!(linked.group, "org.example");
            assert_eq!(linked.sources, canon_jar.with_file_name("demo-1.2.3-sources.jar"));
        }
    }

    #[test]
    fn selects_existing_snapshot_attachments_from_the_resolved_tree() {
        use crate::maven::{MavenDependency, Omission};

        let repo = tempfile::tempdir().unwrap();
        let dependency = |name: &str, version: &str, cached: bool| {
            if cached {
                let dir = repo.path().join("example").join(name).join(version);
                fs::create_dir_all(&dir).unwrap();
                fs::write(dir.join(format!("{name}-{version}-sources.jar")), b"cached").unwrap();
            }
            MavenDependency {
                group_id: "example".into(),
                artifact_id: name.into(),
                version: Some(version.into()),
                kind: "jar".into(),
                ..Default::default()
            }
        };
        let transitive = dependency("transitive", "1-SNAPSHOT", true);
        let direct = MavenDependency { children: vec![transitive.clone()], ..dependency("direct", "1-SNAPSHOT", true) };
        let omitted =
            MavenDependency { omitted: Some(Omission::Conflict), ..dependency("omitted", "1-SNAPSHOT", true) };
        let projects = [
            MavenProject {
                dependencies: vec![
                    direct,
                    omitted,
                    dependency("missing", "1-SNAPSHOT", false),
                    dependency("release", "1", true),
                    dependency("metadata", "1+build.4-SNAPSHOT", true),
                ],
                ..Default::default()
            },
            MavenProject { dependencies: vec![transitive], ..Default::default() },
        ];
        let mut found: Vec<_> = cached_snapshots(repo.path(), projects.iter().enumerate())
            .into_iter()
            .map(|(owner, artifact)| (owner, artifact.name))
            .collect();
        found.sort();
        assert_eq!(found, [(0, "direct".into()), (0, "metadata".into()), (0, "transitive".into())]);
    }

    #[cfg(unix)]
    #[test]
    fn downloads_sources_again_when_the_snapshot_binary_is_newer() {
        use std::fs::FileTimes;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let repository = dir.path().join("repository");
        let jar = repository.join("example/lib/1-SNAPSHOT/lib-1-SNAPSHOT.jar");
        fs::create_dir_all(jar.parent().unwrap()).unwrap();
        fs::write(&jar, b"new binary").unwrap();
        let artifact = artifact(&jar, &repository).unwrap();
        fs::write(&artifact.sources, b"old sources").unwrap();
        File::open(&artifact.sources)
            .unwrap()
            .set_times(FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(60)))
            .unwrap();
        let launcher = dir.path().join("mvn");
        fs::write(
            &launcher,
            "#!/bin/sh\nfor arg do\n  case \"$arg\" in\n    -DoutputDirectory=*) out=\"${arg#*=}\" ;;\n  esac\ndone\nprintf 'new sources' > \"$out/lib-1-SNAPSHOT-sources.jar\"\n",
        )
        .unwrap();
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755)).unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(download(dir.path(), &MavenProject::default(), &artifact, &repository, &cancel).is_err());
        assert_eq!(fs::read(&artifact.sources).unwrap(), b"old sources");
        let project = MavenProject { command: launcher.to_string_lossy().into_owned(), ..Default::default() };
        let cancel = CancellationToken::new();
        let path = download(dir.path(), &project, &artifact, &repository, &cancel).unwrap().unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new sources");
        assert_eq!(
            download(dir.path(), &MavenProject::default(), &artifact, &repository, &CancellationToken::new()).unwrap(),
            Some(path)
        );
    }

    #[test]
    fn cached_attachments_keep_the_plus_in_the_version() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repository");
        let project = MavenProject::default();
        let cancel = CancellationToken::new();
        let version = "1.2.3+build.4";
        let folder = repo.join("org/example/demo").join(version);
        fs::create_dir_all(&folder).unwrap();
        for classifier in ["sources", "javadoc"] {
            let file = folder.join(format!("demo-{version}-{classifier}.jar"));
            fs::write(&file, b"cached").unwrap();
            let found =
                download_attachment(dir.path(), &project, "org.example", "demo", version, classifier, &repo, &cancel);
            assert_eq!(found.unwrap(), Some(file));
        }
    }

    #[test]
    fn download_attachment_uses_classifier_layout_and_rejects_invalid_coordinates() {
        let dir = tempfile::tempdir().unwrap();
        let repository = dir.path().join("repository");
        let attachment = repository.join("org/example/demo/1.2.3/demo-1.2.3-javadoc.jar");
        fs::create_dir_all(attachment.parent().unwrap()).unwrap();
        fs::write(&attachment, b"javadoc").unwrap();
        let cancel = CancellationToken::new();
        let project = MavenProject::default();
        assert_eq!(
            download_attachment(dir.path(), &project, "org.example", "demo", "1.2.3", "javadoc", &repository, &cancel)
                .unwrap(),
            Some(attachment.clone())
        );
        assert!(
            download_attachment(dir.path(), &project, "org.example", "demo", "1.2.3", "../evil", &repository, &cancel)
                .is_err()
        );
        assert!(
            download_attachment(dir.path(), &project, "org..example", "demo", "1.2.3", "javadoc", &repository, &cancel)
                .is_err()
        );
    }
}
