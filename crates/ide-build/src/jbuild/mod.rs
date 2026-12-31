//! The IDE's own Java build of Maven and Gradle modules (#4078): javac compiles the modules a
//! launch or build needs, in a resident process, with the configuration the build tool itself
//! gives the compiler.
//!
//! - **Model.** A prepare run generates sources, processes resources and records each
//!   project's source roots, classpaths, compiler configuration and annotation processor path:
//!   Maven's `process-resources` and `testResources` with the `java/java-build` extension, or
//!   Gradle's `openideaBuildModel` task from `gradle-build.init.gradle`. It runs only when what
//!   the model is built from changes ([`model::prepare_fingerprint`],
//!   [`model::gradle_prepare_fingerprint`]): build scripts, settings, the launcher, generator
//!   inputs, or a missing generated root.
//! - **Outputs.** Maven projects compile into Maven's own output folders, so the tools that read
//!   them see the IDE's builds; the few whose folders the IDE can't share, and Gradle projects,
//!   compile into the IDE's cache. Projects of the build resolve to those folders, never to jars.
//!   A terminal build may clean or rewrite Maven's folders: each build compares the files with
//!   what it left there, compiles what isn't the same any more and removes the classes of sources
//!   that are gone.
//! - **Compile.** Projects compile in dependency order with javac (`jbuild::javac`), class by
//!   class ([`incremental`]): the changed sources, then those an API change reaches.
//! - **Fallback.** Projects the build compiles with more than javac (Kotlin, Groovy, AspectJ,
//!   enhancers, another compiler id), multi-release jars and Java modules are left to the build
//!   tool's own build.
mod classfile;
mod incremental;
mod javac;
mod model;
mod old_jdk;

pub use classfile::{
    AnnotationDecl, AnnotationMember, AnnotationUse, ClassFile, ConstantValue, ElementValue, annotation_decl,
    class_file_access, class_file_header, class_file_name, constant_fields,
};
pub(crate) use javac::with_ide_options;
pub use javac::{JavacPool, Reply, ServerKey};

use classfile::Mapping;
use ide_core::error::ErrorKind;
use incremental::{ClassRecord, SetStamp, SetState, Written};
pub use model::{CompilerConfig, ProjectModel, ReactorModel, ResourceRoot, SourceSet};

use crate::compile::fingerprint;
use crate::compile::{
    BuildEvent, BuildKind, BuildMessage, BuildPlan, BuildStep, BuildSystem, LaunchFingerprint, gradle_build_step,
    maven_build_step, maven_reactor_dir, offer_local_parents, reactor_projects_of,
};
use crate::process;
use crate::{BuildModel, maven};
use ide_core::{CancellationToken, IdeError, IdeResult, Pos, Range, Severity};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, TryLockError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn subdir(root: &Path, rel: &str) -> PathBuf {
    root.join(rel).components().collect()
}

// A private mirror may cache the plugin without the group metadata needed for the
// `resources:` prefix. Let Maven use each project's own plugin version (#10825).
const MAVEN_RESOURCES: &str = "org.apache.maven.plugins:maven-resources-plugin:resources";
const MAVEN_TEST_RESOURCES: &str = "org.apache.maven.plugins:maven-resources-plugin:testResources";

/// The `-pl` value selecting `projects` in their Maven reactor, by `groupId:artifactId`. Their
/// directories are the absolute `basedir`s Maven reported, which need not share a spelling with the
/// opened folder (drive letter case, separators, links), so a path selector could miss the reactor.
fn maven_project_selection<'a>(projects: impl Iterator<Item = &'a ProjectModel>) -> String {
    let mut selection: Vec<String> = projects.map(|p| format!("{}:{}", p.group_id, p.artifact_id)).collect();
    selection.sort();
    selection.dedup();
    selection.join(",")
}

/// The resident part of the build: javac servers and workspace and reactor build locks.
#[derive(Default)]
pub struct JavaBuildService {
    pub servers: JavacPool,
    locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
    /// The homes of the installed JDKs, for projects whose own JDK is too old to run the compiler.
    installed_jdks: Option<fn() -> Vec<PathBuf>>,
}

/// A source set that takes longer is logged with what it spent the time on.
const SLOW_SET: Duration = Duration::from_secs(3);

/// One attempt at compiling a source set; a tracked output whose origin changes restarts from scratch.
enum CompileAttempt {
    Done(IncrementalOutcome),
    Conflict,
}

impl JavaBuildService {
    pub fn new(installed_jdks: fn() -> Vec<PathBuf>) -> Self {
        Self { installed_jdks: Some(installed_jdks), ..Self::default() }
    }

    pub(crate) fn lock(&self, dir: &Path) -> Arc<Mutex<()>> {
        self.locks.lock().unwrap().entry(dir.to_path_buf()).or_default().clone()
    }

    /// Compiles what changed in one source set (see [`incremental`]).
    pub fn compile_incremental(
        &self,
        set: &IncrementalSet<'_>,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        messages: &mut Vec<BuildMessage>,
    ) -> IdeResult<IncrementalOutcome> {
        let reported = messages.len();
        match self.compile_incremental_attempt(set, cancel, on_event, messages, false)? {
            CompileAttempt::Done(outcome) => Ok(outcome),
            CompileAttempt::Conflict => {
                // The sources of the abandoned attempt are compiled, and reported, again.
                messages.truncate(reported);
                match self.compile_incremental_attempt(set, cancel, on_event, messages, true)? {
                    CompileAttempt::Done(outcome) => Ok(outcome),
                    // A from-scratch attempt compiles every source in one batch; it reports no conflict.
                    CompileAttempt::Conflict => unreachable!("from-scratch compile conflicted"),
                }
            }
        }
    }

    fn compile_incremental_attempt(
        &self,
        set: &IncrementalSet<'_>,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        messages: &mut Vec<BuildMessage>,
        force_from_scratch: bool,
    ) -> IdeResult<CompileAttempt> {
        let started = Instant::now();
        let (mut javac_time, mut rounds) = (Duration::ZERO, 0);
        if set.clean {
            remove_classes(&set.output, &set.resource_classes);
            let _ = std::fs::remove_dir_all(&set.generated_dir);
            let _ = std::fs::remove_file(&set.state_file);
        }
        let borrowed = old_jdk::compiler_for(&set.java_home, &set.options, || {
            self.installed_jdks.map(|installed| installed()).unwrap_or_default()
        })?;
        let (java_home, options) =
            borrowed.as_ref().map_or((&set.java_home, &set.options), |c| (&c.java_home, &c.options));
        let source_stamps: BTreeMap<PathBuf, FileStamp> =
            set.sources.iter().filter_map(|s| Some((s.clone(), file_stamp(s)?))).collect();
        let previous = incremental::load_state(&set.state_file);
        let reactor: Vec<PathBuf> = set.upstream_states.iter().map(|(o, _)| o.clone()).collect();
        let split = incremental::split_class_path(options);
        let traceable = split.is_some();
        let (stamp_options, class_path) = split.unwrap_or_else(|| (options.clone(), String::new()));
        let old_stamp = previous.as_ref().map(|p| &p.stamp);
        let (libraries, library_contents) =
            content_stamps(&set.libraries, old_stamp.map(|s| (s.libraries.as_slice(), &s.library_contents)));
        let (processor_path, processor_contents) = content_stamps(
            set.processor_path.iter().chain(&set.processor_states),
            old_stamp.map(|s| (s.processor_path.as_slice(), &s.processor_contents)),
        );
        let stamp = SetStamp {
            format: incremental::STATE_FORMAT,
            options: stamp_options,
            jvm_args: javac::semantic_jvm_args(&set.jvm_args),
            class_path,
            libraries,
            library_contents,
            reactor,
            processor_path,
            processor_contents,
            java_home: java_home.clone(),
        };

        // What the upstream outputs it compiles against changed since it last compiled.
        let mut upstream = BTreeMap::new();
        let mut upstream_changed = BTreeSet::new();
        let mut upstream_names = BTreeSet::new();
        let mut upstream_all = false;
        for (entry, up_state_file) in &set.upstream_states {
            let state = incremental::ApiLog::load(up_state_file);
            let generation = state.as_ref().map_or(0, |s| s.generation);
            upstream.insert(entry.clone(), generation);
            let recorded = previous.as_ref().and_then(|p| p.upstream.get(entry)).copied();
            if recorded == Some(generation) {
                continue;
            }
            match (recorded, state.and_then(|s| s.changes_since(recorded?))) {
                (Some(_), Some(changed)) => {
                    upstream_changed.extend(changed.classes);
                    upstream_names.extend(changed.names);
                }
                _ => upstream_all = true,
            }
        }

        let had_state = previous.is_some();
        let mut previous = previous.unwrap_or_default();
        let force_canonical: HashSet<PathBuf> =
            set.force.iter().filter_map(|p| ide_core::canonicalize(p).ok()).collect();
        let mut changed: BTreeSet<PathBuf> = source_stamps
            .iter()
            .filter(|(path, stamp)| {
                previous.sources.get(*path) != Some(*stamp)
                    || previous.dirty.contains(*path)
                    || set.force.contains(*path)
                    || (!force_canonical.is_empty()
                        && ide_core::canonicalize(path).ok().is_some_and(|c| force_canonical.contains(&c)))
            })
            .map(|(path, _)| path.clone())
            .collect();
        let removed: BTreeSet<PathBuf> =
            previous.sources.keys().filter(|p| !source_stamps.contains_key(*p)).cloned().collect();
        let mut server: Option<Arc<javac::JavacServer>> = None;
        let start_server = || {
            let key = ServerKey { java_home: java_home.clone(), jvm_args: set.jvm_args.clone() };
            self.servers.server(set.jar, &key)
        };
        let stamp_changed = previous.stamp != stamp;
        let mut from_scratch = force_from_scratch
            || !had_state
            || upstream_all
            || !set.output.is_dir()
            || (!previous.success && previous.dirty.is_empty());
        if stamp_changed && !from_scratch {
            // Another library, or another version of one: javac's result is the same when every
            // package it asked the class path for still holds the same classes.
            let recorded = previous.lookups.as_ref().filter(|_| stamp.same_but_libraries(&previous.stamp));
            let unchanged = match recorded {
                Some(recorded) => {
                    let running = start_server()?;
                    let packages: Vec<String> = recorded.keys().cloned().collect();
                    let now = running.inspect(options, &packages, &set.libraries, cancel);
                    server = Some(running);
                    match now {
                        Ok(now) => now == *recorded,
                        Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
                        Err(_) => false,
                    }
                }
                None => false,
            };
            from_scratch = !unchanged;
        }
        let mut restamped = false;
        if had_state && !from_scratch {
            if let Some(build_dir) = &set.maven_build_dir {
                let known = previous
                    .classes
                    .values()
                    .map(|r| &r.file)
                    .chain(&previous.unowned)
                    .chain(previous.tracked_outputs.keys());
                let sources = set.sources.iter().chain(previous.sources.keys());
                remove_foreign_classes(&set.output, build_dir, sources, known.chain(&set.resource_classes));
            }
            from_scratch =
                previous.unowned_written.iter_mut().any(|(path, written)| !written.is_current(path, &mut restamped));
            let generated_origins = &previous.generated_origins;
            for (path, output) in previous.tracked_outputs.iter_mut() {
                if output.written.is_current(path, &mut restamped) {
                    continue;
                }
                match &output.source {
                    source if source_stamps.contains_key(source) => {
                        changed.insert(source.clone());
                    }
                    source if removed.contains(source) => {}
                    source => match generated_origins.get(source) {
                        Some(origin) if source_stamps.contains_key(origin) => {
                            changed.insert(origin.clone());
                        }
                        _ => {
                            from_scratch = true;
                            break;
                        }
                    },
                }
            }
            for record in previous.classes.values_mut() {
                let current = match &mut record.written {
                    Some(written) => written.is_current(&record.file, &mut restamped),
                    None => record.file.is_file(),
                };
                if !current {
                    match &record.source {
                        Some(src) if source_stamps.contains_key(src) => {
                            changed.insert(src.clone());
                        }
                        Some(src) if removed.contains(src) => {}
                        Some(src) => match previous.generated_origins.get(src) {
                            Some(origin) if source_stamps.contains_key(origin) => {
                                changed.insert(origin.clone());
                            }
                            _ => {
                                from_scratch = true;
                                break;
                            }
                        },
                        None => {
                            from_scratch = true;
                            break;
                        }
                    }
                }
            }
        }
        let has_changes =
            !changed.is_empty() || !removed.is_empty() || !upstream_changed.is_empty() || !upstream_names.is_empty();
        if !from_scratch && !has_changes {
            if stamp_changed || restamped || previous.upstream != upstream {
                model::write_json(&set.state_file, &SetState { stamp, upstream, ..previous })?;
            }
            return Ok(CompileAttempt::Done(IncrementalOutcome {
                failed: false,
                compiled_files: 0,
                outputs_changed: false,
                ..Default::default()
            }));
        }
        // Aggregating processors: any file they wrote without an origin (a generated source, a
        // class, or a resource such as `META-INF/services` or configuration metadata, which they
        // rewrite from the sources of the compilation alone) can't be followed class by class,
        // unless the processor merges its previous output itself.
        let unattributed = previous
            .generated
            .iter()
            .any(|g| !previous.generated_origins.contains_key(g) && !merges_previous_output(g))
            || previous.unowned.iter().any(|path| !merges_previous_output(path));
        let from_scratch = from_scratch || (unattributed && has_changes);
        let changed_sources = changed.len();
        // The owner each tracked output had before this build, to notice a processor writing the
        // same path from another source, or a source outside the batch.
        let previous_outputs: BTreeMap<PathBuf, PathBuf> =
            previous.tracked_outputs.iter().map(|(path, output)| (path.clone(), output.source.clone())).collect();

        let mut state = SetState {
            stamp,
            sources: source_stamps.clone(),
            generation: previous.generation,
            upstream,
            classes: previous.classes,
            changes: previous.changes,
            generated: previous.generated.clone(),
            generated_origins: previous.generated_origins.clone(),
            unowned: previous.unowned.clone(),
            unowned_written: previous.unowned_written.clone(),
            tracked_outputs: previous.tracked_outputs.clone(),
            mappings: previous.mappings || from_scratch,
            ..Default::default()
        };
        // A JPA metamodel generator names one source for the metamodel of an `@Embeddable` or
        // `@MappedSuperclass`, but writes it by the entities that use the class. When it may
        // change, every source compiles at once.
        let has_metamodel =
            |classes: &BTreeMap<String, ClassRecord>| classes.values().any(|r| r.mapping == Some(Mapping::Metamodel));
        let mut metamodel = !from_scratch
            && if previous.mappings {
                has_metamodel(&state.classes)
            } else {
                state.generated_origins.iter().any(|(generated, origin)| is_metamodel_of(generated, origin))
            };
        let mut whole = metamodel && !state.mappings;
        // What the classes were, to report only those that a compilation of every source changed.
        let classes_before: HashMap<PathBuf, Written> = if from_scratch {
            HashMap::new()
        } else {
            state.classes.values().filter_map(|r| Some((r.file.clone(), r.written.clone()?))).collect()
        };
        let mut api_changed = BTreeSet::new();
        let mut names_changed = upstream_names;
        // What javac asked the class path for, on top of what is recorded.
        let mut lookups = previous.lookups.filter(|_| !from_scratch);
        let mut listed: BTreeSet<String> = BTreeSet::new();
        let mut opaque = !traceable || (!from_scratch && lookups.is_none());
        // A removed source takes the generated sources it produced with it.
        let mut removed_sources = removed.clone();
        for (generated, origin) in &state.generated_origins {
            if removed.contains(origin) {
                removed_sources.insert(generated.clone());
            }
        }
        if !removed_sources.is_empty() {
            let removed_generated: Vec<PathBuf> = state
                .generated_origins
                .iter()
                .filter(|(_, origin)| removed.contains(*origin))
                .map(|(generated, _)| generated.clone())
                .collect();
            for file in &removed_generated {
                let _ = std::fs::remove_file(file);
                state.generated_origins.remove(file);
            }
            state.generated.retain(|g| !removed_generated.contains(g));
            let removed_outputs: Vec<PathBuf> = state
                .tracked_outputs
                .iter()
                .filter(|(_, output)| removed_sources.contains(&output.source))
                .map(|(path, _)| path.clone())
                .collect();
            for file in &removed_outputs {
                let _ = std::fs::remove_file(file);
                state.tracked_outputs.remove(file);
            }
        }
        // Classes of removed sources go first, and count as changed.
        let gone: Vec<String> = state
            .classes
            .iter()
            .filter(|(_, r)| r.source.as_ref().is_some_and(|s| removed_sources.contains(s)))
            .map(|(n, _)| n.clone())
            .collect();
        let gone_empty = gone.is_empty();
        let gone: BTreeMap<String, ClassRecord> =
            gone.into_iter().filter_map(|name| state.classes.remove_entry(&name)).collect();
        whole |= metamodel && incremental::changes_shared_metamodel(&state.classes, &gone, &BTreeMap::new());
        for (name, record) in gone {
            let _ = std::fs::remove_file(&record.file);
            names_changed.extend(record.source_names(&name));
            api_changed.insert(name);
        }
        let mut to_compile: BTreeSet<PathBuf> = if from_scratch {
            if let Some(build_dir) = &set.maven_build_dir {
                for record in state.classes.values() {
                    let _ = std::fs::remove_file(&record.file);
                }
                let sources = set.sources.iter().chain(previous.sources.keys());
                remove_foreign_classes(&set.output, build_dir, sources, set.resource_classes.iter());
            } else {
                remove_classes(&set.output, &set.resource_classes);
            }
            for file in previous.generated.iter().chain(&previous.unowned).chain(previous.tracked_outputs.keys()) {
                let _ = std::fs::remove_file(file);
            }
            let _ = std::fs::remove_dir_all(&set.generated_dir);
            state.generated.clear();
            state.generated_origins.clear();
            state.unowned.clear();
            state.tracked_outputs.clear();
            state.classes.retain(|_, r| r.source.as_ref().is_some_and(|s| source_stamps.contains_key(s)));
            source_stamps.keys().cloned().collect()
        } else {
            let affected =
                incremental::with_subclasses(&state.classes, &upstream_changed.union(&api_changed).cloned().collect());
            let dependents = incremental::dependent_sources(&state.classes, &affected);
            changed
                .iter()
                .cloned()
                .chain(name_users(&names_changed, &state.generated_origins, &source_stamps))
                .chain(
                    dependents
                        .into_iter()
                        .filter_map(|source| compile_source(source, &state.generated_origins, &source_stamps)),
                )
                .collect()
        };
        std::fs::create_dir_all(&set.output)?;
        std::fs::create_dir_all(&set.generated_dir)?;

        let total = source_stamps.len();
        let mut compiled: BTreeSet<PathBuf> = BTreeSet::new();
        let mut written_classes: Vec<PathBuf> = Vec::new();
        let mut whole_started = false;
        loop {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            whole |= metamodel
                && state.classes.values().any(|r| {
                    r.mapping == Some(Mapping::Shared)
                        && r.source.as_ref().is_some_and(|s| to_compile.contains(s) && !compiled.contains(s))
                });
            if whole && !whole_started {
                whole_started = true;
                compiled.clear();
                to_compile = source_stamps.keys().cloned().collect();
            }
            let batch: BTreeSet<PathBuf> = to_compile
                .iter()
                .filter(|s| !compiled.contains(*s) && source_stamps.contains_key(*s))
                .cloned()
                .collect();
            if batch.is_empty() {
                break;
            }
            // The classes the batch replaces: their files go first, so nothing stale is left.
            // A generated source's classes go with the source that regenerates it.
            let generated_of_batch: Vec<PathBuf> = state
                .generated_origins
                .iter()
                .filter(|(_, origin)| batch.contains(*origin))
                .map(|(generated, _)| generated.clone())
                .collect();
            let replaced: BTreeMap<String, ClassRecord> = state
                .classes
                .iter()
                .filter(|(_, r)| r.source.as_ref().is_some_and(|s| batch.contains(s) || generated_of_batch.contains(s)))
                .map(|(n, r)| (n.clone(), r.clone()))
                .collect();
            for (name, record) in &replaced {
                let _ = std::fs::remove_file(&record.file);
                state.classes.remove(name);
            }
            for generated in &generated_of_batch {
                let _ = std::fs::remove_file(generated);
                state.generated_origins.remove(generated);
            }
            state.generated.retain(|g| !generated_of_batch.contains(g));
            let replaced_outputs: Vec<PathBuf> = state
                .tracked_outputs
                .iter()
                .filter(|(_, output)| batch.contains(&output.source) || generated_of_batch.contains(&output.source))
                .map(|(path, _)| path.clone())
                .collect();
            for path in &replaced_outputs {
                let _ = std::fs::remove_file(path);
                state.tracked_outputs.remove(path);
            }
            let files: Vec<PathBuf> = batch.iter().cloned().collect();
            let noun = if total == 1 { "file" } else { "files" };
            let count = if files.len() == total {
                format!("{total} {noun}")
            } else {
                format!("{} of {total} {noun}", files.len())
            };
            on_event(BuildEvent::Step {
                command: format!("javac {} ({}, {count})", set.module_name, set.set_name),
                cwd: set.cwd.clone().into(),
            });
            if server.is_none() {
                server = Some(start_server()?);
            }
            let mut written: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();
            let mut generated_now: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();
            let mut imports: HashMap<PathBuf, Vec<String>> = HashMap::new();
            let asked = Instant::now();
            let result =
                server.as_ref().expect("started").compile(options, &files, set.encoding, cancel, |reply| match reply {
                    Reply::Output { path, source } => written.push((path.clone(), source.clone())),
                    Reply::Generated { path, source } => generated_now.push((path.clone(), source.clone())),
                    Reply::Imports { path, names } => {
                        imports.insert(path.clone(), names.clone());
                    }
                    Reply::Lookups { packages, opaque: unknown } => {
                        listed.extend(packages.iter().cloned());
                        opaque |= *unknown;
                    }
                    Reply::Libraries { .. } => {}
                    Reply::OutputText { text } => on_event(BuildEvent::Output { text: text.clone(), stderr: false }),
                    Reply::Diagnostic { .. } => {
                        if let Some(m) = diagnostic(reply) {
                            on_event(BuildEvent::Output {
                                text: message_text(&m),
                                stderr: m.severity == Severity::Error,
                            });
                            on_event(BuildEvent::Message { message: m.clone() });
                            messages.push(m);
                        }
                    }
                    Reply::Done { .. } => {}
                });
            javac_time += asked.elapsed();
            rounds += 1;
            if !matches!(result, Ok(true)) {
                for (path, _) in &written {
                    let _ = std::fs::remove_file(path);
                }
                // The next build starts from the state this one started from, with whatever this
                // one had to compile still to compile. Its earlier rounds' classes are not the
                // baseline: compared with them, the API and constant changes those rounds found
                // would never reach this set's dependents or the sets compiled against it.
                let mut retry = incremental::load_state(&set.state_file).unwrap_or_default();
                let compiled_files = compiled.len();
                compiled.extend(to_compile.into_iter().filter(|s| source_stamps.contains_key(s)));
                retry.dirty.extend(compiled.iter().cloned());
                retry.success = false;
                let _ = model::write_json(&set.state_file, &retry);
                return result.map(|_| {
                    CompileAttempt::Done(IncrementalOutcome {
                        failed: true,
                        compiled_files,
                        compiled_sources: compiled,
                        ..Default::default()
                    })
                });
            }
            written_classes.extend(
                written
                    .iter()
                    .filter(|(path, _)| path.extension().is_some_and(|e| e == "class"))
                    .map(|(path, _)| path.clone()),
            );
            // javac names sources as they were passed; other spellings are matched canonically,
            // and classes of sources outside the set (processors' output) are unowned.
            let canonical: HashMap<PathBuf, &PathBuf> =
                batch.iter().filter_map(|s| Some((ide_core::canonicalize(s).ok()?, s))).collect();
            let own_real = |source: &Path| -> Option<PathBuf> {
                if source_stamps.contains_key(source) {
                    return Some(source.to_path_buf());
                }
                canonical.get(&ide_core::canonicalize(source).ok()?).map(|s| (*s).clone())
            };
            // Generated sources javac names an originating source for (JDK 18+) are tracked as
            // their own source, so a change to their API reaches the sources that use them; the
            // origin source regenerates them when it compiles.
            let mut origins = std::mem::take(&mut state.generated_origins);
            for (generated, source) in &generated_now {
                state.generated.push(generated.clone());
                if let Some(source) = source {
                    origins.insert(generated.clone(), source.clone());
                }
            }
            for (generated, _) in &generated_now {
                if let Some(origin) = resolve_generated(generated, &origins, &own_real) {
                    origins.insert(generated.clone(), origin);
                } else {
                    origins.remove(generated);
                }
            }
            state.generated_origins = origins;
            // javac may name a generated source it compiles in another spelling than the one the
            // processor created it under (on Windows, a short 8.3 or differently cased path).
            let generated_canonical: HashMap<PathBuf, &PathBuf> =
                state.generated_origins.keys().filter_map(|g| Some((ide_core::canonicalize(g).ok()?, g))).collect();
            let own = |source: PathBuf| -> Option<PathBuf> {
                if let Some(real) = own_real(&source) {
                    return Some(real);
                }
                // A generated source whose origin javac named.
                if state.generated_origins.contains_key(&source) {
                    return Some(source);
                }
                generated_canonical.get(&ide_core::canonicalize(&source).ok()?).map(|g| (*g).clone())
            };
            let mut fresh = BTreeMap::new();
            for (path, source) in written {
                let imported = source.as_ref().and_then(|s| imports.get(s));
                let source = source.and_then(own);
                let is_class = path.extension().is_some_and(|e| e == "class");
                if !is_class && !from_scratch {
                    let owned_by_batch = |owner: &PathBuf| batch.contains(owner) || generated_of_batch.contains(owner);
                    let changed_owner = previous_outputs
                        .get(&path)
                        .is_some_and(|owner| !owned_by_batch(owner) || source.as_ref() != Some(owner))
                        || state.tracked_outputs.get(&path).is_some_and(|output| {
                            !owned_by_batch(&output.source) || source.as_ref() != Some(&output.source)
                        });
                    if changed_owner {
                        return Ok(CompileAttempt::Conflict);
                    }
                }
                let bytes = is_class.then(|| std::fs::read(&path).ok()).flatten();
                let written_file = bytes.as_ref().and_then(|bytes| Written::of(&path, bytes));
                match (bytes.as_ref().and_then(|bytes| classfile::parse(bytes)), source) {
                    (Some(class), Some(source)) => {
                        let (name, mut record) = ClassRecord::new(class, path.clone(), Some(source));
                        record.written = written_file;
                        record.refs.extend(imported.into_iter().flatten().flat_map(|i| incremental::import_refs(i)));
                        record.refs.sort();
                        record.refs.dedup();
                        fresh.insert(name, record);
                        state.tracked_outputs.remove(&path);
                    }
                    (_, Some(source)) if !is_class => match Written::new(&path) {
                        Some(written) => {
                            state.tracked_outputs.insert(path.clone(), incremental::TrackedOutput { source, written });
                            state.unowned.retain(|unowned| unowned != &path);
                        }
                        None => {
                            state.unowned.push(path.clone());
                            state.tracked_outputs.remove(&path);
                        }
                    },
                    _ => {
                        state.unowned.push(path.clone());
                        state.tracked_outputs.remove(&path);
                    }
                }
            }
            let round = incremental::diff(&replaced, &fresh);
            metamodel |= !from_scratch && has_metamodel(&fresh);
            whole |= metamodel
                && (!state.mappings || incremental::changes_shared_metamodel(&state.classes, &replaced, &fresh));
            api_changed.extend(round.api.iter().cloned());
            state.classes.extend(fresh);
            // A source an earlier round compiled has the old value of a constant this one changed.
            // One round of every source saw all of them.
            if batch.len() < total {
                let users = name_users(&round.names, &state.generated_origins, &source_stamps);
                compiled.retain(|source| !users.contains(source));
                to_compile.extend(users);
            }
            names_changed.extend(round.names);
            compiled.extend(batch);
            let affected =
                incremental::with_subclasses(&state.classes, &round.api.union(&upstream_changed).cloned().collect());
            let dependents = incremental::dependent_sources(&state.classes, &affected);
            to_compile.extend(
                dependents
                    .into_iter()
                    .filter_map(|source| compile_source(source, &state.generated_origins, &source_stamps)),
            );
        }
        state.generated.sort();
        state.generated.dedup();
        state.unowned.sort();
        state.unowned.dedup();
        // A class javac now attributes to a generated source is tracked in `classes`, not as an
        // unowned output, even when an earlier build recorded it as one.
        let class_files: BTreeSet<PathBuf> = state.classes.values().map(|r| r.file.clone()).collect();
        let tracked_conflicts: Vec<PathBuf> = state
            .tracked_outputs
            .keys()
            .filter(|path| {
                class_files.contains(*path) || state.unowned.contains(path) || state.generated.contains(path)
            })
            .cloned()
            .collect();
        for path in tracked_conflicts {
            state.tracked_outputs.remove(&path);
        }
        state.unowned.retain(|path| !class_files.contains(path) && !state.tracked_outputs.contains_key(path));
        state.unowned_written =
            state.unowned.iter().filter_map(|path| Some((path.clone(), Written::new(path)?))).collect();
        state.mappings |= whole;
        state.success = true;
        if !compiled.is_empty() || !api_changed.is_empty() || !names_changed.is_empty() {
            let classes =
                incremental::with_subclasses(&state.classes, &api_changed.union(&upstream_changed).cloned().collect());
            state.log(now_generation(), incremental::Changes { classes, names: names_changed }, !had_state);
        }
        if opaque || (listed.is_empty() && !compiled.is_empty()) {
            lookups = None;
        } else if let Some(server) = server.filter(|_| !listed.is_empty()) {
            let known = lookups.get_or_insert_default();
            listed.retain(|package| !known.contains_key(package));
            let packages: Vec<String> = listed.into_iter().collect();
            if !packages.is_empty() {
                match server.inspect(options, &packages, &set.libraries, cancel) {
                    Ok(found) if found.len() == packages.len() => known.extend(found),
                    _ => lookups = None,
                }
            }
            // A library replaced meanwhile: the fingerprints may not be of what javac read.
            if set.libraries.iter().map(|e| file_stamp(e)).ne(state.stamp.libraries.iter().map(|(_, s)| *s)) {
                lookups = None;
            }
        }
        state.lookups = lookups;
        model::write_json(&set.state_file, &state)?;
        written_classes.sort();
        written_classes.dedup();
        written_classes.retain(|path| path.is_file());
        if whole {
            let unchanged: HashSet<&PathBuf> = state
                .classes
                .values()
                .filter(|r| {
                    let before = classes_before.get(&r.file);
                    before.zip(r.written.as_ref()).is_some_and(|(before, now)| before.same_content(now))
                })
                .map(|r| &r.file)
                .collect();
            written_classes.retain(|path| !unchanged.contains(path));
        }
        let took = started.elapsed();
        if took >= SLOW_SET {
            tracing::info!(
                module = set.module_name,
                set = set.set_name,
                files = compiled.len(),
                rounds,
                changed_sources,
                from_scratch,
                had_state,
                stamp_changed,
                unattributed,
                upstream = set.upstream_states.len(),
                libraries = set.libraries.len(),
                javac_ms = javac_time.as_millis(),
                total_ms = took.as_millis(),
                "java build: slow source set"
            );
        }
        Ok(CompileAttempt::Done(IncrementalOutcome {
            failed: false,
            compiled_files: compiled.len(),
            outputs_changed: !compiled.is_empty() || !gone_empty,
            written_classes,
            compiled_sources: compiled.into_iter().chain(removed).collect(),
        }))
    }
}

/// Whether `generated` is named as the JPA metamodel class of `origin`: `Order_` for `Order`.
fn is_metamodel_of(generated: &Path, origin: &Path) -> bool {
    let stem = |path: &Path| path.file_stem().map(|s| s.to_string_lossy().into_owned());
    stem(origin).is_some_and(|origin| stem(generated) == Some(format!("{origin}_")))
}

/// Inputs for compiling one source set incrementally with the resident `javac` server.
pub struct IncrementalSet<'a> {
    pub module_name: String,
    pub set_name: &'static str,
    pub cwd: PathBuf,
    pub sources: Vec<PathBuf>,
    pub output: PathBuf,
    /// Maven's build folder (`target`), when builds outside the IDE write `output` too.
    pub maven_build_dir: Option<PathBuf>,
    /// The `.class` files in `output` that are copies of resources.
    pub resource_classes: BTreeSet<PathBuf>,
    pub options: Vec<String>,
    pub libraries: Vec<PathBuf>,
    /// Upstream `(output_dir, state_file)` pairs this set compiles against.
    pub upstream_states: Vec<(PathBuf, PathBuf)>,
    pub processor_path: Vec<PathBuf>,
    /// The compile states of the processor path's reactor outputs, which have no stamp of
    /// their own: a processor compiled again compiles this set from scratch.
    pub processor_states: Vec<PathBuf>,
    pub java_home: PathBuf,
    pub jvm_args: Vec<String>,
    pub encoding: Option<&'a str>,
    pub state_file: PathBuf,
    pub generated_dir: PathBuf,
    pub force: &'a BTreeSet<PathBuf>,
    pub jar: &'a Path,
    pub clean: bool,
}

/// Result of compiling one source set incrementally.
#[derive(Debug, Default)]
pub struct IncrementalOutcome {
    pub failed: bool,
    pub compiled_files: usize,
    pub outputs_changed: bool,
    /// The class files javac wrote in this build: what a hot swap reloads.
    pub written_classes: Vec<PathBuf>,
    /// The sources this build gave to javac, also when it failed, and those no longer in the set:
    /// what earlier builds reported in them is out of date.
    pub compiled_sources: BTreeSet<PathBuf>,
}

/// Resolves a fallback Java charset name for a source root or module folder when the build file
/// declares no encoding (`None`: javac's default, UTF-8).
pub type FallbackEncoding<'a> = &'a (dyn Fn(&Path) -> Option<String> + Sync);

/// One build of the IDE's Java build service.
pub struct JavaBuild<'a> {
    pub root: &'a Path,
    pub model: &'a BuildModel,
    pub cache: &'a Path,
    /// `java/java-build`'s jar: the javac server and the Maven extension.
    pub jar: &'a Path,
    /// Changes when the jar does, so models recorded by an older extension are prepared again.
    pub jar_version: &'a str,
    pub local_repo: Option<PathBuf>,
    /// Explicit Maven goals the project's settings allow the IDE to skip in compile phases.
    pub ignored_maven_compile_goals: &'a [String],
    pub javac_heap_mb: Option<u32>,
    pub javac_vm_options: &'a [String],
    pub service: &'a JavaBuildService,
    /// The JDK home that compiles for a release, when Maven's environment names none.
    pub jdk: &'a (dyn Fn(Option<u32>) -> Option<PathBuf> + Sync),
    /// Fallback source encoding when the build file declares none.
    pub fallback_encoding: Option<FallbackEncoding<'a>>,
}

/// A build the service compiles: a Maven reactor (its top project) or a Gradle build.
#[derive(Clone, Copy)]
enum Reactor<'a> {
    Maven(&'a maven::MavenProject),
    Gradle(&'a crate::GradleModel),
}

impl Reactor<'_> {
    /// Project-relative folder of the reactor.
    fn rel_dir(&self) -> &str {
        match self {
            Reactor::Maven(top) => &top.dir,
            Reactor::Gradle(g) => &g.dir,
        }
    }

    /// Where its state and outputs live under the cache (`java-build/<key>`).
    fn key(&self) -> String {
        match self {
            Reactor::Maven(top) => top.reactor_cache_key(),
            Reactor::Gradle(g) if g.dir.is_empty() => "_gradle".into(),
            Reactor::Gradle(g) => format!("{}/_gradle", g.dir),
        }
    }

    fn env(&self) -> &BTreeMap<String, String> {
        match self {
            Reactor::Maven(top) => &top.env,
            Reactor::Gradle(g) => &g.env,
        }
    }

    fn system(&self) -> BuildSystem {
        match self {
            Reactor::Maven(_) => BuildSystem::Maven,
            Reactor::Gradle(_) => BuildSystem::Gradle,
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Reactor::Maven(_) => "Maven",
            Reactor::Gradle(_) => "Gradle",
        }
    }
}

/// One source set to compile, and where its reactor's build keeps its state.
#[derive(Clone, Copy)]
struct SetBuild<'a> {
    top: Reactor<'a>,
    dir: &'a Path,
    project: &'a ProjectModel,
    test: bool,
    /// Output folders of the projects built here, with their compile state.
    outputs: &'a HashMap<PathBuf, PathBuf>,
    /// Sources to compile even unchanged (Recompile).
    force: &'a BTreeSet<PathBuf>,
}

/// What a launch runs after its build.
#[derive(Debug, Default)]
pub struct LaunchOutputs {
    /// The class folders of the launch's projects, then its runtime classpath; every class folder
    /// for [`Target::Module`] and [`Target::Project`].
    pub class_paths: Vec<PathBuf>,
    /// Why the build failed; the class folders keep the last successful classes.
    pub failure: Option<String>,
    pub messages: Vec<BuildMessage>,
    /// The class files javac wrote in this build, dependencies included: a hot swap reloads
    /// exactly these instead of scanning the output folders for changes.
    pub written_classes: Vec<PathBuf>,
    /// The sources whose earlier messages are out of date, see [`IncrementalOutcome`].
    pub compiled_sources: BTreeSet<PathBuf>,
}

impl LaunchOutputs {
    /// Adds what another build did, without the classpath of its launch.
    fn add(&mut self, other: LaunchOutputs) {
        self.messages.extend(other.messages);
        self.written_classes.extend(other.written_classes);
        self.compiled_sources.extend(other.compiled_sources);
        self.failure = joined_failure(self.failure.take(), other.failure);
    }
}

#[derive(Debug)]
pub enum Built {
    Done(LaunchOutputs),
    /// The service doesn't build this module (and why); the caller builds it with Maven.
    Unsupported(String),
}

/// The class files a build wrote and the sources it compiled.
#[derive(Default)]
struct Compiled {
    classes: Vec<PathBuf>,
    sources: BTreeSet<PathBuf>,
}

/// What [`JavaBuild::build_each`] did.
#[derive(Debug, Default)]
pub struct EachBuilt {
    pub outputs: LaunchOutputs,
    /// The builds their build tool has to run, by [`BuildStep::java_build`]'s key.
    pub left: HashSet<String>,
    /// Those of `left` that failed halfway: classes of any of their modules may be gone.
    pub broken: HashSet<String>,
    /// Why it ended before the last one; the outputs are of those before.
    pub stopped: Option<IdeError>,
}

/// `(length, mtime in ns)` of a file.
type FileStamp = (u64, u128);

/// The builds of [`JavaBuild::build_each`], by key.
#[derive(Default)]
struct Each {
    undecided: HashSet<String>,
    built: HashSet<String>,
    left: HashSet<String>,
    broken: HashSet<String>,
    outputs: LaunchOutputs,
}

impl Each {
    fn leave(&mut self, top: Reactor, reason: &str, on_event: &(dyn Fn(BuildEvent) + Sync)) {
        let dir = if top.rel_dir().is_empty() { "." } else { top.rel_dir() };
        tracing::info!(dir, reason, "Building with the build tool");
        on_event(BuildEvent::Output {
            text: format!("The IDE's Java build can't build {dir}, so {} does: {reason}\n", top.name()),
            stderr: false,
        });
        self.undecided.remove(&top.key());
        self.left.insert(top.key());
    }
}

/// The stamps and content fingerprints of a set's library or processor files.
type ContentStamps = (Vec<(PathBuf, Option<FileStamp>)>, BTreeMap<PathBuf, u64>);

/// The previous stamp list and content fingerprints recorded for a set.
type PreviousContentStamps<'a> = (&'a [(PathBuf, Option<FileStamp>)], &'a BTreeMap<PathBuf, u64>);

/// Memoized content fingerprint key: `(path, size, mtime in ns)`.
type FingerprintKey = (PathBuf, u64, u128);

/// Process-wide memo of content fingerprints, keyed by [`FingerprintKey`].
type FingerprintMemo = Mutex<HashMap<FingerprintKey, u64>>;

/// `(length, mtime in ns)` of a file; `None` for a folder or a missing file.
fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
    let mtime = meta.modified().ok()?.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    Some((meta.len(), mtime))
}

/// The stamps of `paths` for the set's stamp, with their content fingerprints. A file rewritten
/// with the same bytes (a build tool re-resolving a dependency, `purge-local-repository`) keeps
/// the stamp the previous state recorded, so it does not invalidate the compilation.
fn content_stamps<'a>(
    paths: impl IntoIterator<Item = &'a PathBuf>,
    previous: Option<PreviousContentStamps<'_>>,
) -> ContentStamps {
    let mut stamps = Vec::new();
    let mut contents = BTreeMap::new();
    for path in paths {
        let stamp = file_stamp(path);
        let old = previous.and_then(|(stamps, contents)| {
            let recorded = stamps.iter().find(|(p, _)| p == path).and_then(|(_, s)| *s)?;
            Some((recorded, contents.get(path).copied()))
        });
        let entry = match (stamp, old) {
            (Some(stamp), Some((recorded, Some(hash)))) if stamp != recorded => match content_fingerprint(path) {
                Some(now) if now == hash => Some((recorded, hash)),
                Some(now) => Some((stamp, now)),
                None => None,
            },
            (Some(_), Some((recorded, Some(hash)))) => Some((recorded, hash)),
            (Some(stamp), _) => content_fingerprint(path).map(|hash| (stamp, hash)),
            (None, _) => None,
        };
        match entry {
            Some((stamp, hash)) => {
                contents.insert(path.clone(), hash);
                stamps.push((path.clone(), Some(stamp)));
            }
            None => stamps.push((path.clone(), None)),
        }
    }
    (stamps, contents)
}

/// Content fingerprint of a library or processor file. Memoized by `(path, size, mtime)`: several
/// source sets share the same jars, and a build only hashes the ones it has not seen at that
/// timestamp before.
fn content_fingerprint(path: &Path) -> Option<u64> {
    static MEMO: std::sync::LazyLock<FingerprintMemo> = std::sync::LazyLock::new(Default::default);
    let meta = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
    let mtime = meta.modified().ok()?.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let key = (path.to_path_buf(), meta.len(), mtime);
    if let Ok(memo) = MEMO.lock()
        && let Some(hash) = memo.get(&key)
    {
        return Some(*hash);
    }
    let mut hasher = blake3::Hasher::new();
    let hash = hasher.update_reader(std::fs::File::open(path).ok()?).ok()?.finalize();
    let hash = u64::from_le_bytes(hash.as_bytes()[..8].try_into().ok()?);
    if let Ok(mut memo) = MEMO.lock() {
        if memo.len() > 8192 {
            memo.clear();
        }
        memo.insert(key, hash);
    }
    Some(hash)
}

fn now_generation() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(1, |d| d.as_nanos() as u64)
}

/// Matches Ant-style patterns (`**/*.java`, `com/acme/**`) against a `/`-separated path.
fn ant_match(pattern: &str, path: &str) -> bool {
    fn segments(p: &[&str], s: &[&str]) -> bool {
        match p.first() {
            None => s.is_empty(),
            Some(&"**") => (0..=s.len()).any(|i| segments(&p[1..], &s[i..])),
            Some(seg) => !s.is_empty() && glob(seg, s[0]) && segments(&p[1..], &s[1..]),
        }
    }
    fn glob(p: &str, s: &str) -> bool {
        let (p, s): (Vec<char>, Vec<char>) = (p.chars().collect(), s.chars().collect());
        let (mut pi, mut si, mut star, mut mark) = (0, 0, None, 0);
        while si < s.len() {
            if pi < p.len() && (p[pi] == '?' || p[pi] == s[si]) {
                pi += 1;
                si += 1;
            } else if pi < p.len() && p[pi] == '*' {
                star = Some(pi);
                mark = si;
                pi += 1;
            } else if let Some(st) = star {
                pi = st + 1;
                mark += 1;
                si = mark;
            } else {
                return false;
            }
        }
        while pi < p.len() && p[pi] == '*' {
            pi += 1;
        }
        pi == p.len()
    }
    let pattern = pattern.replace('\\', "/");
    let pattern = if pattern.ends_with('/') { format!("{pattern}**") } else { pattern };
    let p: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let s: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    segments(&p, &s)
}

/// The `.java` files of a source set, filtered by the compiler's includes and excludes. A file
/// reached through several links is listed once: javac 8 fails on a class named twice, and newer
/// ones record a single source for it, whose removal would leave the other spelling uncompiled.
/// Deduplication runs after includes/excludes so an excluded alias cannot hide a valid path, and
/// prefers a path that passes through no symlink over a linked one.
pub fn java_sources(set: &SourceSet, cancel: &CancellationToken) -> IdeResult<Vec<PathBuf>> {
    let config = set.compiler.as_ref();
    let includes = config.map(|c| c.includes.as_slice()).unwrap_or_default();
    let excludes = config.map(|c| c.excludes.as_slice()).unwrap_or_default();
    let mut kept: HashMap<PathBuf, (PathBuf, bool)> = HashMap::new();
    for root in &set.source_roots {
        if model::is_processor_output(set, root) || !root.is_dir() {
            continue;
        }
        walk_files(root, cancel, &mut |path, canonical, via_link| {
            if path.extension().is_none_or(|e| e != "java") {
                return;
            }
            let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let included = includes.is_empty() || includes.iter().any(|p| ant_match(p, &rel));
            if !included || excludes.iter().any(|p| ant_match(p, &rel)) {
                return;
            }
            match kept.entry(canonical) {
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert((path, via_link));
                }
                std::collections::hash_map::Entry::Occupied(mut slot) => {
                    if slot.get().1 && !via_link {
                        slot.insert((path, false));
                    }
                }
            }
        })?;
    }
    let mut out: Vec<PathBuf> = kept.into_values().map(|(path, _)| path).collect();
    out.sort();
    Ok(out)
}

/// Reports the files under `root` with their canonical paths and whether the path passed through
/// any symlink, following links to folders: a module can link a shared source folder into its own,
/// and Maven's resources plugin copies through such links too. Files keep the spelling under
/// `root`, so javac's messages and the debugger name the path the user opened. Only links back to
/// an ancestor on the current descent path (cycles) are skipped. Each folder is read in full
/// before its subfolders, so a deep tree holds one open directory at a time; real entries come
/// before links, by name, so the walk order does not depend on the file system's order.
fn walk_files(root: &Path, cancel: &CancellationToken, found: &mut dyn FnMut(PathBuf, PathBuf, bool)) -> IdeResult<()> {
    type DirEntry = (bool, std::ffi::OsString, PathBuf, bool);
    struct Frame {
        canonical: std::rc::Rc<PathBuf>,
        via_link: bool,
        entries: std::vec::IntoIter<DirEntry>,
    }

    fn read_sorted_entries(dir: &Path, cancel: &CancellationToken) -> IdeResult<Option<std::vec::IntoIter<DirEntry>>> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let Ok(read) = std::fs::read_dir(dir) else { return Ok(None) };
        let mut entries: Vec<DirEntry> = read
            .flatten()
            .filter_map(|e| {
                let kind = e.file_type().ok()?;
                Some((kind.is_symlink(), e.file_name(), e.path(), kind.is_dir()))
            })
            .collect();
        entries.sort();
        Ok(Some(entries.into_iter()))
    }

    let Ok(canonical) = ide_core::canonicalize(root) else { return Ok(()) };
    let via_link = std::fs::symlink_metadata(root).is_ok_and(|m| m.file_type().is_symlink());
    let Some(entries) = read_sorted_entries(root, cancel)? else { return Ok(()) };

    let root_canonical = std::rc::Rc::new(canonical);
    let mut ancestors: HashSet<std::rc::Rc<PathBuf>> = HashSet::from([std::rc::Rc::clone(&root_canonical)]);
    let mut stack = vec![Frame { canonical: root_canonical, via_link, entries }];

    while let Some(frame) = stack.last_mut() {
        let Some((linked, name, path, is_dir)) = frame.entries.next() else {
            let done = stack.pop().expect("top frame");
            ancestors.remove(&done.canonical);
            continue;
        };
        let (is_dir, real) = if linked {
            let (Ok(meta), Ok(target)) = (std::fs::metadata(&path), ide_core::canonicalize(&path)) else { continue };
            (meta.is_dir(), target)
        } else {
            (is_dir, frame.canonical.join(&name))
        };
        let entry_via_link = frame.via_link || linked;
        if !is_dir {
            found(path, real, entry_via_link);
        } else if !ancestors.contains(&real)
            && let Some(children) = read_sorted_entries(&path, cancel)?
        {
            let real = std::rc::Rc::new(real);
            ancestors.insert(std::rc::Rc::clone(&real));
            stack.push(Frame { canonical: real, via_link: entry_via_link, entries: children });
        }
    }
    Ok(())
}

/// A javac debug-info option (`-g`, `-g:none`, `-g:lines,vars`). The IDE's build always
/// compiles with `-g`: breakpoints need line numbers and local variables, whatever
/// maven-compiler-plugin's `<debug>` / `<debuglevel>` ask of Maven's own build (#7786).
fn is_debug_option(arg: &str) -> bool {
    arg == "-g" || arg.starts_with("-g:")
}

/// A javac launcher option (`-J-Xmx2g`, `-J-Duser.language=en_us`): the `javac` executable
/// consumes it before the compiler sees the option, and the in-process compiler rejects it as
/// an invalid flag. Maven drops it when it doesn't fork, so a POM with one still builds (#9560).
fn is_launcher_option(arg: &str) -> bool {
    arg.starts_with("-J")
}

/// The JDK feature version of `release` / `source` (`1.8` → 8).
fn feature(version: &str) -> Option<u32> {
    let v = version.trim();
    v.strip_prefix("1.").unwrap_or(v).split('.').next()?.parse().ok()
}

/// javac options for a source set, as maven-compiler-plugin builds them, except for the
/// annotation processors' output, which goes to `generated` in the IDE's outputs.
fn javac_options(
    set: &SourceSet,
    classpath: &[PathBuf],
    generated: &Path,
    jdk_major: Option<u32>,
    fallback_encoding: Option<&str>,
) -> Vec<String> {
    let c = set.compiler.clone().unwrap_or_default();
    let mut args: Vec<String> = vec!["-d".into(), set.output.to_string_lossy().into_owned()];
    let separator = if cfg!(windows) { ";" } else { ":" };
    args.push("-classpath".into());
    args.push(
        std::iter::once(set.output.to_string_lossy().into_owned())
            .chain(classpath.iter().filter(|p| **p != set.output).map(|p| p.to_string_lossy().into_owned()))
            .collect::<Vec<_>>()
            .join(separator),
    );
    // Sources outside the compiled set (another root's classes) are found as classes only.
    args.extend(["-sourcepath".into(), String::new()]);
    args.extend(["-s".into(), generated.to_string_lossy().into_owned()]);
    if let Some(path) = c.processor_path.as_ref().filter(|p| !p.is_empty()) {
        args.push("-processorpath".into());
        args.push(path.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>().join(separator));
    }
    if let Some(processors) = c.annotation_processors.as_ref().filter(|p| !p.is_empty()) {
        args.push("-processor".into());
        args.push(processors.join(","));
    }
    if let Some(proc) = c.proc.as_deref().filter(|p| !p.is_empty()) {
        args.push(format!("-proc:{proc}"));
    } else if jdk_major.is_some_and(|m| m >= 23) && c.processor_path.as_ref().is_none_or(|path| !path.is_empty()) {
        args.push("-proc:full".into());
    }
    args.push("-g".into());
    if c.parameters == Some(true) {
        args.push("-parameters".into());
    }
    if c.enable_preview == Some(true) {
        args.push("--enable-preview".into());
    }
    if c.show_warnings == Some(false) {
        args.push("-nowarn".into());
    }
    if c.show_deprecation == Some(true) {
        args.push("-deprecation".into());
    }
    if let Some(encoding) = c.encoding.as_deref().map(str::trim).filter(|e| !e.is_empty()) {
        args.extend(["-encoding".into(), encoding.to_owned()]);
    }
    let modern = jdk_major.is_none_or(|m| m >= 9);
    match c.release.as_deref().filter(|r| !r.trim().is_empty()) {
        Some(release) if modern => args.extend(["--release".into(), release.trim().to_owned()]),
        _ => {
            if let Some(source) = c.source.as_deref().filter(|s| !s.is_empty()) {
                args.extend(["-source".into(), source.to_owned()]);
            }
            if let Some(target) = c.target.as_deref().filter(|s| !s.is_empty()) {
                args.extend(["-target".into(), target.to_owned()]);
            }
        }
    }
    for (key, value) in &c.compiler_arguments {
        let key = if key.starts_with('-') { key.clone() } else { format!("-{key}") };
        if is_debug_option(&key) || is_launcher_option(&key) {
            continue;
        }
        match value.as_ref().filter(|v| !v.is_empty()) {
            // javac's -A option is adjacent: `-Akey=value` has to be one argument (#10063).
            Some(value) if key.starts_with("-A") => args.push(format!("{key}={value}")),
            Some(value) => {
                args.push(key);
                args.push(value.clone());
            }
            None => args.push(key),
        }
    }
    if let Some(argument) = &c.compiler_argument {
        args.extend(
            argument.split_whitespace().filter(|a| !is_debug_option(a) && !is_launcher_option(a)).map(str::to_owned),
        );
    }
    args.extend(
        c.compiler_args.iter().filter(|a| !a.is_empty() && !is_debug_option(a) && !is_launcher_option(a)).cloned(),
    );
    // Resources can register a processor before its class exists. Keep the output on the
    // compile classpath, but limit implicit processor discovery to dependencies in that case.
    if !args.iter().any(|arg| {
        matches!(
            arg.split('=').next().unwrap_or_default(),
            "-processorpath" | "--processor-path" | "--processor-module-path" | "-processor" | "-proc:none"
        )
    }) && set.output.join("META-INF/services/javax.annotation.processing.Processor").is_file()
    {
        let dependencies = classpath.iter().filter(|p| **p != set.output).map(|p| p.to_string_lossy());
        args.extend(["-processorpath".into(), dependencies.collect::<Vec<_>>().join(separator)]);
    }
    if explicit_encoding_arg(&args).is_none()
        && let Some(encoding) = fallback_encoding.map(str::trim).filter(|e| !e.is_empty())
    {
        args.extend(["-encoding".into(), encoding.to_owned()]);
    }
    args
}

/// The last `-encoding <charset>` option in `args`, if any.
fn explicit_encoding_arg(args: &[String]) -> Option<&str> {
    args.windows(2)
        .rev()
        .find_map(|pair| (pair[0] == "-encoding").then(|| pair[1].trim()).filter(|enc| !enc.is_empty()))
}

/// The source javac must compile for `source`: itself when it is a source of the set, or the
/// Outputs whose processor reads its previous version back and keeps the entries of sources the
/// compilation doesn't include, so an incremental compilation updates them correctly. Spring
/// Boot's configuration processor does this for its metadata (`MetadataStore` reads the file from
/// the class output; `MetadataCollector` keeps the items of types that weren't recompiled).
fn merges_previous_output(path: &Path) -> bool {
    path.ends_with("META-INF/spring-configuration-metadata.json")
}

/// The sources of a set that may use one of `names` (constants, classes), themselves or in a source
/// generated from them. One that can't be read counts.
fn name_users(
    names: &BTreeSet<String>,
    origins: &BTreeMap<PathBuf, PathBuf>,
    sources: &BTreeMap<PathBuf, FileStamp>,
) -> BTreeSet<PathBuf> {
    use rayon::prelude::*;
    if names.is_empty() {
        return BTreeSet::new();
    }
    let files: Vec<&PathBuf> = sources.keys().chain(origins.keys()).collect();
    files
        .into_par_iter()
        .filter(|file| std::fs::read(file).map_or(true, |text| incremental::mentions(&text, names)))
        .filter_map(|file| compile_source(file.clone(), origins, sources))
        .collect()
}

/// source javac named as the origin of a generated source, following chained processors.
fn compile_source(
    source: PathBuf,
    origins: &BTreeMap<PathBuf, PathBuf>,
    sources: &BTreeMap<PathBuf, FileStamp>,
) -> Option<PathBuf> {
    let mut source = source;
    for _ in 0..8 {
        if sources.contains_key(&source) {
            return Some(source);
        }
        source = origins.get(&source)?.clone();
    }
    None
}

/// The real source `generated` traces back to through `origins`; `None` when javac named no
/// origin for it (a processor that aggregates, or a JDK that reports no originating file).
fn resolve_generated(
    generated: &Path,
    origins: &BTreeMap<PathBuf, PathBuf>,
    own_real: &dyn Fn(&Path) -> Option<PathBuf>,
) -> Option<PathBuf> {
    let mut at = generated.to_path_buf();
    for _ in 0..8 {
        if let Some(real) = own_real(&at) {
            return Some(real);
        }
        at = origins.get(&at)?.clone();
    }
    None
}

/// `.mvn/jvm.config` of the reactor: the options Maven's JVM (and so its in-process javac) runs with.
fn jvm_config(top: Reactor, top_dir: &Path) -> Vec<String> {
    if matches!(top, Reactor::Gradle(_)) {
        return Vec::new();
    }
    let Ok(text) = std::fs::read_to_string(top_dir.join(".mvn/jvm.config")) else { return Vec::new() };
    text.lines()
        .filter(|l| !l.trim_start().starts_with('#'))
        .flat_map(str::split_whitespace)
        .map(|a| a.replace("${MAVEN_PROJECTBASEDIR}", &top_dir.to_string_lossy()))
        .collect()
}

fn jdk_major(home: &Path) -> Option<u32> {
    let release = std::fs::read_to_string(home.join("release")).ok()?;
    let value = release.lines().find_map(|l| l.trim().strip_prefix("JAVA_VERSION="))?;
    feature(value.trim().trim_matches(['"', '\'']))
}

fn message_text(m: &BuildMessage) -> String {
    let severity = match m.severity {
        Severity::Error => "error",
        Severity::Warning => "warning",
        _ => "note",
    };
    match (&m.path, m.range) {
        (Some(p), Some(r)) => {
            format!("{}:{}:{}: {severity}: {}\n", p.display(), r.start.line + 1, r.start.col + 1, m.text)
        }
        (Some(p), None) => format!("{}: {severity}: {}\n", p.display(), m.text),
        _ => format!("{severity}: {}\n", m.text),
    }
}

fn diagnostic(reply: &Reply) -> Option<BuildMessage> {
    let Reply::Diagnostic { severity, path, line, column, end_line, end_column, code, message } = reply else {
        return None;
    };
    let severity = match severity.as_str() {
        "error" => Severity::Error,
        "warning" => Severity::Warning,
        _ => Severity::Info,
    };
    let range = line.map(|line| {
        let start = Pos::new(line.saturating_sub(1), column.unwrap_or(0));
        let end = match (end_line, end_column) {
            (Some(l), Some(c)) if *l >= line => Pos::new(l - 1, *c),
            _ => start,
        };
        Range::new(start, end)
    });
    Some(BuildMessage {
        severity,
        text: message.clone(),
        path: path.clone().map(Into::into),
        range,
        code: code.clone(),
    })
}

/// What a build compiles.
#[derive(Clone, Copy, Debug)]
pub enum Target<'p> {
    /// What the launch of the module at this folder runs: its main (or test) classes and the
    /// reactor projects they depend on.
    Launch { module: &'p Path, test: bool, include_provided: bool },
    /// Build Module: the main and test classes of the module holding this file or folder, and
    /// the reactor projects they depend on.
    Module(&'p Path),
    /// Build Project: every module of every linked reactor.
    Project,
    /// Recompile: this source, even unchanged, and what its changes reach.
    File(&'p Path),
}

fn module_reactor<'a>(root: &Path, model: &'a BuildModel, module: &Path) -> Option<Reactor<'a>> {
    let rel = module.strip_prefix(root).unwrap_or(module).to_string_lossy().replace('\\', "/");
    if let Some(m) = &model.maven
        && let Some(top) = maven_reactor_dir(m, &rel)
    {
        return Some(Reactor::Maven(top));
    }
    model.gradle_for_module(root, module).map(Reactor::Gradle)
}

/// The module's production output in the IDE build, separate from dependency and test outputs.
pub fn recorded_main_output(root: &Path, cache: &Path, model: &BuildModel, module: &Path) -> Option<PathBuf> {
    let top = module_reactor(root, model, module)?;
    let dir = model::reactor_dir(cache, &top.key());
    let reactor = model::read_model(&dir.join("model.json")).ok()?;
    let project = reactor.projects.into_iter().find(|p| p.dir == module)?;
    Some(project.main.output)
}

/// The Maven reactor or Gradle build of the module holding `path`, and the module's folder.
fn reactor_at<'a>(root: &Path, model: &'a BuildModel, path: &Path) -> Option<(Reactor<'a>, PathBuf)> {
    // The deepest project folder holding it, of either build tool.
    let maven = model.maven.iter().flat_map(|m| m.projects.iter().map(|p| subdir(root, &p.dir)));
    let gradle = model.gradle.iter().flat_map(|g| g.projects.iter().map(|p| subdir(root, &p.dir)));
    let dir = maven.chain(gradle).filter(|dir| path.starts_with(dir)).max_by_key(|dir| dir.components().count())?;
    Some((module_reactor(root, model, &dir)?, dir))
}

/// The key ([`BuildStep::java_build`]) of the Maven or Gradle build of the module holding `path`.
pub fn build_key(root: &Path, model: &BuildModel, path: &Path) -> Option<String> {
    reactor_at(root, model, path).map(|(top, _)| top.key())
}

/// The key of a Gradle build.
pub(crate) fn gradle_key(g: &crate::GradleModel) -> String {
    Reactor::Gradle(g).key()
}

impl JavaBuild<'_> {
    /// Builds what the launch of `module` runs (its main or test classes and the reactor
    /// projects they depend on) and returns the classpath to run it with.
    pub fn build_launch(
        &self,
        module: &Path,
        test: bool,
        kind: BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
    ) -> IdeResult<Built> {
        self.build(Target::Launch { module, test, include_provided: false }, kind, cancel, on_event)
    }

    fn reactor_and_module(&self, path: &Path) -> Option<(Reactor<'_>, PathBuf)> {
        reactor_at(self.root, self.model, path)
    }

    fn reactor_of(&self, module: &Path) -> Option<Reactor<'_>> {
        self.reactor_and_module(module).map(|(top, _)| top)
    }

    /// The classpath a launch of `module` runs with when it doesn't build (Before launch: no
    /// build): the outputs of the last build, `None` when the module was never built here.
    pub fn recorded_launch(&self, module: &Path, test: bool, include_provided: bool) -> Option<Vec<PathBuf>> {
        let top = self.reactor_of(module)?;
        let record = model::load_record(&model::reactor_dir(self.cache, &top.key()))?;
        let project = record.model.projects.iter().find(|p| p.dir == module)?;
        let paths = class_paths(project, test, include_provided);
        paths.first().is_some_and(|p| p.exists()).then_some(paths)
    }

    /// The source set of `module`'s main code (and of its tests) as the last build recorded them,
    /// `None` when it was never built here.
    pub fn recorded_source_sets(&self, module: &Path, test: bool) -> Option<Vec<SourceSet>> {
        let top = self.reactor_of(module)?;
        let record = model::load_record(&model::reactor_dir(self.cache, &top.key()))?;
        let project = record.model.projects.into_iter().find(|p| p.dir == module)?;
        Some(if test { vec![project.main, project.test] } else { vec![project.main] })
    }

    /// Builds `target`. A launch gets the classpath to run with; the others an empty one.
    pub fn build(
        &self,
        target: Target,
        kind: BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
    ) -> IdeResult<Built> {
        self.locked(cancel, on_event, || self.build_in(target, kind, cancel, on_event, &mut Nesting::default()))
    }

    /// Build Project of the builds in `keys` ([`BuildStep::java_build`]) while their build tools run
    /// the others: one the IDE can't build is left to its tool without the rest. Stops at the first
    /// that fails.
    pub fn build_each(
        &self,
        keys: HashSet<String>,
        kind: BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
    ) -> IdeResult<EachBuilt> {
        self.locked(cancel, on_event, || {
            let nested = |event: BuildEvent| {
                if !matches!(event, BuildEvent::Started { .. }) {
                    on_event(event);
                }
            };
            let mut nest = Nesting::default();
            let mut tops = self.project_reactors(&mut nest);
            tops.retain(|top| keys.contains(&top.key()));
            let mut each = Each { undecided: keys, ..Default::default() };
            // Before the first of them touches any output: one build can write another's.
            for top in tops.iter().filter(|top| matches!(top, Reactor::Maven(_))) {
                if let Err(e) = crate::compile::forget_maven_build(self.cache, &top.key()) {
                    each.leave(*top, &e.message, &nested);
                }
            }
            nest.each = Some(each);
            let mut stopped = None;
            for top in tops {
                stopped = self.build_whole(top, kind, cancel, &nested, &mut nest).err();
                if stopped.is_some() {
                    break;
                }
                if nest.each.as_ref().is_some_and(|each| each.outputs.failure.is_some()) {
                    break;
                }
            }
            let Each { outputs, left, broken, .. } = nest.each.take().unwrap_or_default();
            Ok(EachBuilt { outputs, left, broken, stopped })
        })
    }

    /// Builds one of the builds of [`Self::build_each`], or leaves it to its build tool, once.
    fn build_whole(
        &self,
        top: Reactor,
        kind: BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        nest: &mut Nesting,
    ) -> IdeResult<()> {
        let key = top.key();
        if !nest.each.as_mut().is_some_and(|each| each.undecided.remove(&key)) {
            return Ok(());
        }
        let waiting = nest.only.replace(key.clone());
        let built = self.build_in(Target::Project, kind, cancel, on_event, nest);
        nest.only = waiting;
        let each = nest.each.get_or_insert_default();
        match built {
            Ok(Built::Done(outputs)) => {
                each.built.insert(key);
                each.outputs.class_paths.extend_from_slice(&outputs.class_paths);
                each.outputs.add(outputs);
            }
            Ok(Built::Unsupported(reason)) => each.leave(top, &reason, on_event),
            Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
            Err(e) => {
                each.leave(top, &e.message, on_event);
                each.broken.insert(key);
            }
        }
        Ok(())
    }

    /// Every linked reactor and Gradle build. A reactor rebuilt after one that uses it would make
    /// that one compile again, so what others use comes first.
    fn project_reactors(&self, nest: &mut Nesting) -> Vec<Reactor<'_>> {
        let maven = self.model.maven.iter().flat_map(|m| m.projects.iter().filter(|p| !p.aggregated));
        let tops = maven.map(Reactor::Maven).chain(self.model.gradle.iter().map(Reactor::Gradle)).collect();
        self.order_maven_reactors_deps_first(tops, nest)
    }

    /// Runs `build` holding what keeps other builds of the workspace off its outputs.
    fn locked<R>(
        &self,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        build: impl FnOnce() -> IdeResult<R>,
    ) -> IdeResult<R> {
        // Recursive builds can take reactor locks in either order. Enter a linked workspace
        // once at the outer build so concurrent launches cannot hold opposing reactor locks.
        let workspace = self
            .model
            .maven
            .as_ref()
            .filter(|m| {
                let mut reactors = m.projects.iter().filter(|p| !p.aggregated);
                reactors.next().is_some() && (reactors.next().is_some() || !self.model.gradle.is_empty())
            })
            .map(|_| self.service.lock(self.cache));
        let outputs = crate::compile::maven_outputs(self.root);
        let _outputs = crate::compile::acquire_turn(
            || outputs.try_read(),
            cancel,
            || {
                on_event(BuildEvent::Progress { message: crate::compile::WAITING.into(), fraction: None });
            },
        )?;
        let _workspace = if let Some(workspace) = &workspace {
            Some(loop {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                match workspace.try_lock() {
                    Ok(guard) => break guard,
                    Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(10)),
                    Err(TryLockError::Poisoned(_)) => {
                        return Err(IdeError::internal("Java workspace build lock was poisoned"));
                    }
                }
            })
        } else {
            None
        };
        build()
    }

    /// [`Self::build`] from inside the builds of the reactors in `nest.building`, which wait for
    /// this one.
    fn build_in(
        &self,
        target: Target,
        kind: BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        nest: &mut Nesting,
    ) -> IdeResult<Built> {
        let rel = |path: &Path| path.strip_prefix(self.root).unwrap_or(path).to_string_lossy().replace('\\', "/");
        let (tops, title) = match target {
            Target::Project => {
                let mut tops = self.project_reactors(nest);
                if let Some(only) = &nest.only {
                    tops.retain(|top| top.key() == *only);
                }
                let name = self.root.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
                (tops, format!("Build '{name}'"))
            }
            Target::Launch { module, .. } | Target::Module(module) | Target::File(module) => {
                let Some((top, dir)) = self.reactor_and_module(module) else {
                    return Ok(Built::Unsupported("the file belongs to no Maven or Gradle module".into()));
                };
                let name = match target {
                    Target::File(file) => file.file_name(),
                    _ => dir.file_name(),
                }
                .map_or_else(|| rel(&dir), |n| n.to_string_lossy().into_owned());
                (vec![top], format!("Build '{name}'"))
            }
        };
        if tops.is_empty() {
            return Ok(Built::Unsupported("no Maven or Gradle build".into()));
        }
        on_event(BuildEvent::Started { system: BuildSystem::Javac, title });
        // Nested Maven and Gradle runs report into the same build.
        let nested = |event: BuildEvent| {
            if !matches!(event, BuildEvent::Started { .. }) {
                on_event(event);
            }
        };
        let mut messages = Vec::new();
        let mut class_path = Vec::new();
        let mut compiled = Compiled::default();
        let mut upstream_failure = None;
        let info = |text: String| BuildMessage { severity: Severity::Info, text, path: None, range: None, code: None };
        for top in tops {
            // Only the other reactors `top` may depend on are prepared first: this one resolves
            // their linked projects from what their prepare runs gave (#9365), without touching
            // unrelated sibling reactors in the workspace.
            // The reactors whose prepare run failed, with why. The ones waiting for this build were
            // prepared before it, and are offered as they were.
            let mut skip: HashMap<String, String> = HashMap::new();
            let dir = model::reactor_dir(self.cache, &top.key());
            let lock = self.service.lock(&dir);
            let (reactor_model, linked, kept, _guard) = loop {
                if matches!(top, Reactor::Maven(_)) {
                    // A reactor prepared before a linked project it uses was offered is prepared
                    // again, until what this one is offered (and the discovered dependency graph)
                    // stops changing.
                    let mut offered: Option<Vec<WorkspaceOffer>> = None;
                    let mut passes = 0usize;
                    loop {
                        let others =
                            self.order_maven_reactors_deps_first(self.relevant_maven_reactors(top, nest), nest);
                        if others.is_empty() {
                            break;
                        }
                        let mut discovered_in_others = false;
                        for other in &others {
                            // One that failed is tried again: what it was offered changed.
                            if nest.building.contains(&other.key()) {
                                continue;
                            }
                            let (workspace, _) = self.linked_workspace(*other, &skip, nest);
                            let other_dir = model::reactor_dir(self.cache, &other.key());
                            let lock = self.service.lock(&other_dir);
                            let _guard = lock.lock().unwrap();
                            let (prepared, fresh) = self.prepared_cached(
                                *other,
                                &other_dir,
                                BuildKind::Build,
                                cancel,
                                &nested,
                                &workspace,
                                None,
                                nest,
                            )?;
                            match prepared {
                                Some(prepared) => {
                                    skip.remove(&other.key());
                                    if fresh && self.discover_workspace_reactors(*other, &prepared, nest) {
                                        discovered_in_others = true;
                                    }
                                    nest.models.insert(other.key(), prepared);
                                }
                                None => {
                                    nest.models.remove(&other.key());
                                    skip.insert(other.key(), "the IDE could not prepare its build".to_owned());
                                }
                            }
                        }
                        let (now_linked, _) = self.linked_workspace(top, &skip, nest);
                        let now = workspace_offer(&now_linked, &nest.model_gen);
                        passes += 1;
                        if !discovered_in_others && (offered.as_ref() == Some(&now) || passes >= others.len() + 2) {
                            break;
                        }
                        offered = Some(now);
                    }
                }
                let (linked, kept) = self.linked_workspace(top, &skip, nest);
                let guard = lock.lock().unwrap();
                let (Some(reactor_model), fresh) =
                    self.prepared_cached(top, &dir, kind, cancel, &nested, &linked, Some(target), nest)?
                else {
                    // The build tool's own build reports why (a build script error, a version the
                    // extension doesn't load in).
                    let error = nest.prepare_errors.get(&top.key()).map(|e| format!(": {e}")).unwrap_or_default();
                    return Ok(Built::Unsupported(format!("{} could not prepare the build{error}", top.name())));
                };
                // If `top` resolved an installed jar of another workspace reactor that was not
                // statically referenced (e.g. transitively through an external library), prepare
                // that reactor and re-prepare `top` with it offered.
                if fresh && self.discover_workspace_reactors(top, &reactor_model, nest) {
                    drop(guard);
                    continue;
                }
                break (reactor_model, linked, kept, guard);
            };
            nest.models.insert(top.key(), reactor_model.clone());
            let mut force = BTreeSet::new();
            if let Target::File(file) = target {
                force.insert(file.to_path_buf());
            }
            let projects = match select(target, &reactor_model) {
                Ok((projects, launch)) => {
                    class_path.extend(launch);
                    projects
                }
                Err(reason) => return Ok(Built::Unsupported(reason)),
            };
            if projects.is_empty() && nest.each.is_some() && matches!(top, Reactor::Gradle(_)) {
                return Ok(Built::Unsupported("it has no Java projects".into()));
            }
            for project in self.workspace_artifacts(top, &projects) {
                let module = subdir(self.root, &project.dir);
                let name = module.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
                let reason = match top {
                    Reactor::Gradle(_) => Some("Gradle resolves it from the local repository".to_owned()),
                    Reactor::Maven(_) => kept.get(&module).cloned(),
                };
                if let Some(reason) = reason {
                    let message = info(format!("{name} runs from its installed jar: {reason}"));
                    on_event(BuildEvent::Output { text: message_text(&message), stderr: false });
                    on_event(BuildEvent::Message { message: message.clone() });
                    messages.push(message);
                }
            }
            // The linked projects the selection resolved to their outputs (on the classpaths or
            // the processor path) are built first.
            let mut wanted: Vec<(&Linked, bool)> = Vec::new();
            for (project, test) in &projects {
                let set = project.set(*test);
                let processors = set.compiler.iter().flat_map(|c| c.processor_path.iter().flatten());
                for entry in set.classpath.iter().chain(&set.runtime_classpath).chain(processors) {
                    for l in &linked {
                        for (output, tests) in [(Some(&l.main), false), (l.test.as_ref(), true)] {
                            if output == Some(entry) && !wanted.contains(&(l, tests)) {
                                wanted.push((l, tests));
                            }
                        }
                    }
                }
            }
            let mut upstream: Vec<(PathBuf, PathBuf)> = Vec::new();
            for (l, tests) in wanted {
                let name = l.module.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
                // Built once per operation: a chain of linked projects would build its tail again
                // from every project above it. Its failure was reported where it was built.
                if nest.building.contains(&l.reactor) {
                    // Its build waits for this one: the projects depend on each other. What is built
                    // now may have to be built again once that one is.
                    nest.cyclic = true;
                    let message = info(format!("{name} runs from its last build: its build depends on this one"));
                    on_event(BuildEvent::Output { text: message_text(&message), stderr: false });
                    on_event(BuildEvent::Message { message: message.clone() });
                    messages.push(message);
                } else if nest.each.is_some() {
                    // All of its reactor first: whether the IDE builds that decides whose outputs these are.
                    let mut maven = self.model.maven.iter().flat_map(|m| &m.projects);
                    if let Some(other) = maven.find(|p| !p.aggregated && p.reactor_cache_key() == l.reactor) {
                        nest.building.push(top.key());
                        let built = self.build_whole(Reactor::Maven(other), kind, cancel, &nested, nest);
                        nest.building.pop();
                        built?;
                    }
                    let each = nest.each.get_or_insert_default();
                    if !each.built.contains(&l.reactor) {
                        return Ok(Built::Unsupported(format!("it uses {name}, which Maven builds")));
                    }
                    if each.outputs.failure.is_some() {
                        return Ok(Built::Done(LaunchOutputs { messages, ..Default::default() }));
                    }
                } else if nest.done.insert((l.module.clone(), tests)) {
                    // Build Project builds every reactor anyway: a rebuild cleans each one once.
                    let kind = if matches!(target, Target::Project) { BuildKind::Build } else { kind };
                    nest.building.push(top.key());
                    let built = self.build_in(
                        Target::Launch { module: &l.module, test: tests, include_provided: false },
                        kind,
                        cancel,
                        &nested,
                        nest,
                    );
                    nest.building.pop();
                    match built? {
                        Built::Done(outputs) => {
                            messages.extend(outputs.messages);
                            compiled.classes.extend(outputs.written_classes);
                            compiled.sources.extend(outputs.compiled_sources);
                            upstream_failure = joined_failure(upstream_failure, outputs.failure);
                        }
                        Built::Unsupported(reason) => {
                            let failure = format!("{name} could not be built: {reason}");
                            upstream_failure = joined_failure(upstream_failure, Some(failure));
                        }
                    }
                }
                let other_dir = model::reactor_dir(self.cache, &l.reactor);
                upstream.push((l.main.clone(), state_path_of(&other_dir, &l.key, false, "compile")));
                if let Some(test_output) = l.test.as_ref().filter(|_| tests) {
                    upstream.push((test_output.clone(), state_path_of(&other_dir, &l.key, true, "compile")));
                }
            }
            if let Some(reason) = unsupported(&projects, self.ignored_maven_compile_goals) {
                return Ok(Built::Unsupported(reason));
            }
            // The linked projects of one reactor share the projects they depend on.
            let mut projects = projects;
            projects.retain(|(project, test)| !nest.is_compiled(&top.key(), &reactor_model, &project.dir, *test, kind));
            if let Reactor::Maven(_) = top {
                // Before anything below writes or removes an output.
                let dirs: HashSet<&Path> = projects.iter().map(|(project, _)| project.dir.as_path()).collect();
                crate::compile::forget_maven_modules(self.cache, self.root, &top.key(), &dirs)?;
            }
            if kind == BuildKind::Rebuild {
                for (project, test) in &projects {
                    self.clean(top, &dir, project, *test)?;
                }
            }
            // `maven.test.skip` leaves the tests out of ordinary builds, as in Maven, but not out
            // of running one or recompiling it.
            if !matches!(target, Target::Launch { test: true, .. } | Target::File(_)) {
                projects.retain(|(project, test)| !(*test && project.skips_tests()));
            }
            if let Some(mut failure) = self.resources(top, &dir, &projects, cancel, &nested)? {
                failure.class_paths = class_path;
                failure.failure = joined_failure(upstream_failure, failure.failure);
                return Ok(Built::Done(failure));
            }
            let outputs: HashMap<PathBuf, PathBuf> = reactor_model
                .projects
                .iter()
                .flat_map(|p| {
                    [false, true].map(|test| (p.set(test).output.clone(), state_path(&dir, p, test, "compile")))
                })
                .chain(upstream)
                .collect();
            // This reactor's own errors: those of the builds above are in `upstream_failure`.
            let own_messages = messages.len();
            if self.compile_projects(
                top,
                &dir,
                &projects,
                &outputs,
                &force,
                cancel,
                on_event,
                &mut messages,
                &mut compiled,
            )? {
                let errors: Vec<String> = messages[own_messages..]
                    .iter()
                    .filter(|m| m.severity == Severity::Error)
                    .take(5)
                    .map(|m| message_text(m).trim_end().to_owned())
                    .collect();
                let failure = format!("Build failed:\n{}", errors.join("\n"));
                return Ok(Built::Done(LaunchOutputs {
                    class_paths: class_path,
                    failure: joined_failure(upstream_failure, Some(failure)),
                    messages,
                    written_classes: compiled.classes,
                    compiled_sources: compiled.sources,
                }));
            }
            if upstream_failure.is_none() {
                nest.record_compiled(top.key(), &reactor_model, &projects, kind);
            }
        }
        Ok(Built::Done(LaunchOutputs {
            class_paths: class_path,
            failure: upstream_failure,
            messages,
            written_classes: compiled.classes,
            compiled_sources: compiled.sources,
        }))
    }

    /// The linked Maven projects of other reactors that `projects` still use as installed jars (the
    /// local repository's `<group>/<artifact>/<version>/<artifact>-<version>.jar`).
    fn workspace_artifacts(&self, top: Reactor, projects: &[(&ProjectModel, bool)]) -> Vec<&maven::MavenProject> {
        let Some(m) = &self.model.maven else { return Vec::new() };
        let own = top.key();
        // The linked projects of other reactors by the file name their jar has.
        let mut by_jar: HashMap<String, Vec<&maven::MavenProject>> = HashMap::new();
        for p in &m.projects {
            if p.packaging != "pom" && maven_reactor_dir(m, &p.dir).is_some_and(|other| other.dir != own) {
                by_jar.entry(format!("{}-{}.jar", p.artifact_id, p.version)).or_default().push(p);
            }
        }
        let mut out: Vec<&maven::MavenProject> = Vec::new();
        for (project, test) in projects {
            let set = project.set(*test);
            let processors = set.compiler.iter().flat_map(|c| c.processor_path.iter().flatten());
            for entry in set.classpath.iter().chain(&set.runtime_classpath).chain(processors) {
                let Some(candidates) = entry.file_name().and_then(|n| n.to_str()).and_then(|n| by_jar.get(n)) else {
                    continue;
                };
                let found = candidates.iter().find(|p| {
                    entry.parent().is_some_and(|dir| {
                        dir.ends_with(
                            p.group_id
                                .split('.')
                                .chain([p.artifact_id.as_str(), p.version.as_str()])
                                .collect::<PathBuf>(),
                        )
                    })
                });
                if let Some(p) = found
                    && !out.iter().any(|o| std::ptr::eq(*o, *p))
                {
                    out.push(p);
                }
            }
        }
        out
    }

    /// The reactor's model prepared in this outer build, else its on-disk record (cached once per
    /// outer build).
    fn recorded_model(&self, key: &str, nest: &mut Nesting) -> Option<Arc<ReactorModel>> {
        if let Some(model) = nest.models.get(key) {
            return Some(model.clone());
        }
        nest.disk_models
            .entry(key.to_owned())
            .or_insert_with(|| model::load_record(&model::reactor_dir(self.cache, key)).map(|r| Arc::new(r.model)))
            .clone()
    }

    /// Seeds `nest.extra_reactors` for `reactor` with any other workspace reactors whose outputs
    /// appear in its previously recorded model (or whose installed jar appears after a fallback
    /// prepare), so dynamically discovered reactors survive across launches without invalidating
    /// the prepare cache.
    fn seed_extra_reactors(&self, reactor: Reactor, nest: &mut Nesting) {
        let key = reactor.key();
        if !nest.seeded.insert(key.clone()) {
            return;
        }
        let Some(m) = &self.model.maven else { return };
        let Some(recorded) = self.recorded_model(&key, nest) else { return };
        let other_dirs: HashMap<PathBuf, &str> = m
            .projects
            .iter()
            .filter(|p| !p.aggregated && p.dir != key)
            .map(|p| (model::reactor_dir(self.cache, &p.dir), p.dir.as_str()))
            .collect();
        if other_dirs.is_empty() {
            return;
        }
        // The linked projects its last prepare run was offered: their outputs, by reactor.
        let offered =
            std::fs::read_to_string(workspace_file(&model::reactor_dir(self.cache, &key))).unwrap_or_default();
        let mut linked: HashMap<&Path, &str> = HashMap::new();
        for line in offered.lines() {
            let mut columns = line.split('\t').skip(1);
            let reactor = columns.next().and_then(|pom| other_dirs.get(Path::new(pom).parent()?.parent()?));
            if let Some(reactor) = reactor {
                linked.extend(columns.filter(|output| !output.is_empty()).map(|output| (Path::new(output), *reactor)));
            }
        }
        let mut found = HashSet::new();
        for p in &recorded.projects {
            for set in [&p.main, &p.test] {
                let processors = set.compiler.iter().flat_map(|c| c.processor_path.iter().flatten());
                for path in set.classpath.iter().chain(&set.runtime_classpath).chain(processors) {
                    if let Some(reactor) = linked.get(path.as_path()) {
                        found.insert((*reactor).to_owned());
                    }
                }
            }
        }
        if model::reactor_dir(self.cache, &key).join("fallback.txt").is_file() {
            let all_sets: Vec<(&ProjectModel, bool)> =
                recorded.projects.iter().flat_map(|p| [(p, false), (p, true)]).collect();
            for p in self.workspace_artifacts(reactor, &all_sets) {
                if let Some(r) = maven_reactor_dir(m, &p.dir)
                    && r.dir != key
                {
                    found.insert(r.dir.clone());
                }
            }
        }
        if !found.is_empty() {
            nest.extra_reactors.entry(key).or_default().extend(found);
        }
    }

    /// Records any workspace reactors whose installed jar `model` still resolved, returning `true`
    /// when a previously unknown dependency reactor was discovered for `reactor`.
    fn discover_workspace_reactors(&self, reactor: Reactor, model: &ReactorModel, nest: &mut Nesting) -> bool {
        let Some(m) = &self.model.maven else { return false };
        if !matches!(reactor, Reactor::Maven(_)) {
            return false;
        }
        let own = reactor.key();
        let already: HashSet<String> =
            self.relevant_maven_reactors(reactor, nest).into_iter().map(|r| r.key()).collect();
        let all_sets: Vec<(&ProjectModel, bool)> =
            model.projects.iter().flat_map(|p| [(p, false), (p, true)]).collect();
        let mut discovered = false;
        for p in self.workspace_artifacts(reactor, &all_sets) {
            if let Some(r) = maven_reactor_dir(m, &p.dir)
                && r.dir != own
                && !already.contains(&r.dir)
                && !nest.building.contains(&r.dir)
                && nest.extra_reactors.entry(own.clone()).or_default().insert(r.dir.clone())
            {
                discovered = true;
            }
        }
        discovered
    }

    /// Direct static Maven reactor dependencies of `cur`, computed once per reactor and cached in
    /// `nest.static_deps`.
    fn direct_static_reactors(
        &self,
        m: &maven::MavenModel,
        cur: &maven::MavenProject,
        nest: &mut Nesting,
    ) -> Vec<String> {
        if let Some(cached) = nest.static_deps.get(&cur.dir) {
            return cached.clone();
        }
        let refs = reactor_coord_refs(self.root, m, cur);
        let mut deps = Vec::new();
        if !refs.is_empty() {
            for cand in m.projects.iter().filter(|p| !p.aggregated && p.dir != cur.dir) {
                let members = reactor_projects_of(m, cand);
                if members.iter().any(|p| refs.iter().any(|r| coord_matches(r, p))) {
                    deps.push(cand.dir.clone());
                }
            }
        }
        nest.static_deps.insert(cur.dir.clone(), deps.clone());
        deps
    }

    /// Other Maven reactors in the workspace that `top` may (transitively) depend on based on
    /// static POM references, previously recorded outputs, and any dynamically discovered reactors.
    fn relevant_maven_reactors<'a>(&'a self, top: Reactor<'a>, nest: &mut Nesting) -> Vec<Reactor<'a>> {
        let Some(m) = &self.model.maven else { return Vec::new() };
        let Reactor::Maven(top_project) = top else { return Vec::new() };
        let all_tops: Vec<&maven::MavenProject> = m.projects.iter().filter(|p| !p.aggregated).collect();
        if all_tops.len() <= 1 {
            return Vec::new();
        }
        let by_dir: HashMap<&str, &maven::MavenProject> = all_tops.iter().map(|r| (r.dir.as_str(), *r)).collect();
        let mut visited: HashSet<String> = HashSet::from([top_project.dir.clone()]);
        let mut selected: HashSet<String> = HashSet::new();
        let mut queue: VecDeque<&maven::MavenProject> = VecDeque::from([top_project]);
        while let Some(cur) = queue.pop_front() {
            self.seed_extra_reactors(Reactor::Maven(cur), nest);
            let mut next_dirs = self.direct_static_reactors(m, cur, nest);
            if let Some(extras) = nest.extra_reactors.get(&cur.dir) {
                next_dirs.extend(extras.iter().cloned());
            }
            for dir in next_dirs {
                if let Some(cand) = by_dir.get(dir.as_str())
                    && visited.insert(dir.clone())
                {
                    selected.insert(dir);
                    queue.push_back(cand);
                }
            }
        }
        all_tops.into_iter().filter(|r| selected.contains(&r.dir)).map(Reactor::Maven).collect()
    }

    /// Orders `reactors` dependencies-first (preserving their input order among independent
    /// reactors and within cycles) so upstream reactors prepare before dependents in one pass.
    fn order_maven_reactors_deps_first<'a>(
        &'a self,
        reactors: Vec<Reactor<'a>>,
        nest: &mut Nesting,
    ) -> Vec<Reactor<'a>> {
        if reactors.len() <= 1 {
            return reactors;
        }
        let Some(m) = &self.model.maven else { return reactors };
        let index_by_dir: HashMap<String, usize> = reactors.iter().enumerate().map(|(i, r)| (r.key(), i)).collect();
        let mut deps: Vec<Vec<usize>> = Vec::with_capacity(reactors.len());
        for reactor in &reactors {
            let Reactor::Maven(project) = reactor else {
                deps.push(Vec::new());
                continue;
            };
            let mut edges: Vec<usize> = self
                .direct_static_reactors(m, project, nest)
                .into_iter()
                .chain(nest.extra_reactors.get(&project.dir).into_iter().flatten().cloned())
                .filter_map(|dir| index_by_dir.get(&dir).copied())
                .collect();
            edges.sort_unstable();
            edges.dedup();
            deps.push(edges);
        }
        let mut state = vec![0u8; reactors.len()];
        let mut order = Vec::with_capacity(reactors.len());
        fn visit(idx: usize, deps: &[Vec<usize>], state: &mut [u8], order: &mut Vec<usize>) {
            if state[idx] != 0 {
                return;
            }
            state[idx] = 1;
            for &dep in &deps[idx] {
                visit(dep, deps, state, order);
            }
            state[idx] = 2;
            order.push(idx);
        }
        for i in 0..reactors.len() {
            visit(i, &deps, &mut state, &mut order);
        }
        order.into_iter().map(|i| reactors[i]).collect()
    }

    /// The linked Maven projects of other reactors that `top`'s prepare run resolves as Maven
    /// resolves the projects of one reactor: from the dependencies their own reactor's last
    /// prepare run gave them (its profiles and properties applied) and their outputs, in place
    /// of the installed artifacts (#9365). The others stay installed, by project folder with
    /// why: the reactors in `skip` (with the reason), and projects the IDE doesn't build.
    fn linked_workspace(
        &self,
        top: Reactor,
        skip: &HashMap<String, String>,
        nest: &mut Nesting,
    ) -> (Vec<Linked>, HashMap<PathBuf, String>) {
        let mut linked = Vec::new();
        let mut kept = HashMap::new();
        let Some(m) = &self.model.maven else { return (linked, kept) };
        let own = self.recorded_model(&top.key(), nest);
        let own_outputs: HashSet<&Path> = own.iter().flat_map(|model| model.outputs()).collect();
        for other in self.relevant_maven_reactors(top, nest) {
            let Reactor::Maven(other_top) = other else { continue };
            let offer = match skip.get(&other.key()) {
                Some(reason) => Err(reason.clone()),
                None => self
                    .reactor_offer(&other.key(), nest)
                    .ok_or_else(|| "the IDE could not prepare its build".to_owned()),
            };
            // A reactor using this one's outputs depends on it: offered back, each would build
            // first. The projects stay installed here, so the cycle is cut the same way each time.
            let offer = offer.and_then(|offer| {
                if offer.folders.iter().any(|e| own_outputs.contains(e.as_path())) {
                    Err("its build depends on this one".to_owned())
                } else {
                    Ok(offer)
                }
            });
            match offer {
                Ok(offer) => {
                    linked.extend(offer.linked.iter().cloned());
                    kept.extend(offer.kept.iter().cloned());
                }
                Err(reason) => {
                    for p in reactor_projects_of(m, other_top) {
                        kept.insert(subdir(self.root, &p.dir), reason.clone());
                    }
                }
            }
        }
        (linked, kept)
    }

    /// What the reactor `key` offers the others, from its [`Self::recorded_model`]; read once per
    /// model in an outer build. `None` without a model.
    fn reactor_offer(&self, key: &str, nest: &mut Nesting) -> Option<Arc<ReactorOffer>> {
        let model = self.recorded_model(key, nest)?;
        if let Some((from, offer)) = nest.offers.get(key)
            && Arc::ptr_eq(from, &model)
        {
            return Some(offer.clone());
        }
        let dir = model::reactor_dir(self.cache, key);
        let mut linked = Vec::new();
        let mut kept = Vec::new();
        for p in model.projects.iter().filter(|p| p.packaging != "pom") {
            let pom = dir.join("poms").join(format!("{}.{}.pom", p.group_id, p.artifact_id));
            let reason = |test| match select(Target::Launch { module: &p.dir, test, include_provided: false }, &model) {
                Err(reason) => Some(format!("the IDE doesn't build it ({reason})")),
                Ok((projects, _)) => unsupported(&projects, self.ignored_maven_compile_goals)
                    .map(|reason| format!("the IDE doesn't build it ({reason})")),
            };
            // Its tests jar stays installed when the IDE builds its main classes only.
            let test = (reason(true).is_none() && !p.skips_tests()).then(|| p.test.output.clone());
            let main_skipped = p.main.compiler.as_ref().and_then(|c| c.skip) == Some(true);
            let reason = reason(false)
                .or_else(|| main_skipped.then(|| "its main compile is skipped".to_owned()))
                .or_else(|| (!pom.is_file()).then(|| "the IDE could not prepare its build".to_owned()));
            if let Some(reason) = reason {
                kept.push((p.dir.clone(), reason));
                continue;
            }
            linked.push(Linked {
                coordinates: format!("{}:{}:{}", p.group_id, p.artifact_id, p.version),
                pom,
                main: p.main.output.clone(),
                test,
                module: p.dir.clone(),
                key: format!("{}:{}", p.group_id, p.artifact_id),
                reactor: key.to_owned(),
            });
        }
        let folders = model
            .projects
            .iter()
            .flat_map(|p| [&p.main, &p.test])
            .flat_map(|set| {
                let processors = set.compiler.iter().flat_map(|c| c.processor_path.iter().flatten());
                set.classpath.iter().chain(&set.runtime_classpath).chain(processors)
            })
            .filter(|e| e.extension().is_none_or(|e| e != "jar"))
            .cloned()
            .collect();
        let offer = Arc::new(ReactorOffer { linked, kept, folders });
        nest.offers.insert(key.to_owned(), (model, offer.clone()));
        Some(offer)
    }

    /// Per-outer-build memoized wrapper around [`Self::prepared`]: skips re-hashing inputs when
    /// `top` was already checked with the exact same offered workspace in this outer build.
    /// Returns `(model, fresh)` where `fresh` is `false` on an in-memory hit.
    #[allow(clippy::too_many_arguments)]
    fn prepared_cached(
        &self,
        top: Reactor,
        dir: &Path,
        kind: BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        workspace: &[Linked],
        target: Option<Target>,
        nest: &mut Nesting,
    ) -> IdeResult<(Option<Arc<ReactorModel>>, bool)> {
        let key = top.key();
        let offer = workspace_offer(workspace, &nest.model_gen);
        if (kind != BuildKind::Rebuild || nest.rebuilt.contains(&key))
            && let Some((prev_offer, prev_model)) = nest.prepared.get(&key)
            && *prev_offer == offer
        {
            return Ok((prev_model.clone(), false));
        }
        let (model, ran) = match self.prepared(top, dir, kind, cancel, on_event, workspace, target)? {
            Ok((model, ran)) => (Some(Arc::new(model)), ran),
            Err(reason) => {
                nest.prepare_errors.insert(key.clone(), reason);
                (None, true)
            }
        };
        let status_changed = nest.prepared.get(&key).is_some_and(|(_, prev)| prev.is_some() != model.is_some());
        if ran || status_changed {
            *nest.model_gen.entry(key.clone()).or_default() += 1;
            nest.disk_models.remove(&key);
        }
        if kind == BuildKind::Rebuild {
            nest.rebuilt.insert(key.clone());
        }
        nest.prepared.insert(key, (offer, model.clone()));
        Ok((model, true))
    }

    /// The reactor's model, from the record when it is current, else from a prepare run, along
    /// with whether a prepare run actually executed. `Err` with the build tool's first error when
    /// the prepare run failed. Maven stops early when it can tell that `target` will be left to it.
    #[allow(clippy::too_many_arguments)]
    fn prepared(
        &self,
        top: Reactor,
        dir: &Path,
        kind: BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        workspace: &[Linked],
        target: Option<Target>,
    ) -> IdeResult<Result<(ReactorModel, bool), String>> {
        let out = model::output_root(self.cache, &top.key());
        let model_file = dir.join("model.json");
        // The Maven run without the linked projects, when it has some.
        let mut without_linked = None;
        let (mut step, fingerprint) = match top {
            Reactor::Maven(top) => {
                let m = self.model.maven.as_ref().expect("a Maven reactor");
                let reactor = reactor_projects_of(m, top);
                let mut args = vec!["process-resources".to_owned(), MAVEN_TEST_RESOURCES.to_owned()];
                // What the linked projects of other reactors resolve to, read by the extension.
                let mut linked_inputs = model::LinkedInputs::default();
                if !workspace.is_empty() {
                    let file = workspace_file(dir);
                    let text: String = workspace
                        .iter()
                        .map(|l| {
                            let test = l.test.as_ref().map(|t| t.display().to_string()).unwrap_or_default();
                            format!("{}\t{}\t{}\t{test}\n", l.coordinates, l.pom.display(), l.main.display())
                        })
                        .collect();
                    if std::fs::read_to_string(&file).ok().as_deref() != Some(text.as_str()) {
                        std::fs::create_dir_all(dir)?;
                        std::fs::write(&file, text)?;
                    }
                    without_linked = Some(model::maven_step(self.root, top, self.jar, &out, Some(&model_file), &args));
                    args.push(format!("-Dopenidea.build.workspace={}", file.display()));
                    linked_inputs.files.push(file);
                    linked_inputs.files.extend(workspace.iter().map(|l| l.pom.clone()));
                    let modules: HashSet<_> = workspace.iter().map(|l| &l.module).collect();
                    for project in &m.projects {
                        if let Some(digest) = project.resolution
                            && modules.contains(&subdir(self.root, &project.dir))
                        {
                            linked_inputs.resolutions.push((project.pom.as_str(), digest));
                        }
                    }
                }
                let mut step = model::maven_step(self.root, top, self.jar, &out, Some(&model_file), &args);
                for step in std::iter::once(&mut step).chain(&mut without_linked) {
                    offer_local_parents(m, top, step)?;
                }
                let fingerprint = model::prepare_fingerprint(
                    self.root,
                    &reactor,
                    &step,
                    self.local_repo.clone(),
                    self.jar_version,
                    linked_inputs,
                    cancel,
                )?;
                (step, fingerprint)
            }
            Reactor::Gradle(g) => {
                let init = model::gradle_init_script(dir)?;
                let tasks = ["openideaBuildModel".to_owned()];
                let step = model::gradle_step(self.root, g, &init, &out, Some(&model_file), &tasks);
                let fingerprint = model::gradle_prepare_fingerprint(self.root, g, &step, self.jar_version, cancel)?;
                (step, Some(fingerprint))
            }
        };
        if kind != BuildKind::Rebuild
            && let (Some(current), Some(record)) = (&fingerprint, model::load_record(dir))
            && record.fingerprint == *current
            && model::generated_roots_exist(&record.model)
        {
            if let Ok(text) = std::fs::read_to_string(dir.join("fallback.txt")) {
                on_event(BuildEvent::Output { text, stderr: false });
            }
            return Ok(Ok((record.model, false)));
        }
        on_event(BuildEvent::Progress {
            message: format!("Generating sources and reading the {} build", top.name()),
            fraction: None,
        });
        if matches!(top, Reactor::Maven(_)) {
            // The run writes the resources of all of its modules.
            crate::compile::forget_reactor(self.cache, &top.key())?;
        }
        let _ = std::fs::remove_file(&model_file);
        // After the fingerprint: the model of a run that succeeds is the same for every target.
        if let (Reactor::Maven(_), Some(target)) = (top, target) {
            let args = model::maven_target_args(target, self.ignored_maven_compile_goals);
            for step in std::iter::once(&mut step).chain(&mut without_linked) {
                step.args.extend(args.iter().cloned());
            }
        }
        let plan = BuildPlan { system: top.system(), title: String::new(), steps: vec![step] };
        let console = Mutex::new(String::new());
        let on_event = |event: BuildEvent| {
            if let BuildEvent::Output { text, .. } = &event {
                console.lock().unwrap().push_str(text);
            }
            on_event(event);
        };
        let mut result = crate::compile::run_sharing_outputs(self.root, &plan, cancel, &on_event)?;
        let mut used_open_parent = crate::compile::used_open_parent(&plan.steps[0]);
        // Why the recorded model keeps the linked projects' installed jars, said again on reuse.
        let fallback = dir.join("fallback.txt");
        let _ = std::fs::remove_file(&fallback);
        // A goal that needs a linked project's jar as an archive (`dependency:unpack`) rejects
        // its classes folder: prepared again without the linked projects, they stay installed.
        if !result.success
            && let Some(step) = without_linked
        {
            let text = format!(
                "{} is prepared again with the linked projects' installed jars: the run with their outputs failed\n",
                top.name()
            );
            on_event(BuildEvent::Output { text: text.clone(), stderr: false });
            let plan = BuildPlan { system: top.system(), title: String::new(), steps: vec![step] };
            console.lock().unwrap().clear();
            result = crate::compile::run_sharing_outputs(self.root, &plan, cancel, &on_event)?;
            used_open_parent |= crate::compile::used_open_parent(&plan.steps[0]);
            if result.success {
                std::fs::write(&fallback, text)?;
            }
        }
        if !result.success {
            return Ok(Err(crate::sync::error_headline(console.into_inner().unwrap())));
        }
        let reactor_model = model::read_model(&model_file)?;
        if let Some(fingerprint) = fingerprint.filter(|_| !used_open_parent) {
            model::save_record(dir, &model::PrepareRecord { fingerprint, model: reactor_model.clone() })?;
        }
        if matches!(top, Reactor::Maven(_)) {
            remove_unused_outputs(&out, &reactor_model);
        }
        // The prepare run processed every project's resources.
        for project in &reactor_model.projects {
            for test in [false, true] {
                let stamp = resource_stamp(project.set(test), cancel)?;
                self.prune_resources(dir, project, test, cancel)?;
                let state = state_path(dir, project, test, "resources");
                if test && project.skips_tests() {
                    // Maven skipped the test resources: a test launch processes them.
                    let _ = std::fs::remove_file(state);
                } else {
                    model::write_json(&state, &stamp)?;
                }
            }
        }
        Ok(Ok((reactor_model, true)))
    }

    /// Processes the resources that changed since they were last processed, with the build
    /// tool (filtering, includes, target paths), into the IDE's outputs. `Some` on failure.
    fn resources(
        &self,
        top: Reactor,
        dir: &Path,
        projects: &[(&ProjectModel, bool)],
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
    ) -> IdeResult<Option<LaunchOutputs>> {
        let mut changed: Vec<(&ProjectModel, bool, BTreeMap<PathBuf, FileStamp>)> = Vec::new();
        for (project, test) in projects {
            let set = project.set(*test);
            let stamp = resource_stamp(set, cancel)?;
            let recorded: Option<BTreeMap<PathBuf, FileStamp>> =
                std::fs::read(state_path(dir, project, *test, "resources"))
                    .ok()
                    .and_then(|b| serde_json::from_slice(&b).ok());
            let current = |(path, copy): (&PathBuf, &Option<FileStamp>)| {
                owns_resource(set, path) && (copy.is_none() || file_stamp(path) == *copy)
            };
            if recorded.as_ref() != Some(&stamp) || !recorded_resource_outputs(dir, project, *test).iter().all(current)
            {
                changed.push((project, *test, stamp));
            }
        }
        if changed.is_empty() {
            return Ok(None);
        }
        on_event(BuildEvent::Progress { message: "Processing resources".into(), fraction: None });
        let out = model::output_root(self.cache, &top.key());
        let step = match top {
            Reactor::Maven(top) => {
                let selection = maven_project_selection(changed.iter().map(|(p, _, _)| *p));
                // The resources plugin copies a file only when it is newer than the copy; content
                // replaced without moving the mtime (a sync tool, PowerShell `Copy-Item`) would stay
                // stale while its stamp is recorded as processed.
                let mut extra =
                    vec!["-q".to_owned(), "-pl".to_owned(), selection, "-Dmaven.resources.overwrite=true".to_owned()];
                extra.push(MAVEN_RESOURCES.into());
                if changed.iter().any(|(_, test, _)| *test) {
                    extra.push(MAVEN_TEST_RESOURCES.into());
                }
                if changed.iter().any(|(project, test, _)| *test && project.skips_tests()) {
                    extra.push("-Dmaven.test.skip=false".into());
                }
                let mut step = model::maven_step(self.root, top, self.jar, &out, None, &extra);
                if let Some(m) = &self.model.maven {
                    offer_local_parents(m, top, &mut step)?;
                }
                step
            }
            Reactor::Gradle(g) => {
                let mut tasks = vec!["-q".to_owned()];
                for (project, test, _) in &changed {
                    let path = project.gradle_path.as_deref().unwrap_or(":");
                    let prefix = if path == ":" { String::new() } else { format!("{path}:") };
                    tasks.push(format!("{prefix}{}", if *test { "processTestResources" } else { "processResources" }));
                }
                let init = model::gradle_init_script(dir)?;
                model::gradle_step(self.root, g, &init, &out, None, &tasks)
            }
        };
        let plan = BuildPlan { system: top.system(), title: String::new(), steps: vec![step] };
        let result = crate::compile::run_sharing_outputs(self.root, &plan, cancel, on_event)?;
        if !result.success {
            return Ok(Some(LaunchOutputs {
                class_paths: Vec::new(),
                failure: Some(format!("{} could not process the resources", top.name())),
                messages: result.messages,
                ..Default::default()
            }));
        }
        for (project, test, stamp) in changed {
            self.prune_resources(dir, project, test, cancel)?;
            model::write_json(&state_path(dir, project, test, "resources"), &stamp)?;
        }
        Ok(None)
    }

    /// Removes what the sources no longer have from a source set's output: the resources step
    /// copies and overwrites, it never deletes, so a file deleted from the sources would stay on
    /// the launch's classpath (a stale `META-INF/spring.factories` then fails the application).
    fn prune_resources(
        &self,
        dir: &Path,
        project: &ProjectModel,
        test: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<()> {
        let set = project.set(test);
        let expected = resource_outputs(set, cancel)?;
        let recorded = recorded_resource_outputs(dir, project, test);
        for stale in recorded.keys().filter(|path| !expected.contains(*path) && owns_resource(set, path)) {
            let _ = std::fs::remove_file(stale);
            // The folders a removed resource leaves empty are not part of the output either.
            let mut parent = stale.parent();
            while let Some(folder) = parent.filter(|d| d.starts_with(&set.output) && *d != set.output) {
                if std::fs::remove_dir(folder).is_err() {
                    break;
                }
                parent = folder.parent();
            }
        }
        let copies: ResourceOutputs = expected.into_iter().map(|path| (path.clone(), file_stamp(&path))).collect();
        model::write_json(&state_path(dir, project, test, "resource-outputs"), &copies)
    }

    /// Stops watching the copies an annotation processor wrote over: the two would otherwise
    /// replace each other's file in every build.
    fn release_overwritten_resources(&self, dir: &Path, project: &ProjectModel, test: bool) -> IdeResult<()> {
        let mut copies = recorded_resource_outputs(dir, project, test);
        let mut released = false;
        for (path, copy) in &mut copies {
            if copy.is_some() && file_stamp(path).is_some_and(|now| Some(now) != *copy) {
                *copy = None;
                released = true;
            }
        }
        if released {
            model::write_json(&state_path(dir, project, test, "resource-outputs"), &copies)?;
        }
        Ok(())
    }

    /// Removes the classes of a source set and its record: the next build compiles it from scratch.
    fn clean(&self, top: Reactor, dir: &Path, project: &ProjectModel, test: bool) -> IdeResult<()> {
        let set = project.set(test);
        let state = state_path(dir, project, test, "compile");
        if self.is_maven_output(top, set) {
            // The compilation from scratch removes the other classes of the set's sources.
            for record in incremental::load_state(&state).unwrap_or_default().classes.values() {
                let _ = std::fs::remove_file(&record.file);
            }
        } else {
            remove_classes(&set.output, &resource_classes(dir, project, test));
        }
        let _ = std::fs::remove_dir_all(generated_dir(dir, project, test));
        let _ = std::fs::remove_file(state);
        Ok(())
    }

    /// Whether the set compiles into Maven's own folder, not into the IDE's cache.
    fn is_maven_output(&self, top: Reactor, set: &SourceSet) -> bool {
        matches!(top, Reactor::Maven(_)) && !set.output.starts_with(self.cache)
    }

    /// Compiles `projects` in dependency order, running independent source sets concurrently.
    #[allow(clippy::too_many_arguments)]
    fn compile_projects(
        &self,
        top: Reactor<'_>,
        dir: &Path,
        projects: &[(&ProjectModel, bool)],
        outputs: &HashMap<PathBuf, PathBuf>,
        force: &BTreeSet<PathBuf>,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        messages: &mut Vec<BuildMessage>,
        compiled: &mut Compiled,
    ) -> IdeResult<bool> {
        self.compile_projects_with_workers(
            top,
            dir,
            projects,
            outputs,
            force,
            compile_workers(projects.len()),
            cancel,
            on_event,
            messages,
            compiled,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_projects_with_workers(
        &self,
        top: Reactor<'_>,
        dir: &Path,
        projects: &[(&ProjectModel, bool)],
        outputs: &HashMap<PathBuf, PathBuf>,
        force: &BTreeSet<PathBuf>,
        workers: usize,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        messages: &mut Vec<BuildMessage>,
        compiled: &mut Compiled,
    ) -> IdeResult<bool> {
        let total = projects.len();
        let workers = workers.min(total);
        if workers <= 1 {
            for (i, (project, tests)) in projects.iter().enumerate() {
                on_event(BuildEvent::Progress {
                    message: format!("Compiling {}", project.artifact_id),
                    fraction: Some(i as f32 / total.max(1) as f32),
                });
                let set = SetBuild { top, dir, project, test: *tests, outputs, force };
                if self.compile_set(&set, cancel, on_event, messages, compiled)? {
                    return Ok(true);
                }
            }
            return Ok(false);
        }

        let (remaining_deps, dependents) = compile_dependencies(projects);
        let ready: VecDeque<usize> =
            remaining_deps.iter().enumerate().filter(|(_, d)| **d == 0).map(|(i, _)| i).collect();
        struct ScheduleState {
            ready: VecDeque<usize>,
            remaining_deps: Vec<usize>,
            in_flight: usize,
            completed: usize,
            failed: bool,
            error: Option<IdeError>,
            results: Vec<Option<(Vec<BuildMessage>, Compiled)>>,
        }
        let state = Mutex::new(ScheduleState {
            ready,
            remaining_deps,
            in_flight: 0,
            completed: 0,
            failed: false,
            error: None,
            results: (0..total).map(|_| None).collect(),
        });
        let cv = Condvar::new();

        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    loop {
                        let (idx, fraction) = {
                            let mut s = state.lock().unwrap();
                            while s.ready.is_empty()
                                && !s.failed
                                && s.error.is_none()
                                && !cancel.is_cancelled()
                                && s.in_flight > 0
                            {
                                s = cv.wait(s).unwrap();
                            }
                            if s.failed || s.error.is_some() || cancel.is_cancelled() {
                                break;
                            }
                            let Some(idx) = s.ready.pop_front() else {
                                break;
                            };
                            s.in_flight += 1;
                            (idx, s.completed as f32 / total.max(1) as f32)
                        };
                        let (project, tests) = projects[idx];
                        on_event(BuildEvent::Progress {
                            message: format!("Compiling {}", project.artifact_id),
                            fraction: Some(fraction),
                        });
                        let set = SetBuild { top, dir, project, test: tests, outputs, force };
                        let mut local_messages = Vec::new();
                        let mut local_compiled = Compiled::default();
                        let outcome =
                            self.compile_set(&set, cancel, on_event, &mut local_messages, &mut local_compiled);
                        let mut s = state.lock().unwrap();
                        s.in_flight -= 1;
                        match outcome {
                            Ok(failed) => {
                                s.results[idx] = Some((local_messages, local_compiled));
                                s.completed += 1;
                                if failed {
                                    s.failed = true;
                                } else {
                                    for &next in &dependents[idx] {
                                        s.remaining_deps[next] -= 1;
                                        if s.remaining_deps[next] == 0 {
                                            s.ready.push_back(next);
                                        }
                                    }
                                }
                            }
                            Err(err) => {
                                if s.error.is_none() {
                                    s.error = Some(err);
                                }
                            }
                        }
                        cv.notify_all();
                    }
                });
            }
        });

        let mut s = state.into_inner().unwrap();
        if let Some(err) = s.error.take() {
            return Err(err);
        }
        if cancel.is_cancelled() && s.completed < total {
            return Err(IdeError::cancelled());
        }
        for result in s.results.into_iter().flatten() {
            messages.extend(result.0);
            compiled.classes.extend(result.1.classes);
            compiled.sources.extend(result.1.sources);
        }
        Ok(s.failed)
    }

    /// Compiles what changed in one source set (see [`incremental`]). Returns whether it failed.
    fn compile_set(
        &self,
        build: &SetBuild,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
        messages: &mut Vec<BuildMessage>,
        compiled: &mut Compiled,
    ) -> IdeResult<bool> {
        let SetBuild { top, dir, project, test, outputs, force } = *build;
        let set = project.set(test);
        if set.compiler.as_ref().is_none_or(|c| !test && c.skip == Some(true)) {
            return Ok(false);
        }
        let sources = java_sources(set, cancel)?;
        let config = set.compiler.clone().unwrap_or_default();
        let release = config.release.as_deref().or(config.source.as_deref()).and_then(feature);
        let java_home = self.java_home(top, &config, release)?;
        let generated_dir = generated_dir(dir, project, test);
        let classpath: Vec<PathBuf> = if test {
            std::iter::once(project.main.output.clone()).chain(set.classpath.iter().cloned()).collect()
        } else {
            set.classpath.clone()
        };
        let fallback_encoding = self.fallback_encoding(project, set);
        let options =
            javac_options(set, &classpath, &generated_dir, jdk_major(&java_home), fallback_encoding.as_deref());
        let encoding = explicit_encoding_arg(&options).map(str::to_owned);
        let upstream_states: Vec<(PathBuf, PathBuf)> = classpath
            .iter()
            .filter(|e| **e != set.output)
            .filter_map(|e| outputs.get(e).map(|state| (e.clone(), state.clone())))
            .collect();
        let libraries: Vec<PathBuf> =
            classpath.iter().filter(|e| **e != set.output && !outputs.contains_key(*e)).cloned().collect();
        let incremental_set = IncrementalSet {
            module_name: project.artifact_id.clone(),
            set_name: if test { "tests" } else { "main" },
            cwd: project.dir.clone(),
            sources,
            output: set.output.clone(),
            maven_build_dir: set.output.parent().filter(|_| self.is_maven_output(top, set)).map(Path::to_path_buf),
            resource_classes: resource_classes(dir, project, test),
            options,
            libraries,
            upstream_states,
            processor_states: processor_states(&config, &classpath, outputs),
            processor_path: config.processor_path.unwrap_or_default(),
            jvm_args: with_ide_options(
                jvm_config(top, &subdir(self.root, top.rel_dir())),
                self.javac_vm_options,
                self.javac_heap_mb,
            ),
            java_home,
            encoding: encoding.as_deref(),
            state_file: state_path(dir, project, test, "compile"),
            generated_dir,
            force,
            jar: self.jar,
            clean: false,
        };
        let outcome = self.service.compile_incremental(&incremental_set, cancel, on_event, messages)?;
        if outcome.compiled_files > 0 {
            self.release_overwritten_resources(dir, project, test)?;
        }
        compiled.classes.extend(outcome.written_classes);
        compiled.sources.extend(outcome.compiled_sources);
        Ok(outcome.failed)
    }

    /// The JDK compiling a source set: the compiler plugin's forked `executable`, else Maven's
    /// `JAVA_HOME`, else one for the release.
    fn java_home(&self, top: Reactor, config: &CompilerConfig, release: Option<u32>) -> IdeResult<PathBuf> {
        if config.fork == Some(true)
            && let Some(home) = config.executable.as_deref().map(Path::new).and_then(|e| e.parent()?.parent())
            && home.join("bin").is_dir()
        {
            return Ok(home.to_path_buf());
        }
        if let Some(home) = top.env().get("JAVA_HOME").map(PathBuf::from).filter(|h| h.join("bin").is_dir()) {
            return Ok(home);
        }
        (self.jdk)(release).ok_or_else(|| {
            IdeError::unavailable(match release {
                Some(release) => format!("No JDK {release} or newer is installed to compile the module"),
                None => "No JDK is installed to compile the module".to_owned(),
            })
        })
    }

    fn fallback_encoding(&self, project: &ProjectModel, set: &SourceSet) -> Option<String> {
        let resolve = self.fallback_encoding?;
        let target = set.source_roots.first().unwrap_or(&project.dir);
        resolve(target).map(|e| e.trim().to_owned()).filter(|e| !e.is_empty())
    }
}

/// The failures of the builds a launch needed first and of its own, both reported.
/// What one outer build shares with the builds of linked reactors inside it.
#[derive(Default)]
struct Nesting {
    /// Set in [`JavaBuild::build_each`].
    each: Option<Each>,
    /// The build that [`Target::Project`] stands for then.
    only: Option<String>,
    /// The reactors whose builds wait for the current one (their keys).
    building: Vec<String>,
    /// The linked modules built so far, with whether their tests were.
    done: HashSet<(PathBuf, bool)>,
    /// The reactors' models prepared so far, by key.
    models: HashMap<String, Arc<ReactorModel>>,
    /// On-disk recorded models loaded on demand during this outer build, by key.
    disk_models: HashMap<String, Option<Arc<ReactorModel>>>,
    /// What each reactor offers the others, by key, with the model it was read from.
    offers: HashMap<String, (Arc<ReactorModel>, Arc<ReactorOffer>)>,
    /// Cached direct static reactor references (`reactor.dir -> other reactor dirs`), computed
    /// lazily once per reactor so POM XML is parsed at most once per outer build.
    static_deps: HashMap<String, Vec<String>>,
    /// Extra reactors discovered dynamically (from previous recorded models or post-prepare
    /// `workspace_artifacts`), by reactor key.
    extra_reactors: HashMap<String, HashSet<String>>,
    /// Reactors whose `extra_reactors` were already seeded from their recorded model.
    seeded: HashSet<String>,
    /// Cached `prepared()` results within this outer build: `reactor.key() -> (offer, model)`.
    prepared: HashMap<String, (Vec<WorkspaceOffer>, Option<Arc<ReactorModel>>)>,
    /// The reactors a rebuild prepared from scratch.
    rebuilt: HashSet<String>,
    /// The source sets compiled so far, by reactor key, with the model they were compiled from.
    compiled: HashMap<String, (Arc<ReactorModel>, CompiledSets)>,
    /// A linked project ran from its last build because its build waits for the current one.
    cyclic: bool,
    /// The build tool's first error of the last prepare run that failed, by reactor key.
    prepare_errors: HashMap<String, String>,
    /// Monotonic generation per reactor, bumped whenever a prepare run executes or flips status.
    model_gen: HashMap<String, u64>,
}

/// Project folder and whether it is its tests → whether a rebuild compiled it.
type CompiledSets = HashMap<(PathBuf, bool), bool>;

impl Nesting {
    /// Whether this outer build compiled the source set already, from scratch for a rebuild.
    fn is_compiled(&self, reactor: &str, model: &Arc<ReactorModel>, dir: &Path, test: bool, kind: BuildKind) -> bool {
        !self.cyclic
            && self.compiled.get(reactor).is_some_and(|(from, sets)| {
                Arc::ptr_eq(from, model)
                    && sets
                        .get(&(dir.to_path_buf(), test))
                        .is_some_and(|rebuilt| *rebuilt || kind != BuildKind::Rebuild)
            })
    }

    fn record_compiled(
        &mut self,
        reactor: String,
        model: &Arc<ReactorModel>,
        projects: &[(&ProjectModel, bool)],
        kind: BuildKind,
    ) {
        let (from, sets) = self.compiled.entry(reactor).or_insert_with(|| (model.clone(), HashMap::new()));
        if !Arc::ptr_eq(from, model) {
            *from = model.clone();
            sets.clear();
        }
        sets.extend(projects.iter().map(|(p, test)| ((p.dir.clone(), *test), kind == BuildKind::Rebuild)));
    }
}

/// What the build of one reactor offers the reactors that use its projects.
struct ReactorOffer {
    linked: Vec<Linked>,
    /// The projects that stay installed, with why.
    kept: Vec<(PathBuf, String)>,
    /// The classpath and processor path entries that aren't jars: outputs of this and other builds.
    folders: HashSet<PathBuf>,
}

/// Snapshot of the linked workspace offered to a reactor's prepare run.
#[derive(Clone, PartialEq, Eq)]
struct WorkspaceOffer {
    coordinates: String,
    pom: PathBuf,
    main: PathBuf,
    test: Option<PathBuf>,
    reactor_gen: u64,
}

/// The linked projects offered to the prepare run of the reactor in `dir`, for the Maven extension.
fn workspace_file(dir: &Path) -> PathBuf {
    dir.join("workspace.tsv")
}

fn workspace_offer(workspace: &[Linked], model_gen: &HashMap<String, u64>) -> Vec<WorkspaceOffer> {
    workspace
        .iter()
        .map(|l| WorkspaceOffer {
            coordinates: l.coordinates.clone(),
            pom: l.pom.clone(),
            main: l.main.clone(),
            test: l.test.clone(),
            reactor_gen: model_gen.get(&l.reactor).copied().unwrap_or(0),
        })
        .collect()
}

/// A linked Maven project of another reactor, resolved from the workspace.
#[derive(Clone)]
struct Linked {
    /// `groupId:artifactId:version`.
    coordinates: String,
    /// Its dependencies as its own reactor's prepare run resolved its model.
    pom: PathBuf,
    main: PathBuf,
    /// `None` when the IDE doesn't build its tests.
    test: Option<PathBuf>,
    module: PathBuf,
    /// `groupId:artifactId`.
    key: String,
    reactor: String,
}

impl PartialEq for Linked {
    fn eq(&self, other: &Self) -> bool {
        self.module == other.module
    }
}

/// A coordinate reference from a Maven model or POM file, used to find other workspace reactors
/// a reactor may depend on before preparing them.
struct CoordRef {
    group_id: Option<String>,
    artifact_id: String,
    version: Option<String>,
}

fn coord_matches(r: &CoordRef, p: &maven::MavenProject) -> bool {
    if r.artifact_id != p.artifact_id {
        return false;
    }
    if let Some(g) = &r.group_id
        && !g.contains("${")
        && !p.group_id.is_empty()
        && !p.group_id.contains("${")
        && g != &p.group_id
    {
        return false;
    }
    if let Some(v) = &r.version
        && !v.contains("${")
        && !v.starts_with(['[', '('])
        && !p.version.is_empty()
        && !p.version.contains("${")
        && v != &p.version
    {
        return false;
    }
    true
}

fn collect_dep_refs(deps: &[maven::MavenDependency], out: &mut Vec<CoordRef>) {
    for d in deps {
        if !d.artifact_id.is_empty() {
            out.push(CoordRef {
                group_id: (!d.group_id.is_empty()).then(|| d.group_id.clone()),
                artifact_id: d.artifact_id.clone(),
                version: d.version.clone(),
            });
        }
        collect_dep_refs(&d.children, out);
    }
}

fn collect_xml_refs(el: &crate::xml::Element, is_root: bool, in_dep_mgmt: bool, out: &mut Vec<CoordRef>) {
    if matches!(el.name.as_str(), "exclusion" | "relocation") {
        return;
    }
    let in_dep_mgmt = in_dep_mgmt || el.name == "dependencyManagement";
    // `<dependencyManagement>` only pins versions for downstream consumers; only BOM imports
    // (`<scope>import</scope>`) are resolved when preparing this reactor.
    if in_dep_mgmt && el.name == "dependency" && el.text_of("scope").as_deref() != Some("import") {
        return;
    }
    if !is_root && let Some(artifact_id) = el.text_of("artifactId") {
        out.push(CoordRef { group_id: el.text_of("groupId"), artifact_id, version: el.text_of("version") });
    }
    for child in &el.children {
        collect_xml_refs(child, false, in_dep_mgmt, out);
    }
}

fn reactor_coord_refs(root: &Path, m: &maven::MavenModel, top: &maven::MavenProject) -> Vec<CoordRef> {
    let mut refs = Vec::new();
    for q in reactor_projects_of(m, top) {
        collect_dep_refs(&q.dependencies, &mut refs);
        if let Some(parent) = &q.parent {
            let mut parts = parent.split(':');
            if let (Some(g), Some(a)) = (parts.next(), parts.next())
                && !a.is_empty()
            {
                refs.push(CoordRef {
                    group_id: (!g.is_empty()).then(|| g.to_owned()),
                    artifact_id: a.to_owned(),
                    version: parts.next().filter(|v| !v.is_empty()).map(str::to_owned),
                });
            }
        }
        if let Some(text) = crate::xml::read_text(&subdir(root, &q.pom))
            && let Some(doc) = crate::xml::parse(&text)
        {
            collect_xml_refs(&doc, true, false, &mut refs);
        }
    }
    refs
}

/// Why the IDE doesn't compile `projects`, if it doesn't.
fn unsupported(projects: &[(&ProjectModel, bool)], ignored_maven_compile_goals: &[String]) -> Option<String> {
    projects.iter().find_map(|(project, test)| {
        project.unsupported(*test, ignored_maven_compile_goals).or_else(|| {
            // A launch of a Java module runs it from the module path, which the language server reports.
            project
                .main
                .source_roots
                .iter()
                .any(|r| r.join("module-info.java").is_file())
                .then(|| format!("{} is a Java module", project.artifact_id))
        })
    })
}

/// The compile and resources states of the reactor outputs javac loads annotation processors
/// from, none when processing is off: the processor path, else the classpath entries that hold
/// a processor, or all of them when processors are named.
fn processor_states(
    config: &CompilerConfig,
    classpath: &[PathBuf],
    outputs: &HashMap<PathBuf, PathBuf>,
) -> Vec<PathBuf> {
    let search: Vec<&PathBuf> = match &config.processor_path {
        _ if config.proc.as_deref() == Some("none") => Vec::new(),
        Some(path) if !path.is_empty() => path.iter().collect(),
        _ => {
            let named = config.annotation_processors.as_ref().is_some_and(|p| !p.is_empty());
            classpath
                .iter()
                .filter(|e| named || e.join("META-INF/services/javax.annotation.processing.Processor").is_file())
                .collect()
        }
    };
    search
        .into_iter()
        .filter_map(|e| outputs.get(e))
        .flat_map(|compile| {
            let name = compile.file_name().map(|n| n.to_string_lossy().replace("-compile.json", "-resources.json"));
            [Some(compile.clone()), name.map(|n| compile.with_file_name(n))]
        })
        .flatten()
        .collect()
}

fn joined_failure(upstream: Option<String>, own: Option<String>) -> Option<String> {
    match (upstream, own) {
        (Some(upstream), Some(own)) => Some(format!("{upstream}\n{own}")),
        (upstream, own) => upstream.or(own),
    }
}

/// Source sets of a reactor model, each a project and whether it is its tests.
type Sets<'m> = Vec<(&'m ProjectModel, bool)>;

/// The source sets `target` compiles in `model`, dependencies first, and for a launch the
/// classpath it runs with; why the service can't build it otherwise.
fn select<'m>(target: Target, model: &'m ReactorModel) -> Result<(Sets<'m>, Vec<PathBuf>), String> {
    let project_at = |path: &Path| {
        model.projects.iter().filter(|p| path.starts_with(&p.dir)).max_by_key(|p| p.dir.components().count())
    };
    let merge = |all: &mut Sets<'m>, sets: Sets<'m>| {
        for set in sets {
            if !all.iter().any(|(p, t)| p.dir == set.0.dir && *t == set.1) {
                all.push(set);
            }
        }
    };
    let outputs = |sets: &Sets<'m>| sets.iter().map(|(p, test)| p.set(*test).output.clone()).collect();
    match target {
        Target::Launch { module, test, include_provided } => {
            let Some(project) = model.projects.iter().find(|p| p.dir == module) else {
                return Err(format!("the build has no Java project at {}", module.display()));
            };
            Ok((launch_projects(model, project, test), class_paths(project, test, include_provided)))
        }
        Target::Module(path) => {
            let Some(project) = project_at(path) else {
                return Err(format!("no Java project holds {}", path.display()));
            };
            let mut all = Vec::new();
            for member in model.projects.iter().filter(|p| p.dir.starts_with(&project.dir)) {
                merge(&mut all, launch_projects(model, member, true));
            }
            let outputs = outputs(&all);
            Ok((all, outputs))
        }
        Target::File(file) => {
            let Some(project) = project_at(file) else {
                return Err(format!("no Java project holds {}", file.display()));
            };
            let test = project.test.source_roots.iter().any(|r| file.starts_with(r));
            Ok((launch_projects(model, project, test), Vec::new()))
        }
        Target::Project => {
            let mut all = Vec::new();
            for project in &model.projects {
                merge(&mut all, launch_projects(model, project, true));
            }
            let outputs = outputs(&all);
            Ok((all, outputs))
        }
    }
}

/// The source sets a launch of `target` needs, dependencies first: its main classes (and
/// its test classes for a test launch) and the reactor projects on their classpath or their
/// annotation processor path.
fn launch_projects<'a>(model: &'a ReactorModel, target: &'a ProjectModel, test: bool) -> Vec<(&'a ProjectModel, bool)> {
    let by_output: HashMap<&Path, &ProjectModel> =
        model.projects.iter().map(|p| (p.main.output.as_path(), p)).collect();
    let by_test_output: HashMap<&Path, &ProjectModel> =
        model.projects.iter().map(|p| (p.test.output.as_path(), p)).collect();
    fn visit<'a>(
        project: &'a ProjectModel,
        test: bool,
        by_output: &HashMap<&Path, &'a ProjectModel>,
        by_test_output: &HashMap<&Path, &'a ProjectModel>,
        seen: &mut HashSet<(PathBuf, bool)>,
        out: &mut Vec<(&'a ProjectModel, bool)>,
    ) {
        if !seen.insert((project.dir.clone(), test)) {
            return;
        }
        if test {
            visit(project, false, by_output, by_test_output, seen, out);
        }
        for entry in project.set(test).classpath.iter().chain(&project.set(test).runtime_classpath) {
            if let Some(upstream) = by_output.get(entry.as_path()).filter(|p| p.dir != project.dir) {
                visit(upstream, false, by_output, by_test_output, seen, out);
            } else if let Some(upstream) = by_test_output.get(entry.as_path()).filter(|p| p.dir != project.dir) {
                visit(upstream, true, by_output, by_test_output, seen, out);
            }
        }
        // javac loads the processors from `-processorpath`, whose reactor modules the classpath
        // need not name at all: their classes have to exist before this project compiles, or javac
        // reads the processor's `META-INF/services` from an output folder no compile has filled yet.
        for entry in project.set(test).compiler.iter().flat_map(|c| c.processor_path.iter().flatten()) {
            if let Some(upstream) = by_output.get(entry.as_path()).filter(|p| p.dir != project.dir) {
                visit(upstream, false, by_output, by_test_output, seen, out);
            }
        }
        out.push((project, test));
    }
    let mut out = Vec::new();
    visit(target, test, &by_output, &by_test_output, &mut HashSet::new(), &mut out);
    out
}

/// Worker count for parallel source-set compilation: 75% of logical cores, capped at 8.
fn compile_workers(projects_len: usize) -> usize {
    if projects_len <= 1 {
        return 1;
    }
    let cores = std::thread::available_parallelism().map_or(1, std::num::NonZeroUsize::get);
    ((cores * 3) / 4).clamp(1, 8).min(projects_len)
}

/// Intra-reactor DAG among `projects` (already topologically ordered by [`select`]):
/// returns `(remaining_deps, dependents)` indexed by position in `projects`.
fn compile_dependencies(projects: &[(&ProjectModel, bool)]) -> (Vec<usize>, Vec<Vec<usize>>) {
    let mut by_output: HashMap<&Path, usize> = HashMap::with_capacity(projects.len());
    let mut by_dir_main: HashMap<&Path, usize> = HashMap::new();
    let mut remaining_deps = vec![0usize; projects.len()];
    let mut dependents = vec![Vec::new(); projects.len()];
    for (idx, (project, test)) in projects.iter().enumerate() {
        let mut deps = BTreeSet::new();
        if *test && let Some(&main_idx) = by_dir_main.get(project.dir.as_path()) {
            deps.insert(main_idx);
        }
        let set = project.set(*test);
        if let Some(&prev_idx) = by_output.get(set.output.as_path()) {
            deps.insert(prev_idx);
        }
        let processors = set.compiler.iter().flat_map(|c| c.processor_path.iter().flatten());
        for entry in set.classpath.iter().chain(&set.runtime_classpath).chain(processors) {
            if let Some(&dep_idx) = by_output.get(entry.as_path()) {
                deps.insert(dep_idx);
            }
        }
        remaining_deps[idx] = deps.len();
        for dep in deps {
            dependents[dep].push(idx);
        }
        by_output.insert(set.output.as_path(), idx);
        if !*test {
            by_dir_main.insert(project.dir.as_path(), idx);
        }
    }
    (remaining_deps, dependents)
}

/// The launch classpath: the target's class folders, then its runtime classpath.
fn class_paths(target: &ProjectModel, test: bool, include_provided: bool) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push = |p: &PathBuf| {
        if !out.contains(p) {
            out.push(p.clone());
        }
    };
    if target.packaging != "pom" {
        if test {
            push(&target.test.output);
        }
        push(&target.main.output);
    }
    if include_provided && !test && target.gradle_path.is_none() {
        // Maven records the entire graph in dependency order on the test classpath.
        // Keep the main compile and runtime entries, including provided, in that order.
        let main: HashSet<_> = target.main.classpath.iter().chain(&target.main.runtime_classpath).collect();
        for entry in &target.test.runtime_classpath {
            if main.contains(entry) {
                push(entry);
            }
        }
    } else {
        for entry in &target.set(test).runtime_classpath {
            push(entry);
        }
    }
    out
}

fn state_path(dir: &Path, project: &ProjectModel, test: bool, what: &str) -> PathBuf {
    state_path_of(dir, &project.key(), test, what)
}

fn state_path_of(dir: &Path, key: &str, test: bool, what: &str) -> PathBuf {
    dir.join("state").join(key.replace(':', ".")).join(format!("{}-{what}.json", if test { "test" } else { "main" }))
}

fn generated_dir(dir: &Path, project: &ProjectModel, test: bool) -> PathBuf {
    dir.join("generated").join(project.key().replace(':', ".")).join(if test {
        "test-annotations"
    } else {
        "annotations"
    })
}

/// Deletes the `.class` files under `dir`, keeping the resources next to them and those in `keep`.
fn remove_classes(dir: &Path, keep: &BTreeSet<PathBuf>) {
    for_each_class(dir, |path| {
        if !keep.contains(&path) {
            let _ = std::fs::remove_file(path);
        }
    });
}

/// Deletes the classes in Maven's output folder `dir` that another build compiled and that aren't
/// among `known`: of a source among `sources`, or of one Maven last compiled that may be gone by
/// now. Any other class was put there by a plugin (`dependency:unpack`) and stays.
fn remove_foreign_classes<'a>(
    dir: &Path,
    build_dir: &Path,
    sources: impl Iterator<Item = &'a PathBuf>,
    known: impl Iterator<Item = &'a PathBuf>,
) {
    let known: HashSet<&std::ffi::OsStr> = known.map(|path| path.as_os_str()).collect();
    let mut foreign = Vec::new();
    for_each_class(dir, |path| {
        if !known.contains(path.as_os_str()) {
            foreign.push(path);
        }
    });
    if foreign.is_empty() {
        return;
    }
    // A file system may ignore case, and some normalize what isn't ASCII.
    let key = |path: &std::ffi::OsStr| path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    let known: HashSet<String> = known.into_iter().map(key).collect();
    foreign.retain(|path| {
        let key = key(path.as_os_str());
        key.is_ascii() && !known.contains(&key)
    });
    if foreign.is_empty() {
        return;
    }
    let mut compiled: HashMap<String, Vec<String>> = HashMap::new();
    let mut add = |source: &str| {
        let source = source.replace('\\', "/");
        if let Some(name) = source.rsplit('/').next() {
            compiled.entry(name.to_owned()).or_default().push(source);
        }
    };
    sources.for_each(|source| add(&source.to_string_lossy()));
    // Files the compiler plugin lists as the input of each of its executions.
    for goal in ["compile", "testCompile"] {
        let goal = build_dir.join("maven-status/maven-compiler-plugin").join(goal);
        for execution in std::fs::read_dir(goal).into_iter().flatten().flatten() {
            let list = std::fs::read(execution.path().join("inputFiles.lst")).unwrap_or_default();
            String::from_utf8_lossy(&list).lines().for_each(&mut add);
        }
    }
    let generated = ["generated-sources/annotations", "generated-test-sources/test-annotations"];
    for class in foreign {
        let Some(source) = std::fs::read(&class).ok().and_then(|bytes| classfile::class_file_source(&bytes)) else {
            continue;
        };
        let suffix = format!("/{source}");
        let name = source.rsplit('/').next().unwrap_or(&source);
        if compiled.get(name).is_some_and(|paths| paths.iter().any(|path| path.ends_with(&suffix)))
            || generated.iter().any(|dir| build_dir.join(dir).join(&source).is_file())
        {
            let _ = std::fs::remove_file(class);
        }
    }
}

fn for_each_class(dir: &Path, mut f: impl FnMut(PathBuf)) {
    let mut pending = vec![dir.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                pending.push(path);
            } else if path.extension().is_some_and(|e| e == "class") {
                f(path);
            }
        }
    }
}

/// Removes the outputs in the IDE's cache that no project of the build has any more: earlier
/// versions kept all of them there.
fn remove_unused_outputs(out: &Path, model: &ReactorModel) {
    for entry in std::fs::read_dir(out).into_iter().flatten().flatten() {
        if !model.outputs().any(|output| output.starts_with(entry.path())) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// `(length, mtime)` of every file in a source set's resource folders.
fn resource_stamp(set: &SourceSet, cancel: &CancellationToken) -> IdeResult<BTreeMap<PathBuf, FileStamp>> {
    let mut out = BTreeMap::new();
    for root in &set.resources {
        walk_files(&root.directory, cancel, &mut |path, _, _| {
            if let Some(stamp) = file_stamp(&path) {
                out.insert(path, stamp);
            }
        })?;
    }
    Ok(out)
}

/// The copies of a source set's resources, as the build tool left them. `None` for one that
/// isn't watched: the build tool leaves the file out, or an annotation processor writes it too.
type ResourceOutputs = BTreeMap<PathBuf, Option<FileStamp>>;

fn recorded_resource_outputs(dir: &Path, project: &ProjectModel, test: bool) -> ResourceOutputs {
    let Ok(bytes) = std::fs::read(state_path(dir, project, test, "resource-outputs")) else {
        return Default::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|_| {
        // Older versions recorded the paths alone.
        let paths: BTreeSet<PathBuf> = serde_json::from_slice(&bytes).unwrap_or_default();
        paths.into_iter().map(|path| (path, None)).collect()
    })
}

fn resource_classes(dir: &Path, project: &ProjectModel, test: bool) -> BTreeSet<PathBuf> {
    let copies = recorded_resource_outputs(dir, project, test);
    copies.into_keys().filter(|path| path.extension().is_some_and(|e| e == "class")).collect()
}

fn owns_resource(set: &SourceSet, path: &Path) -> bool {
    path.strip_prefix(&set.output).is_ok_and(|rel| {
        !rel.as_os_str().is_empty() && rel.components().all(|c| matches!(c, std::path::Component::Normal(_)))
    })
}

/// Where `process-resources` puts each file of a source set's resource folders: the output folder,
/// the root's target path, then the path under the root, filtered by its includes and excludes.
fn resource_outputs(set: &SourceSet, cancel: &CancellationToken) -> IdeResult<BTreeSet<PathBuf>> {
    let mut out = BTreeSet::new();
    for root in &set.resources {
        let target = set.output.join(root.target_path.as_deref().unwrap_or("").replace('\\', "/"));
        walk_files(&root.directory, cancel, &mut |path, _, _| {
            let rel = path.strip_prefix(&root.directory).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let included = root.includes.is_empty() || root.includes.iter().any(|p| ant_match(p, &rel));
            if !included || root.excludes.iter().any(|p| ant_match(p, &rel)) {
                return;
            }
            let path = target.join(&rel);
            if owns_resource(set, &path) {
                out.insert(path);
            }
        })?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests;
