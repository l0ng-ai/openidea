//! Delegated Maven launches need packaged artifacts even before compilation:
//! plugins such as dependency:unpack cannot consume a classes directory.
use super::*;
use std::fs;
use std::io::Write;

/// A reactor has its own cache and sees only the upstream publications it depends on.
#[derive(Debug)]
struct Producer {
    dir: String,
    keys: Vec<String>,
    upstream: BTreeSet<String>,
}

/// Compute the reachable reactor DAG from exact workspace dependencies.
/// Select modules explicitly so unrelated applications are never packaged.
fn producers(m: &maven::MavenModel, modules: &[String], test: bool) -> IdeResult<Vec<Producer>> {
    let Some(start) = modules.first().and_then(|dir| maven_reactor(m, dir)) else { return Ok(vec![]) };
    if m.projects.iter().filter(|p| !p.aggregated).count() < 2 {
        return Ok(vec![]);
    }
    let mut index = HashMap::new();
    for p in &m.projects {
        let key = (&p.group_id, &p.artifact_id, &p.version);
        index.entry(key).and_modify(|v| *v = None).or_insert(Some(p));
    }
    let mut pending: Vec<_> = m.projects.iter().filter(|p| modules.contains(&p.dir)).collect();
    let mut seen = HashSet::new();
    let mut edges = BTreeMap::<String, BTreeSet<String>>::new();
    let mut selected = BTreeMap::<String, BTreeSet<String>>::new();
    while let Some(p) = pending.pop() {
        if !seen.insert(&p.pom) {
            continue;
        }
        let top = maven::reactor_for(m, p);
        edges.entry(top.dir.clone()).or_default();
        if top.dir != start.dir {
            selected.entry(top.dir.clone()).or_default().insert(p.key());
        }
        for dep in p.dependencies.iter().chain(&p.unpack_inputs) {
            if !dep.resolved() || dep.scope == "system" || (dep.scope == "test" && !test && top.dir == start.dir) {
                continue;
            }
            let Some(version) = &dep.version else { continue };
            let Some(candidate) = index.get(&(&dep.group_id, &dep.artifact_id, version)) else { continue };
            let next = candidate
                .ok_or_else(|| IdeError::invalid(format!("Ambiguous linked Maven artifact: {}", dep.artifact_id)))?;
            let other = maven::reactor_for(m, next);
            if top.dir != other.dir {
                edges.entry(top.dir.clone()).or_default().insert(other.dir.clone());
            }
            pending.push(next);
        }
    }
    let mut dependencies = edges.clone();
    let mut order = vec![];
    while !edges.is_empty() {
        let Some(dir) = edges.iter().find(|(_, deps)| deps.is_empty()).map(|(dir, _)| dir.clone()) else {
            return Err(IdeError::invalid("Cycle between linked Maven reactors"));
        };
        edges.remove(&dir);
        for deps in edges.values_mut() {
            deps.remove(&dir);
        }
        if let Some(keys) = selected.remove(&dir) {
            let upstream = dependencies.remove(&dir).unwrap_or_default();
            order.push(Producer { dir, keys: keys.into_iter().collect(), upstream });
        }
    }
    Ok(order)
}

/// A reactor eligible to try the IDE's native compiler before packaging.
/// Partial reactors and dependencies that require other reactor archives keep
/// Maven's own lifecycle; no project names or coordinates are special-cased.
pub struct NativePackageCandidate {
    pub reactor: String,
    pub modules: Vec<PathBuf>,
}

pub fn linked_native_candidates(
    root: &Path,
    model: &BuildModel,
    module: &Path,
    test: bool,
) -> IdeResult<Vec<NativePackageCandidate>> {
    let Some(m) = &model.maven else { return Ok(Vec::new()) };
    let mut candidates = Vec::new();
    for producer in producers(m, &[rel_str(root, module)], test)? {
        if !producer.upstream.is_empty() {
            continue;
        }
        let Some(top) = maven_reactor(m, &producer.dir) else { continue };
        let modules: Vec<_> = reactor_projects(m, top).into_iter().filter(|p| p.packaging != "pom").collect();
        if modules.is_empty() || modules.iter().any(|p| p.packaging != "jar" || !producer.keys.contains(&p.key())) {
            continue;
        }
        // A classifier of another module must resolve as an actual artifact,
        // not as that module's main classes. Leave these builds to Maven.
        if modules.iter().any(|p| {
            p.dependencies.iter().any(|d| {
                d.classifier.is_some()
                    && modules.iter().any(|q| q.group_id == d.group_id && q.artifact_id == d.artifact_id)
            })
        }) {
            continue;
        }
        candidates.push(NativePackageCandidate {
            reactor: producer.dir,
            modules: modules.iter().map(|p| subdir(root, &p.dir)).collect(),
        });
    }
    Ok(candidates)
}

/// A successful native build's source and output contents. The package phase
/// may run generators again; only reuse it when their bytes are unchanged.
/// Custom output locations are deliberately left to the normal Maven lifecycle.
pub struct NativePackageInputs {
    module: PathBuf,
    paths: Vec<PathBuf>,
    digest: String,
}

impl NativePackageInputs {
    pub fn seal(
        module: &Path,
        source_roots: &[PathBuf],
        output: &Path,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<Self>> {
        let module = ide_core::canonicalize(module)?;
        let output = ide_core::canonicalize(output)?;
        if ide_core::canonicalize(module.join("target/classes")).ok().as_ref() != Some(&output) || !output.is_dir() {
            return Ok(None);
        }
        let mut paths = vec![output, module.join("pom.xml")];
        for source in source_roots {
            let source = ide_core::canonicalize(source).unwrap_or_else(|_| source.clone());
            if !source.starts_with(&module) {
                return Ok(None);
            }
            paths.push(source);
        }
        let digest = Self::stamp(&module, &paths, cancel)?;
        Ok(Some(Self { module, paths, digest }))
    }

    fn stamp(module: &Path, paths: &[PathBuf], cancel: &CancellationToken) -> IdeResult<String> {
        let mut files = fingerprint::scan_all(module, paths.to_vec(), cancel)?;
        for (_, modified, hash) in files.values_mut().flatten() {
            if hash.is_some() {
                *modified = std::time::SystemTime::UNIX_EPOCH;
            }
        }
        fingerprint::linked_hash(&files)
    }

    fn matches(&self, cancel: &CancellationToken) -> bool {
        Self::stamp(&self.module, &self.paths, cancel).is_ok_and(|hash| hash == self.digest)
    }
}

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

/// Assemble the transitive workspace reader input in dependency order, once per reactor.
fn workspace_file<'a>(records: impl Iterator<Item = &'a Publication>) -> IdeResult<PathBuf> {
    let mut manifest = String::new();
    let mut hash = blake3::Hasher::new();
    for record in records {
        hash.update(record.inputs.as_bytes());
        hash.update(record.outputs.as_bytes());
        manifest.push_str(&record.manifest);
    }
    launch_file(manifest.as_bytes(), &format!("{}.tsv", hash.finalize()))
}

/// Only reuse a verified publication. An unreadable cache or unresolved model falls back to Maven.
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
/// Validate producer inputs before the downstream compile or classpath probe sees any artifact.
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_native_test_launch(
    root: &Path,
    cache: (&Path, Option<PathBuf>),
    model: &mut BuildModel,
    modules: &[PathBuf],
    test: bool,
    kind: BuildKind,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> IdeResult<Option<PathBuf>> {
    prepare_linked_launch_with_native(root, cache, model, modules, test, kind, cancel, on_event, &BTreeMap::new())
}

/// The caller has already incrementally compiled and sealed eligible reactors.
/// A package cache hit remains a hit, regardless of which compiler produced it.
#[allow(clippy::too_many_arguments)]
pub fn prepare_linked_launch_with_native(
    root: &Path,
    cache: (&Path, Option<PathBuf>),
    model: &mut BuildModel,
    modules: &[PathBuf],
    test: bool,
    kind: BuildKind,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
    native: &BTreeMap<String, Vec<NativePackageInputs>>,
) -> IdeResult<Option<PathBuf>> {
    let Some(m) = &mut model.maven else { return Ok(None) };
    let dirs: Vec<_> = modules.iter().map(|path| rel_str(root, path)).collect();
    let order = producers(m, &dirs, test)?;
    if order.is_empty() {
        return Ok(None);
    }
    let outputs = maven_outputs(root);
    let _guard = acquire_turn(
        || outputs.try_write(),
        cancel,
        || on_event(BuildEvent::Progress { message: WAITING.into(), fraction: None }),
    )?;
    let mut records: Vec<Publication> = Vec::new();
    let mut closure = BTreeMap::<String, BTreeSet<usize>>::new();
    for Producer { dir, keys, upstream } in order {
        let top = maven_reactor(m, &dir).ok_or_else(|| IdeError::invalid("Missing linked reactor"))?;
        let mut required = BTreeSet::new();
        for dep in upstream {
            let ancestors = closure.get(&dep).ok_or_else(|| IdeError::internal("Missing upstream publication"))?;
            required.extend(ancestors.iter().copied());
        }
        let dependencies = workspace_file(required.iter().map(|&i| &records[i]))?;
        let scope = serde_json::to_vec(&(root, &dir, &keys)).map_err(|e| IdeError::internal(e.to_string()))?;
        let path = cache.0.join("linked-maven").join(format!("{}.json", blake3::hash(&scope)));
        let projects = reactor_projects(m, top);
        let mut step = maven_build_step(
            &top.command,
            &["-B", "-Dstyle.color=never", maven::LOCAL_REPO_TRACKING_ARG],
            &subdir(root, &dir),
        );
        step.env = top.env.clone();
        step.args.extend(top.pom_args().into_iter().flatten().map(str::to_owned));
        step.args.extend(top.options.iter().cloned());
        offer_local_parents(m, top, &mut step)?;
        // This stable path carries only direct and transitive dependency fingerprints.
        use_manifest(&mut step, &dependencies)?;
        step.args.extend([
            "-pl".into(),
            keys.join(","),
            "-am".into(),
            "-DskipTests".into(),
            "-Djacoco.skip=true".into(),
            "package".into(),
        ]);
        let plan = BuildPlan {
            system: BuildSystem::Maven,
            title: "Package linked Maven dependencies".into(),
            steps: vec![step],
        };
        let publication = cached_package(
            root,
            &path,
            kind,
            cancel,
            || match fingerprint::linked_inputs(root, &projects, &plan, cache.1.clone(), cancel) {
                Ok(hash) => hash,
                Err(error) => {
                    tracing::warn!(%error, "Cannot fingerprint linked Maven inputs; rebuilding");
                    None
                }
            },
            |clean| {
                let package = |skip_main: bool, clean: bool| -> IdeResult<String> {
                    // Maven appends only this reactor's output. Never append to a shared input file.
                    let tmp =
                        tempfile::NamedTempFile::new_in(ide_core::private_temp::dir("maven-launch")?)?.into_temp_path();
                    let mut actual = plan.clone();
                    let args = &mut actual.steps[0].args;
                    args.insert(0, format!("-Dopenidea.launch.record={}", tmp.display()));
                    if skip_main {
                        args.insert(0, "-Dmaven.main.skip=true".into());
                    }
                    if clean {
                        args.insert(args.len() - 1, "clean".into());
                    }
                    let result = run_sharing_outputs(root, &actual, cancel, on_event)?;
                    if let Some(failure) = launch_failure(&result) {
                        return Err(IdeError::internal(failure));
                    }
                    Ok(fs::read_to_string(tmp)?)
                };
                if !clean
                    && let Some(seals) = native.get(&dir)
                    && !seals.is_empty()
                    && projects.iter().filter(|p| p.packaging != "pom").count() == seals.len()
                    && projects.iter().filter(|p| p.packaging != "pom").all(|p| {
                        p.packaging == "jar"
                            && keys.contains(&p.key())
                            && ide_core::canonicalize(subdir(root, &p.dir))
                                .ok()
                                .is_some_and(|path| seals.iter().any(|seal| seal.module == path))
                    })
                    && seals.iter().all(|seal| seal.matches(cancel))
                {
                    on_event(BuildEvent::Output {
                        text: "Packaging current native Java outputs with Maven\n".into(),
                        stderr: false,
                    });
                    let packaged = package(true, false);
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    if let Ok(manifest) = packaged
                        && !manifest.is_empty()
                        && seals.iter().all(|seal| seal.matches(cancel))
                    {
                        return Ok(manifest);
                    }
                    // A generator or lifecycle goal changed native inputs/outputs,
                    // or the project rejects the skipped compiler. Build normally.
                    on_event(BuildEvent::Output {
                        text: "Native package outputs could not be verified; compiling with Maven\n".into(),
                        stderr: false,
                    });
                    // The failed package may have left partial outputs; do not reuse them.
                    return package(false, true);
                }
                package(false, clean)
            },
        )?;
        required.insert(records.len());
        closure.insert(dir, required);
        records.push(publication);
    }
    let file = workspace_file(records.iter())?;
    let dir = maven_reactor(m, &dirs[0]).unwrap().dir.clone();
    let top = m.projects.iter_mut().find(|p| p.dir == dir).unwrap();
    let mut step = maven_build_step(&top.command, &[], &subdir(root, &dir));
    step.env = top.env.clone();
    step.args = top.options.clone();
    use_manifest(&mut step, &file)?;
    top.options = step.args;
    Ok(Some(file))
}

/// Preserve user extensions when adding the IDE's existing Maven workspace reader.
fn use_manifest(step: &mut BuildStep, file: &Path) -> IdeResult<()> {
    if !step.args.iter().any(|arg| arg.starts_with(EXTENSIONS)) {
        step.args.extend(own_extensions(step).map(|paths| format!("{EXTENSIONS}{paths}")));
    }
    add_extension(step)?;
    step.args.push(format!("-Dopenidea.launch.artifacts={}", file.display()));
    Ok(())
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
            let cache = dir.join("cache");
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
            let publication = prepare_native_test_launch(
                &root,
                (&cache, Some(repo)),
                &mut model,
                std::slice::from_ref(&root),
                false,
                BuildKind::Build,
                &cancel,
                &events,
            )
            .unwrap()
            .unwrap();
            assert!(fs::read_to_string(publication).unwrap().contains("example:api:1\tjar\t"));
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
        fs::create_dir_all(root.join("cache")).unwrap();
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

    #[test]
    fn linked_order_respects_versions_and_ignores_unrelated_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let model = fixture(tmp.path(), "1");
        let plan = producers(model.maven.as_ref().unwrap(), &[String::new()], false).unwrap();
        assert!(plan[0].upstream.is_empty());
        assert!(plan[1].upstream.contains(&plan[0].dir));
        assert_eq!(plan.into_iter().flat_map(|p| p.keys).collect::<Vec<_>>(), ["example:core", "example:api"]);
        let other = fixture(tmp.path(), "2");
        assert!(producers(other.maven.as_ref().unwrap(), &[String::new()], false).unwrap().is_empty());
    }

    #[test]
    fn linked_unpack_without_classpath_dependency() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let _ = fixture(root, "1");
        let pom = r#"<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId>
            <artifactId>app</artifactId><version>1</version><build><plugins><plugin>
            <artifactId>maven-dependency-plugin</artifactId><executions>
            <execution><goals><goal>unpack</goal></goals><configuration><artifactItems>
            <artifactItem><groupId>example</groupId><artifactId>api</artifactId>
            <version>${project.version}</version></artifactItem></artifactItems></configuration></execution>
            <execution><goals><goal>copy</goal></goals><configuration><artifactItems>
            <artifactItem><groupId>example</groupId><artifactId>unrelated</artifactId>
            <version>1</version></artifactItem></artifactItems></configuration></execution>
            </executions></plugin></plugins></build></project>"#;
        fs::write(root.join("app/pom.xml"), pom).unwrap();
        let links = ["api", "core", "unrelated"].map(|p| root.join(p).join("pom.xml").to_string_lossy().into_owned());
        let model = maven::load_with_linked(&root.join("app"), None, &[], &links);
        assert!(model.projects.iter().find(|p| p.artifact_id == "app").unwrap().dependencies.is_empty());
        let plan = producers(&model, &[String::new()], false).unwrap();
        assert_eq!(plan.into_iter().flat_map(|p| p.keys).collect::<Vec<_>>(), ["example:core", "example:api"]);
    }

    #[test]
    fn linked_cycle_is_rejected_before_starting_maven() {
        let tmp = tempfile::tempdir().unwrap();
        let mut m = fixture(tmp.path(), "1").maven.unwrap();
        let mut dep = m.projects.iter().find(|p| p.artifact_id == "app").unwrap().dependencies[0].clone();
        dep.artifact_id = "app".into();
        m.projects.iter_mut().find(|p| p.artifact_id == "core").unwrap().dependencies.push(dep);
        assert!(producers(&m, &[String::new()], false).is_err());
    }

    mod incremental;
}
