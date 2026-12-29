//! Delegated Maven launches need packaged artifacts even before compilation:
//! plugins such as dependency:unpack cannot consume a classes directory.
use super::*;
use std::fs;
use std::io::Write;

/// Store the complete Maven publication (including classifiers), never an inferred jar name.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct Publication {
    inputs: String,
    outputs: String,
    manifest: String,
    #[serde(default)]
    input_detail: Option<LaunchFingerprint>,
    #[serde(default)]
    output_detail: Option<LaunchFingerprint>,
}

/// A removed classifier or a changed classes directory must invalidate an otherwise fresh package.
fn output_stamp(root: &Path, manifest: &str, cancel: &CancellationToken) -> IdeResult<LaunchFingerprint> {
    let mut paths = BTreeSet::new();
    for line in manifest.lines() {
        let Some((key, path)) = line.rsplit_once('\t').filter(|(key, _)| key.matches('\t').count() == 2) else {
            return Err(IdeError::internal("Invalid publication"));
        };
        let path = PathBuf::from(path);
        if !path.is_absolute() || !path.is_file() {
            return Err(IdeError::internal("Missing linked Maven artifact"));
        }
        if key.ends_with("\tpom\t")
            && let Some(dir) = path.parent()
        {
            paths.insert(dir.join("target/classes"));
        }
        paths.insert(path);
    }
    let files = fingerprint::scan_all(root, paths.into_iter().collect(), cancel)?;
    let parameters = fingerprint::linked_hash(manifest)?;
    Ok(LaunchFingerprint::new(parameters, files))
}

/// Atomic replacement prevents interrupted launches from publishing a partial cache entry.
fn save_record(path: &Path, record: &Publication) -> IdeResult<()> {
    let parent = path.parent().ok_or_else(|| IdeError::internal("Missing linked cache directory"))?;
    fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut file, record).map_err(|e| IdeError::internal(e.to_string()))?;
    file.flush()?;
    ide_core::replace::persist(file, path)?;
    Ok(())
}

/// Reuse only verified publications. The upstream launch planner still owns
/// reactor order, locking, plugin selection and clean-build recovery.
#[allow(clippy::too_many_arguments)]
pub(super) fn delegated_package(
    root: &Path,
    model: &maven::MavenModel,
    selected: &[PathBuf],
    plan: &BuildPlan,
    kind: BuildKind,
    cancel: &CancellationToken,
    package: impl FnOnce(bool) -> IdeResult<String>,
) -> IdeResult<(String, String)> {
    let top = maven_reactor(model, &rel_str(root, &selected[0]))
        .ok_or_else(|| IdeError::invalid("Missing linked reactor"))?;
    let projects = reactor_projects(model, top);
    let hash = fingerprint::linked_hash(&(root, selected))?;
    let path = ide_core::private_temp::dir("maven-launch")?.join(format!("publication-{hash}.json"));
    let repo = maven::local_repository_for(&top.options);
    let record = cached_package(
        root,
        &path,
        kind,
        cancel,
        || {
            fingerprint::linked_inputs(root, &projects, plan, repo.clone(), cancel).unwrap_or_else(|error| {
                tracing::warn!(%error, "Cannot fingerprint linked Maven inputs; rebuilding");
                None
            })
        },
        package,
    )?;
    Ok((record.manifest, format!("{}-{}", record.inputs, record.outputs)))
}

/// Validate both sides of a publication before allowing a Maven invocation to be skipped.
fn cached_package(
    root: &Path,
    path: &Path,
    kind: BuildKind,
    cancel: &CancellationToken,
    inputs: impl Fn() -> Option<LaunchFingerprint>,
    package: impl FnOnce(bool) -> IdeResult<String>,
) -> IdeResult<Publication> {
    let before = inputs();
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let previous = fs::metadata(path)
        .ok()
        .filter(|m| m.len() <= 32 * 1024 * 1024)
        .and_then(|_| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<Publication>(&bytes).ok());
    // Match the normal launch behavior: deletes or edits preserving a
    // timestamp may leave stale outputs in Maven. A normal edit uses package
    // without clean, keeping the compiler's incremental state.
    let removed_or_restamped = before
        .as_ref()
        .zip(previous.as_ref())
        .and_then(|(current, record)| record.input_detail.as_ref().map(|old| (current, old)))
        .is_some_and(|(current, old)| old.has_removed_input(current) || !old.mtime_preserved_edits(current).is_empty());
    if kind == BuildKind::Build {
        match (&before, previous) {
            (Some(input), Some(mut record)) => {
                if !record.input_detail.as_ref().is_some_and(|old| old.same_linked_inputs(input)) {
                    let differences = record
                        .input_detail
                        .as_ref()
                        .map(|old| old.linked_differences(input))
                        .unwrap_or_else(|| vec!["previous cache format".into()]);
                    tracing::info!(cache = %path.display(), ?differences, "Linked Maven package cache miss: inputs changed");
                } else if record.manifest.is_empty() {
                    tracing::info!(cache = %path.display(), "Linked Maven package cache miss: empty publication");
                } else {
                    match output_stamp(root, &record.manifest, cancel) {
                        Ok(output) if record.output_detail.as_ref() == Some(&output) => {
                            if record.input_detail.as_ref() != Some(input) {
                                // Only discarded, unreferenced Windows session keys differed.
                                // Preserve the publication identity for downstream cache reuse.
                                record.input_detail = Some(input.clone());
                                if let Err(error) = save_record(path, &record) {
                                    tracing::warn!(%error, "Could not migrate linked Maven cache");
                                }
                                tracing::info!(cache = %path.display(), "Migrated linked Maven session fingerprint without rebuilding");
                            }
                            tracing::info!(cache = %path.display(), "Linked Maven packages are up to date");
                            return Ok(record);
                        }
                        Ok(output) => {
                            let differences = record
                                .output_detail
                                .as_ref()
                                .map(|old| old.linked_differences(&output))
                                .unwrap_or_else(|| vec!["previous cache format".into()]);
                            tracing::info!(cache = %path.display(), ?differences, "Linked Maven package cache miss: outputs changed");
                        }
                        Err(error) => {
                            tracing::info!(cache = %path.display(), %error, "Linked Maven package cache miss: output unavailable")
                        }
                    }
                }
            }
            (None, _) => tracing::info!(cache = %path.display(), "Linked Maven package cache miss: unresolved inputs"),
            (_, None) => {
                tracing::info!(cache = %path.display(), "Linked Maven package cache miss: missing or unreadable record")
            }
        }
    }
    let manifest = package(kind == BuildKind::Rebuild || removed_or_restamped)?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if manifest.trim().is_empty() {
        return Err(IdeError::internal("Maven did not publish linked artifacts"));
    }
    if let Some(input) = before
        && inputs().as_ref() == Some(&input)
        && let Ok(output) = output_stamp(root, &manifest, cancel)
    {
        let record = Publication {
            inputs: input.linked_digest()?,
            outputs: output.linked_digest()?,
            manifest,
            input_detail: Some(input),
            output_detail: Some(output),
        };
        if let Err(error) = save_record(path, &record) {
            tracing::warn!(%error, "Could not save linked Maven package cache");
        }
        return Ok(record);
    }
    // If a producer changed during compilation, never reuse the consumer snapshot either.
    let unique = tempfile::NamedTempFile::new()?;
    let nonce = blake3::hash(unique.path().to_string_lossy().as_bytes());
    Ok(Publication {
        inputs: nonce.to_string(),
        outputs: String::new(),
        manifest,
        input_detail: None,
        output_detail: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Exercise the same linked-POM discovery as a delegated launch, without a shared aggregator.
    fn fixture(dir: &Path, version: &str) -> BuildModel {
        for (name, dep) in [("app", "api"), ("api", "core"), ("core", ""), ("unrelated", "")] {
            let folder = dir.join(name);
            std::fs::create_dir_all(&folder).unwrap();
            let dependencies = if dep.is_empty() {
                String::new()
            } else {
                format!(
                    "<dependencies><dependency><groupId>example</groupId><artifactId>{dep}</artifactId><version>{version}</version></dependency></dependencies>"
                )
            };
            std::fs::write(folder.join("pom.xml"),format!("<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>{name}</artifactId><version>1</version><properties><maven.compiler.release>17</maven.compiler.release></properties>{dependencies}</project>")).unwrap();
        }
        let links = ["api", "core", "unrelated"].map(|p| dir.join(p).join("pom.xml").to_string_lossy().into_owned());
        BuildModel { maven: Some(maven::load_with_linked(&dir.join("app"), None, &[], &links)), ..Default::default() }
    }

    #[test]
    fn linked_launch_reuses_disk_record_and_checks_classifiers_and_classes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cancel = CancellationToken::new();
        let path = root.join("cache/entry.json");
        let jar = root.join("target/api.jar");
        let attached = root.join("target/api-model.jar");
        let class = root.join("target/classes/A.class");
        fs::create_dir_all(class.parent().unwrap()).unwrap();
        let pom = root.join("pom.xml");
        fs::write(&pom, "pom").unwrap();
        let count = std::cell::Cell::new(0);
        let launch = |kind, input: &str| {
            cached_package(
                root,
                &path,
                kind,
                &cancel,
                || Some(LaunchFingerprint::new(input.into(), BTreeMap::new())),
                |_| {
                    count.set(count.get() + 1);
                    for file in [&jar, &attached, &class] {
                        fs::write(file, b"valid").unwrap();
                    }
                    Ok(format!(
                        "g:a:1\tpom\t\t{}\ng:a:1\tjar\t\t{}\ng:a:1\tjar\tmodel\t{}\n",
                        pom.display(),
                        jar.display(),
                        attached.display()
                    ))
                },
            )
            .unwrap()
        };
        let first = launch(BuildKind::Build, "same");
        assert!(path.is_file());
        assert_eq!(first, launch(BuildKind::Build, "same"));
        assert_eq!(count.get(), 1);
        fs::write(&attached, "stale").unwrap();
        launch(BuildKind::Build, "same");
        fs::remove_file(&class).unwrap();
        launch(BuildKind::Build, "same");
        fs::remove_file(&jar).unwrap();
        launch(BuildKind::Build, "same");
        assert_eq!(count.get(), 4);
        assert_ne!(first, launch(BuildKind::Build, "changed"));
        launch(BuildKind::Rebuild, "changed");
        fs::write(&path, "{").unwrap();
        launch(BuildKind::Build, "changed");
        assert_eq!(count.get(), 7);
    }

    #[test]
    fn linked_launch_does_not_cache_failure_or_edits_during_package() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let path = root.join("record.json");
        let cancel = CancellationToken::new();
        let input = std::cell::Cell::new(1);
        let key = || Some(LaunchFingerprint::new(input.get().to_string(), BTreeMap::new()));
        let fail = |_| Err(IdeError::internal("failed package"));
        assert!(cached_package(root, &path, BuildKind::Build, &cancel, key, fail).is_err());
        let jar = root.join("api.jar");
        fs::write(&jar, b"jar").unwrap();
        cached_package(root, &path, BuildKind::Build, &cancel, key, |_| {
            input.set(2);
            Ok(format!("g:a:1\tjar\t\t{}\n", jar.display()))
        })
        .unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn linked_launch_fingerprints_producer_inputs_but_not_consumer_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let root = dir.join("app");
        let model = fixture(dir, "1");
        let m = model.maven.as_ref().unwrap();
        let producer = m.projects.iter().find(|p| p.artifact_id == "api").unwrap();
        let step = maven_build_step("mvn", &["-am", "package"], &dir.join("api"));
        let mut plan = BuildPlan { system: BuildSystem::Maven, title: String::new(), steps: vec![step] };
        let cancel = CancellationToken::new();
        let key =
            |plan: &BuildPlan| fingerprint::linked_inputs(&root, &[producer], plan, None, &cancel).unwrap().unwrap();
        let first = key(&plan);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/Consumer.java"), "class Consumer {}").unwrap();
        assert_eq!(first, key(&plan));
        fs::create_dir_all(dir.join("api/src")).unwrap();
        fs::write(dir.join("api/src/A.java"), "class A {}").unwrap();
        let second = key(&plan);
        assert_ne!(first, second);
        plan.steps[0].args.push("-Pother".into());
        assert_ne!(second, key(&plan));
    }

    #[test]
    fn linked_launch_reuses_publication_in_a_fresh_process() {
        const CHILD: &str = "OPENIDEA_TEST_LINKED_CACHE_DIR";
        if let Some(base) = std::env::var_os(CHILD) {
            let dir = PathBuf::from(base);
            let root = dir.join("app");
            let links = [dir.join("api/pom.xml").to_string_lossy().into_owned()];
            let model = maven::load_with_linked(&root, None, &[], &links);
            let m = &model;
            let producer = m.projects.iter().find(|p| p.artifact_id == "api").unwrap();
            let mut step = maven_build_step("mvn", &["-am", "package"], &dir.join("api"));
            step.env.insert("OPENIDEA_TEST_SHADOWED_RUNNER".into(), "effective".into());
            let plan = BuildPlan { system: BuildSystem::Maven, title: String::new(), steps: vec![step] };
            let cancel = CancellationToken::new();
            let path = dir.join("cache/api.json");
            let record = cached_package(
                &root,
                &path,
                BuildKind::Build,
                &cancel,
                || fingerprint::linked_inputs(&root, &[producer], &plan, None, &cancel).unwrap(),
                |_| {
                    let jar = dir.join("api/api.jar");
                    assert!(!jar.exists(), "second process attempted to package an unchanged reactor");
                    fs::write(&jar, "artifact").unwrap();
                    Ok(format!("example:api:1\tjar\t\t{}\n", jar.display()))
                },
            )
            .unwrap();
            assert!(path.exists());
            assert!(record.manifest.contains("example:api:1\tjar\t"));
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let _ = fixture(tmp.path(), "1");
        for value in ["before restart", "after restart"] {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .arg("linked_launch_reuses_publication_in_a_fresh_process")
                .env(CHILD, tmp.path())
                .env("OPENIDEA_TEST_SHADOWED_RUNNER", value)
                .envs(if cfg!(windows) {
                    vec![
                        ("SESSIONNAME", value),
                        ("PSMODULEPATH", value),
                        ("EFC_1234_5678", value),
                        ("FPS_BROWSER_APP_PROFILE_STRING", value),
                        ("FPS_BROWSER_USER_PROFILE_STRING", value),
                    ]
                } else {
                    vec![]
                })
                .status()
                .unwrap();
            assert!(status.success());
        }
    }

    #[test]
    #[cfg(windows)]
    fn linked_launch_migrates_session_only_legacy_fingerprint_without_repackaging() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let path = root.join("cache.json");
        let jar = root.join("api.jar");
        let cancel = CancellationToken::new();
        let old = LaunchFingerprint::new(
            serde_json::json!({
                "Maven model": "model",
                "environment step 1: SESSIONNAME": "desktop",
                "environment step 1: EFC_1234_5678": "session",
                "environment step 1: JAVA_HOME": "jdk"
            })
            .to_string(),
            BTreeMap::new(),
        );
        let current = LaunchFingerprint::new(
            serde_json::json!({
                "Windows session environment filter": "v1",
                "Maven model": "model",
                "environment step 1: JAVA_HOME": "jdk"
            })
            .to_string(),
            BTreeMap::new(),
        );
        cached_package(
            root,
            &path,
            BuildKind::Build,
            &cancel,
            || Some(old.clone()),
            |_| {
                fs::write(&jar, "artifact").unwrap();
                Ok(format!("g:a:1\tjar\t\t{}\n", jar.display()))
            },
        )
        .unwrap();
        cached_package(
            root,
            &path,
            BuildKind::Build,
            &cancel,
            || Some(current.clone()),
            |_| panic!("session-only migration must not package unchanged outputs"),
        )
        .unwrap();
        let saved: Publication = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved.input_detail, Some(current.clone()));
        let changed = LaunchFingerprint::new(
            serde_json::json!({
                "Windows session environment filter": "v1",
                "Maven model": "model",
                "environment step 1: JAVA_HOME": "different jdk"
            })
            .to_string(),
            BTreeMap::new(),
        );
        assert!(!current.same_linked_inputs(&changed));
        // Explicit/referenced same-named variables must not be discarded.
        let declared_changed = LaunchFingerprint::new(
            serde_json::json!({
                "Windows session environment filter": "v1",
                "Maven model": "model",
                "environment step 1: SESSIONNAME": "new declared value",
                "environment step 1: JAVA_HOME": "jdk"
            })
            .to_string(),
            BTreeMap::new(),
        );
        assert!(!old.same_linked_inputs(&declared_changed));
    }

    #[test]
    fn linked_launch_normal_edit_keeps_maven_incremental_state_but_removal_cleans() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let path = root.join("cache.json");
        let jar = root.join("api.jar");
        let source = root.join("A.java");
        fs::write(&source, "class A {}").unwrap();
        let cancel = CancellationToken::new();
        let inputs = || {
            let files = if source.exists() { vec![source.clone()] } else { vec![] };
            Some(LaunchFingerprint::new("same".into(), fingerprint::scan_all(root, files, &cancel).unwrap()))
        };
        let launch = |expected_clean| {
            cached_package(root, &path, BuildKind::Build, &cancel, inputs, |clean| {
                assert_eq!(clean, expected_clean);
                fs::write(&jar, "artifact").unwrap();
                Ok(format!("g:a:1\tjar\t\t{}\n", jar.display()))
            })
            .unwrap();
        };
        launch(false);
        fs::write(&source, "class A { int a; }").unwrap();
        launch(false);
        fs::remove_file(&source).unwrap();
        launch(true);
    }

    #[test]
    #[cfg(windows)]
    fn linked_launch_keeps_referenced_session_environment() {
        const CHILD: &str = "OPENIDEA_TEST_DECLARED_ENV_DIR";
        if let Some(base) = std::env::var_os(CHILD) {
            let root = PathBuf::from(base);
            let dir = root.join("api");
            let model = fixture(&root, "1").maven.unwrap();
            let producer = model.projects.iter().find(|p| p.artifact_id == "api").unwrap();
            let step = maven_build_step("mvn", &["package"], &dir);
            let plan = BuildPlan { system: BuildSystem::Maven, title: String::new(), steps: vec![step] };
            let cancel = CancellationToken::new();
            let current =
                fingerprint::linked_inputs(&root.join("app"), &[producer], &plan, None, &cancel).unwrap().unwrap();
            let path = root.join("fingerprint.json");
            if path.exists() {
                let old: LaunchFingerprint = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
                assert!(old.linked_differences(&current).iter().any(|key| key.contains("SESSIONNAME")));
                assert_ne!(old, current);
            } else {
                fs::write(path, serde_json::to_vec(&current).unwrap()).unwrap();
            }
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let _ = fixture(root, "1");
        // fixture rewrites POMs; put a reference in Maven's project config.
        let config = root.join("api/.mvn");
        fs::create_dir_all(&config).unwrap();
        fs::write(config.join("maven.config"), "-Dsession=${env.SESSIONNAME}\n").unwrap();
        for value in ["old", "new"] {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .arg("linked_launch_keeps_referenced_session_environment")
                .env(CHILD, root)
                .env("SESSIONNAME", value)
                .status()
                .unwrap();
            assert!(status.success());
        }
    }

    #[test]
    fn linked_launch_fingerprint_ignores_display_metadata_and_reports_actual_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let model = fixture(tmp.path(), "1").maven.unwrap();
        let mut producer = model.projects.iter().find(|p| p.artifact_id == "api").cloned().unwrap();
        let mut step = maven_build_step("mvn", &["-am", "package"], &tmp.path().join("api"));
        step.env.insert("OPENIDEA_TEST_RUNNER".into(), "before".into());
        let mut plan = BuildPlan { system: BuildSystem::Maven, title: String::new(), steps: vec![step] };
        let cancel = CancellationToken::new();
        let hash = |p: &maven::MavenProject, plan: &BuildPlan| {
            fingerprint::linked_inputs(&root, &[p], plan, None, &cancel).unwrap().unwrap()
        };
        let first = hash(&producer, &plan);
        producer.display_name = "new display name".into();
        producer.plugins[0].goals.push("new menu goal".into());
        assert_eq!(first, hash(&producer, &plan));
        plan.steps[0].env.insert("OPENIDEA_TEST_RUNNER".into(), "after".into());
        let changed = hash(&producer, &plan);
        assert_ne!(first, changed);
        assert!(first.linked_differences(&changed).iter().any(|name| name.contains("OPENIDEA_TEST_RUNNER")));
        producer.version = "2".into();
        assert!(changed.linked_differences(&hash(&producer, &plan)).contains(&"Maven model".into()));
    }

    // This uses the actual Maven lifecycle and workspace reader rather than
    // substituting a fake package closure. No business projects or repository
    // artifacts are touched. The second process sees a different shadowed env.
    #[test]
    #[ignore = "requires Maven and JDK 17 or newer on PATH"]
    fn linked_launch_real_maven_cold_restart_and_edit() {
        const CHILD: &str = "OPENIDEA_TEST_REAL_LINKED_DIR";
        if let Some(base) = std::env::var_os(CHILD) {
            let dir = PathBuf::from(base);
            let root = dir.join("app");
            let repo = dir.join("repository");
            let links = [dir.join("api/pom.xml").to_string_lossy().into_owned()];
            let mut m = maven::load_with_linked(&root, Some(repo.clone()), &[], &links);
            for p in &mut m.projects {
                p.options.push(format!("-Dmaven.repo.local={}", repo.display()));
                p.env.insert("OPENIDEA_TEST_REAL_SHADOWED".into(), "effective".into());
            }
            let mut model = BuildModel { maven: Some(m), ..Default::default() };
            let cancel = CancellationToken::new();
            let steps = std::sync::Mutex::new(Vec::new());
            let events = |event| match event {
                BuildEvent::Step { command, .. } => {
                    println!("{command}");
                    steps.lock().unwrap().push(command);
                }
                BuildEvent::Output { text, .. } => print!("{text}"),
                _ => {}
            };
            prepare_linked_launch(
                &root,
                &mut model,
                std::slice::from_ref(&root),
                false,
                BuildKind::Build,
                &[],
                &cancel,
                &events,
            )
            .unwrap();
            assert!(uses_linked_artifacts(&model));
            let expected = fs::read_to_string(dir.join("expected.txt")).unwrap();
            {
                let commands = steps.lock().unwrap();
                assert_eq!(!commands.is_empty(), expected == "build", "{commands:?}");
                assert!(!commands.iter().any(|cmd| cmd.split_whitespace().any(|arg| arg == "clean")));
            }
            let built = build_for_launch(&root, &model, &root, false, BuildKind::Build, &cancel, &events).unwrap();
            assert!(built.failure.is_none(), "{:?}", built.failure);
            assert!(root.join("target/classes/example/Main.class").is_file());
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("repository")).unwrap();
        for (name, dep) in [
            (
                "app",
                "<dependencies><dependency><groupId>example</groupId><artifactId>api</artifactId><version>1</version></dependency></dependencies>",
            ),
            ("api", ""),
        ] {
            let dir = root.join(name);
            fs::create_dir_all(dir.join("src/main/java/example")).unwrap();
            fs::write(dir.join("pom.xml"), format!(
                "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>{name}</artifactId><version>1</version><properties><maven.compiler.release>17</maven.compiler.release></properties>{dep}<build><plugins><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin></plugins></build></project>"
            )).unwrap();
        }
        let api = root.join("api/src/main/java/example/A.java");
        fs::write(&api, "package example; public class A { public int value() { return 1; } }").unwrap();
        fs::write(root.join("app/src/main/java/example/Main.java"), "package example; public class Main { public static void main(String[] args) { System.out.println(new A().value()); } }").unwrap();
        let jar = root.join("api/target/api-1.jar");
        for (phase, expected) in [("first", "build"), ("second", "hit"), ("edit", "build")] {
            let before = fs::metadata(&jar).ok().and_then(|m| m.modified().ok());
            if phase == "edit" {
                fs::write(&api, "package example; public class A { public int value() { return 2; } }").unwrap();
            }
            fs::write(root.join("expected.txt"), expected).unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["linked_launch_real_maven_cold_restart_and_edit", "--ignored", "--nocapture"])
                .env(CHILD, root)
                .env("OPENIDEA_TEST_REAL_SHADOWED", phase)
                .envs(if cfg!(windows) {
                    vec![
                        ("SESSIONNAME", phase),
                        ("EFC_1234_5678", phase),
                        ("FPS_BROWSER_APP_PROFILE_STRING", phase),
                        ("FPS_BROWSER_USER_PROFILE_STRING", phase),
                    ]
                } else {
                    vec![]
                })
                .status()
                .unwrap();
            assert!(status.success(), "{phase}");
            let after = fs::metadata(&jar).unwrap().modified().ok();
            if phase == "second" {
                assert_eq!(before, after);
            }
        }
    }

    mod incremental;
}
