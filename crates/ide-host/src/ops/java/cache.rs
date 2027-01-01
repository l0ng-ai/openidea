//! Immutable Maven outputs retained in the project cache, including across close/reopen.
mod delegation;

use ide_build::compile::{self, BuildEvent, LaunchFingerprint};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_run::BuildPolicy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Outputs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selected_classpath: Option<Vec<PathBuf>>,
    fingerprint: Option<LaunchFingerprint>,
    pub snapshot: PathBuf,
    pub originals: Vec<PathBuf>,
    /// Live output and snapshot metadata at publication. Older records may hold an
    /// incomplete copy and are rebuilt once (#5404).
    #[serde(default)]
    output_stamps: Option<Vec<OutputStamp>>,
    #[serde(skip)]
    pub failure: Option<String>,
    /// Whether this result replaces jdtls diagnostics with a clean Maven build or a
    /// verified snapshot. It is runtime-only because reuse is determined per launch.
    #[serde(skip)]
    pub authoritative: bool,
}

impl Outputs {
    fn reusable(
        &self,
        root: &Path,
        fingerprint: &Option<LaunchFingerprint>,
        snapshots: &Path,
        output_dirs: impl Iterator<Item = PathBuf>,
        cancel: &CancellationToken,
    ) -> bool {
        self.fingerprint
            .as_ref()
            .zip(fingerprint.as_ref())
            .is_some_and(|(recorded, current)| recorded.same_inputs(current, root, &self.originals))
            && self.snapshot.parent() == Some(snapshots)
            && !self.originals.is_empty()
            && self.output_stamps.as_ref().is_some_and(|stamps| {
                stamps.len() == self.originals.len()
                    && output_dirs.eq(self.originals.iter().cloned())
                    && self.originals.iter().zip(stamps).enumerate().all(|(i, (dir, stamp))| {
                        Contents::scan(dir, cancel).is_some_and(|live| live.stamp() == stamp.live)
                            && Contents::scan(&self.snapshot.join(i.to_string()), cancel)
                                .is_some_and(|copy| copy.class_stamp() == stamp.snapshot_classes)
                    })
            })
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct OutputStamp {
    live: u64,
    // A launched app may write non-class files under its snapshot classpath root.
    snapshot_classes: u64,
}

/// Relative paths, sizes and mtimes are enough to detect ordinary compiler rewrites
/// without reading class or resource bytes.
#[derive(Debug, PartialEq, Eq)]
struct Contents(Vec<(PathBuf, u64, SystemTime)>);

impl Contents {
    fn scan(root: &Path, cancel: &CancellationToken) -> Option<Self> {
        if !fs::metadata(root).ok()?.is_dir() {
            return None;
        }
        let mut files = Vec::new();
        let mut pending = vec![root.to_path_buf()];
        while let Some(dir) = pending.pop() {
            if cancel.is_cancelled() {
                return None;
            }
            for entry in fs::read_dir(dir).ok()? {
                let entry = entry.ok()?;
                let meta = entry.metadata().ok()?;
                let path = entry.path();
                if meta.is_dir() {
                    pending.push(path);
                } else {
                    files.push((path.strip_prefix(root).ok()?.to_path_buf(), meta.len(), meta.modified().ok()?));
                }
            }
        }
        files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        Some(Self(files))
    }

    fn stamp(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        self.0.hash(&mut hasher);
        hasher.finish()
    }

    fn classes(&self) -> impl Iterator<Item = &(PathBuf, u64, SystemTime)> {
        self.0.iter().filter(|(path, _, _)| path.extension().is_some_and(|ext| ext == "class"))
    }

    fn class_stamp(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        for file in self.classes() {
            file.hash(&mut hasher);
        }
        hasher.finish()
    }

    fn matches_copy(&self, copy: &Self) -> bool {
        // Copying preserves relative paths and sizes. Each tree has its own mtimes.
        self.0.len() == copy.0.len()
            && self
                .0
                .iter()
                .zip(&copy.0)
                .all(|((path, len, _), (copied, copied_len, _))| path == copied && len == copied_len)
    }
}

fn record_path(root: &Path, cache: &Path, module: &Path, test: bool) -> Option<PathBuf> {
    Some(cache.join("java-launch/records").join(module.strip_prefix(root).ok()?).join(if test {
        "test.json"
    } else {
        "main.json"
    }))
}

pub(super) fn needs_cleanup(
    root: &Path,
    cache: &Path,
    model: &ide_build::BuildModel,
    module: &Path,
    test: bool,
) -> bool {
    delegation::required(root, cache, model, module, test)
}

/// A delegated alternate build can replace the default POM's Maven outputs.
pub(super) fn alternate_build_started(root: &Path, cache: &Path, module: &Path, test: bool) -> IdeResult<()> {
    if module.join("pom.xml").is_file() {
        delegation::remember(root, cache, module, false, true)?;
        if test {
            delegation::remember(root, cache, module, true, true)?;
        }
    }
    Ok(())
}

pub(super) fn default_rebuild_finished(
    root: &Path,
    cache: &Path,
    module: &Path,
    test: bool,
    mixed: bool,
) -> IdeResult<()> {
    delegation::cleaned(root, cache, module, test, mixed)
}

/// Where the build of a launch streams its console, messages and progress: the run
/// console, the status bar and the Build tool window of the launch's request.
pub(in crate::ops) type LaunchEvents = Arc<dyn Fn(BuildEvent) + Send + Sync>;

#[derive(Default)]
pub(super) struct BuildOptions {
    pub test: bool,
    pub policy: BuildPolicy,
    /// A JDT error makes a cache miss rebuild, but it must not prevent an unchanged
    /// snapshot from being reused on the next launch.
    pub rebuild_on_jdt_errors: bool,
    /// Other launches of the same reactor waiting for their build (configurations started
    /// together, #3971): their modules join this Maven run, and their launches then reuse
    /// the snapshots recorded here instead of running Maven again.
    pub members: Vec<Member>,
    /// The launch's own events; members that join the build get them too.
    pub events: Option<LaunchEvents>,
}

/// A launch module joining another launch's build; see [`BuildOptions::members`].
pub(super) struct Member {
    pub module: PathBuf,
    pub rebuild_on_jdt_errors: bool,
    pub events: Option<LaunchEvents>,
}

/// Launches share a build only within the same workspace project's cache.
#[derive(Default)]
pub(crate) struct Sessions(Mutex<HashMap<PathBuf, Arc<Launches>>>);

pub(in crate::ops) struct Launches {
    pub waiting: Waiting,
    pub snapshots: Mutex<Session>,
}

impl Sessions {
    pub(in crate::ops) fn for_cache(&self, cache: &Path) -> Arc<Launches> {
        self.0
            .lock()
            .entry(cache.to_owned())
            .or_insert_with(|| {
                Arc::new(Launches {
                    waiting: Waiting::default(),
                    snapshots: Mutex::new(Session::new(cache.to_owned())),
                })
            })
            .clone()
    }
}

/// Java launches from their start until their build: one launch's Maven run also builds
/// the modules of launches still waiting (configurations started together, #3971).
#[derive(Default)]
pub(crate) struct Waiting(Arc<Mutex<Vec<Arc<WaitingLaunch>>>>);

pub(super) struct WaitingLaunch {
    pub module: PathBuf,
    pub test: bool,
    pub policy: BuildPolicy,
    /// The launch's build events, for a build it joins.
    pub events: Option<LaunchEvents>,
}

/// Leaves [`Waiting`] when dropped.
pub(super) struct WaitingGuard {
    all: Arc<Mutex<Vec<Arc<WaitingLaunch>>>>,
    launch: Arc<WaitingLaunch>,
}

impl Waiting {
    pub(super) fn add(
        &self,
        module: PathBuf,
        test: bool,
        policy: BuildPolicy,
        events: Option<LaunchEvents>,
    ) -> WaitingGuard {
        let launch = Arc::new(WaitingLaunch { module, test, policy, events });
        self.0.lock().push(launch.clone());
        WaitingGuard { all: self.0.clone(), launch }
    }
}

impl WaitingGuard {
    /// The other launches still waiting, in the order they started.
    pub(super) fn others(&self) -> Vec<Arc<WaitingLaunch>> {
        self.all.lock().iter().filter(|l| !Arc::ptr_eq(l, &self.launch)).cloned().collect()
    }
}

impl Drop for WaitingGuard {
    fn drop(&mut self) {
        self.all.lock().retain(|l| !Arc::ptr_eq(l, &self.launch));
    }
}

/// A module whose launch snapshot can't be reused, ready to build.
struct Pending {
    module: PathBuf,
    record: PathBuf,
    before: Option<LaunchFingerprint>,
    previous: Option<Outputs>,
    non_java: bool,
    cleanup: bool,
}

/// Owned by Project: running JVMs may still load superseded outputs until it drops.
pub(crate) struct Session {
    cache: PathBuf,
    initialized: bool,
    unreferenced: Vec<PathBuf>,
    /// A shared build that failed for a member, by (module, test): the member's own launch
    /// reports it instead of running the same failing build again while its inputs are unchanged.
    failed: HashMap<(PathBuf, bool), (LaunchFingerprint, String)>,
}

impl Session {
    pub(crate) fn new(cache: PathBuf) -> Self {
        Self { cache, initialized: false, unreferenced: Vec::new(), failed: HashMap::new() }
    }

    pub(super) fn initialize(&mut self) {
        if !self.initialized {
            self.initialized = true;
            if let Err(error) = sweep(&self.cache) {
                tracing::warn!(%error, "Cannot clean previous Java launch snapshots");
            }
        }
    }

    /// Build › Rebuild replaced the module outputs. The recorded snapshots were copied from
    /// the outputs before the clean and may hold classes it removed (a class moved to another
    /// package leaves its old file behind when jdtls wrote it), so none of them is reused:
    /// the next launch copies the rebuilt outputs.
    pub(crate) fn forget_reusable_snapshots(&mut self) {
        if let Err(error) = forget_reusable_snapshots(&self.cache) {
            tracing::warn!(%error, "Cannot invalidate Java launch snapshots");
        }
    }

    pub(super) fn selected_classpath(&self, test: bool) -> Option<Vec<PathBuf>> {
        let record = self.selected_record(test);
        let output: Outputs = serde_json::from_slice(&fs::read(record).ok()?).ok()?;
        let classpath = output.selected_classpath?;
        (output.snapshot.is_dir() && classpath.iter().all(|path| path.exists())).then_some(classpath)
    }

    fn selected_record(&self, test: bool) -> PathBuf {
        self.cache.join("java-launch/records").join(if test { "test.json" } else { "main.json" })
    }

    pub(super) fn save_selected_classpath(
        &mut self,
        test: bool,
        classpath: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<PathBuf>> {
        self.initialize();
        let record = self.selected_record(test);
        let snapshots = self.cache.join("java-launch/snapshots");
        fs::create_dir_all(&snapshots)?;
        let snapshot = tempfile::Builder::new().prefix("launch-").tempdir_in(snapshots)?;
        let mut originals = Vec::new();
        let mut paths = Vec::new();
        for path in std::env::split_paths(classpath) {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if path.is_dir() {
                let copy = snapshot.path().join(originals.len().to_string());
                ide_vfs::copy(&path, &copy)?;
                originals.push(path);
                paths.push(copy);
            } else {
                paths.push(path);
            }
        }
        let previous = fs::read(&record).ok().and_then(|bytes| serde_json::from_slice::<Outputs>(&bytes).ok());
        let output = Outputs {
            selected_classpath: Some(paths.clone()),
            fingerprint: None,
            snapshot: snapshot.path().to_owned(),
            originals,
            output_stamps: None,
            failure: None,
            authoritative: false,
        };
        write_record(&record, &output)?;
        let _ = snapshot.keep();
        if let Some(previous) = previous {
            self.unreferenced.push(previous.snapshot);
        }
        Ok(paths)
    }

    pub(super) fn build(
        &mut self,
        root: &Path,
        model: &ide_build::BuildModel,
        module: &Path,
        options: BuildOptions,
        local_repo: Option<PathBuf>,
        cancel: &CancellationToken,
    ) -> IdeResult<Outputs> {
        self.initialize();
        let BuildOptions { test, policy, rebuild_on_jdt_errors, members, events } = options;
        let mut lead = match self.prepare(root, model, module, test, policy, &local_repo, cancel)? {
            Ok(outputs) => return Ok(outputs),
            Err(pending) => pending,
        };
        if let Some((fingerprint, failure)) = self.failed.remove(&(module.to_path_buf(), test))
            && lead.before.as_ref() == Some(&fingerprint)
            && matches!(policy, BuildPolicy::Automatic | BuildPolicy::Make)
        {
            tracing::info!(module = %module.display(), "The shared Maven launch build failed for these inputs");
            return Err(IdeError::internal(failure));
        }
        // JDT can report errors from its own classpath while the last Maven snapshot is
        // still valid. Reuse that snapshot first; only a cache miss needs the expensive
        // clean rebuild that replaces JDT's error-stub classes.
        let policy = if rebuild_on_jdt_errors { BuildPolicy::Rebuild } else { policy };
        let mut joined = Vec::new();
        let mut rebuild = policy == BuildPolicy::Rebuild || lead.cleanup;
        let mut sinks: Vec<LaunchEvents> = events.into_iter().collect();
        for member in members {
            if let Err(pending) =
                self.prepare(root, model, &member.module, test, BuildPolicy::Make, &local_repo, cancel)?
            {
                rebuild |= member.rebuild_on_jdt_errors || pending.cleanup;
                sinks.extend(member.events);
                joined.push(pending);
            }
        }
        let modules: Vec<PathBuf> =
            std::iter::once(&lead).chain(&joined).map(|pending| pending.module.clone()).collect();
        if modules.len() > 1 {
            tracing::info!(?modules, "Building the launch modules in one Maven run");
        }
        let kind = if rebuild { compile::BuildKind::Rebuild } else { compile::BuildKind::Build };
        // Every launch waiting for this build follows it.
        let on_event = |event: BuildEvent| {
            for sink in &sinks {
                sink(event.clone());
            }
        };
        let mut built = compile::build_for_launches(root, model, &modules, test, kind, cancel, &on_event)?.into_iter();
        let lead_built = built.next().unwrap();
        for (pending, built) in joined.into_iter().zip(built) {
            match built.failure {
                Some(failure) => {
                    if let Some(before) = pending.before {
                        self.failed.insert((pending.module, test), (before, failure));
                    }
                }
                None => {
                    self.finish(root, model, pending, test, built.class_dirs, None, rebuild, &local_repo, cancel)?;
                }
            }
        }
        if let Some(failure) = &lead_built.failure {
            if policy != BuildPolicy::MakeAndContinueOnErrors {
                return Err(IdeError::internal(failure.clone()));
            }
            if let Some(mut previous) =
                lead.previous.take().filter(|p| (0..p.originals.len()).all(|i| p.snapshot.join(i.to_string()).is_dir()))
            {
                previous.fingerprint = None;
                previous.failure = lead_built.failure;
                write_record(&lead.record, &previous)?;
                return Ok(previous);
            }
        }
        self.finish(root, model, lead, test, lead_built.class_dirs, lead_built.failure, rebuild, &local_repo, cancel)
    }

    /// The reusable snapshot of `module` (`Ok`), else the module marked for a build (`Err`).
    #[allow(clippy::too_many_arguments)]
    fn prepare(
        &mut self,
        root: &Path,
        model: &ide_build::BuildModel,
        module: &Path,
        test: bool,
        policy: BuildPolicy,
        local_repo: &Option<PathBuf>,
        cancel: &CancellationToken,
    ) -> IdeResult<Result<Outputs, Pending>> {
        let record =
            record_path(root, &self.cache, module, test).ok_or_else(|| IdeError::internal("launch outside project"))?;
        let snapshots = self.cache.join("java-launch/snapshots");
        let mut before = fingerprint(root, model, module, test, local_repo, cancel)?;
        let previous = fs::read(&record).ok().and_then(|bytes| serde_json::from_slice::<Outputs>(&bytes).ok());
        let non_java = compile::launch_has_non_java_sources(root, model, module, test);
        let needs_cleanup = needs_cleanup(root, &self.cache, model, module, test);
        let removed_input = previous
            .as_ref()
            .and_then(|outputs| outputs.fingerprint.as_ref())
            .zip(before.as_ref())
            .is_some_and(|(previous, current)| previous.has_removed_input(current));
        let cleanup = (needs_cleanup && !non_java) || removed_input;
        // Timestamp-incremental builders (Maven, the Kotlin plugin) skip sources whose
        // mtime did not advance. An external edit that preserves both length and mtime
        // invalidates the fingerprint but would still compile to nothing below, and the
        // stale outputs would be re-recorded as fresh. Re-stamp those sources first so
        // the rebuild sees them; then re-scan so the record written afterwards matches.
        let restamp: Vec<PathBuf> = match (before.as_ref(), previous.as_ref().and_then(|o| o.fingerprint.as_ref())) {
            (Some(current), Some(recorded)) => recorded.mtime_preserved_edits(current),
            _ => Vec::new(),
        };
        if !restamp.is_empty() {
            let now = std::time::SystemTime::now();
            for rel in &restamp {
                let path = root.join(rel);
                if let Err(error) = fs::File::options().write(true).open(&path).and_then(|file| file.set_modified(now))
                {
                    tracing::debug!(path = %path.display(), %error, "Cannot re-stamp externally edited source");
                }
            }
            before = fingerprint(root, model, module, test, local_repo, cancel)?;
        }
        let classpath_dirs =
            model.maven.as_ref().map(|maven| compile::maven_classpath_output_dirs(root, maven, module, test));
        if let Some(outputs) = previous.as_ref()
            && policy != BuildPolicy::Rebuild
            && !cleanup
            && let Some(classpath_dirs) = &classpath_dirs
            && outputs.reusable(
                root,
                &before,
                &snapshots,
                classpath_dirs.iter().filter(|dir| dir.is_dir()).cloned(),
                cancel,
            )
            && !cancel.is_cancelled()
        {
            tracing::info!(module = %module.display(), test, "Reusing Maven launch snapshot");
            let mut outputs = previous.unwrap();
            outputs.authoritative = true;
            return Ok(Ok(outputs));
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // Preserve build ownership independently of the reusable snapshot. In particular,
        // a plain Java build that fails must not force delegation after the user disables it.
        delegation::remember(root, &self.cache, module, test, non_java || needs_cleanup)?;
        match fs::remove_file(&record) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        if let Some(previous) = &previous {
            self.unreferenced.push(previous.snapshot.clone());
        }
        // An old snapshot can contain outputs that are no longer on the launch classpath.
        let previous = previous.filter(|outputs| {
            classpath_dirs.is_some_and(|dirs| outputs.originals.iter().all(|dir| dirs.contains(dir)))
        });
        Ok(Err(Pending { module: module.to_path_buf(), record, before, previous, non_java, cleanup }))
    }

    /// Copies the built outputs of a prepared module into a new snapshot and records it
    /// when the build succeeded on inputs that did not change meanwhile.
    #[allow(clippy::too_many_arguments)]
    fn finish(
        &mut self,
        root: &Path,
        model: &ide_build::BuildModel,
        pending: Pending,
        test: bool,
        originals: Vec<PathBuf>,
        failure: Option<String>,
        authoritative: bool,
        local_repo: &Option<PathBuf>,
        cancel: &CancellationToken,
    ) -> IdeResult<Outputs> {
        let snapshots = self.cache.join("java-launch/snapshots");
        fs::create_dir_all(&snapshots)?;
        let snapshot = tempfile::Builder::new().prefix("launch-").tempdir_in(&snapshots)?.keep();
        // Retain every new snapshot even if copying or publishing its record fails.
        self.unreferenced.push(snapshot.clone());
        let scanned: Vec<_> = originals.iter().map(|dir| Contents::scan(dir, cancel)).collect();
        for (i, source) in originals.iter().enumerate() {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            ide_vfs::copy(source, &snapshot.join(i.to_string()))?;
        }
        let after = fingerprint(root, model, &pending.module, test, local_repo, cancel)?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // The fingerprint covers build inputs only. Another build (an external `mvn`) can
        // rewrite the outputs meanwhile without changing them (#5404): record the snapshot
        // only if the outputs held still through the copy and hold every module's classes.
        let copied: Option<Vec<Contents>> =
            (0..originals.len()).map(|i| Contents::scan(&snapshot.join(i.to_string()), cancel)).collect();
        let output_stamps: Option<Vec<OutputStamp>> = copied.as_ref().and_then(|copied| {
            originals
                .iter()
                .zip(&scanned)
                .zip(copied)
                .map(|((dir, before), copy)| {
                    let before = before.as_ref()?;
                    let live = Contents::scan(dir, cancel)?;
                    (live == *before && before.matches_copy(copy))
                        .then(|| OutputStamp { live: live.stamp(), snapshot_classes: copy.class_stamp() })
                })
                .collect()
        });
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let consistent = output_stamps.is_some();
        let complete = copied.as_ref().is_some_and(|copied| {
            compile::launch_required_class_dirs(root, model, &pending.module, test).iter().all(|dir| {
                originals.iter().position(|o| o == dir).is_some_and(|i| copied[i].classes().next().is_some())
            })
        });
        if failure.is_none() && !(consistent && complete) {
            tracing::warn!(
                module = %pending.module.display(),
                consistent,
                complete,
                "Maven outputs changed or lacked classes while copying the launch snapshot; it will not be reused"
            );
        }
        let mut outputs = Outputs {
            selected_classpath: None,
            fingerprint: None,
            snapshot,
            originals,
            output_stamps,
            failure,
            authoritative,
        };
        if outputs.failure.is_none()
            && consistent
            && complete
            && let Some((before, after)) = pending.before.zip(after)
            && before.same_inputs(&after, root, &outputs.originals)
        {
            outputs.fingerprint = Some(after);
            write_record(&pending.record, &outputs)?;
            self.unreferenced.retain(|path| path != &outputs.snapshot);
        }
        if outputs.failure.is_none() && authoritative {
            let mixed = pending.non_java || compile::launch_has_non_java_sources(root, model, &pending.module, test);
            delegation::cleaned(root, &self.cache, &pending.module, test, mixed)?;
        }
        Ok(outputs)
    }
}

/// The last successful Maven build of a launch without jdtls: its inputs and class folders.
#[derive(Serialize, Deserialize)]
struct BuildRecord {
    fingerprint: LaunchFingerprint,
    class_dirs: Vec<PathBuf>,
    /// [`compile::class_files_stamp`] of `class_dirs`.
    #[serde(default)]
    class_files: Option<String>,
}

fn build_record_path(root: &Path, cache: &Path, module: &Path, test: bool) -> Option<PathBuf> {
    let rel = module.strip_prefix(root).ok()?;
    Some(cache.join("java-launch/builds").join(rel).join(if test { "test.json" } else { "main.json" }))
}

/// The class folders of the last successful Maven build of a launch without jdtls, when its
/// inputs (`current`) haven't changed since and the folders still hold its classes: a restart
/// reuses them instead of running Maven again (#11389).
pub(super) fn unchanged_build(
    root: &Path,
    cache: &Path,
    module: &Path,
    test: bool,
    current: &LaunchFingerprint,
) -> Option<Vec<PathBuf>> {
    let bytes = fs::read(build_record_path(root, cache, module, test)?).ok()?;
    let record: BuildRecord = serde_json::from_slice(&bytes).ok()?;
    let filled = |dir: &PathBuf| fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_some());
    (!record.class_dirs.is_empty()
        && record.class_dirs.iter().all(filled)
        && record.fingerprint.same_inputs(current, root, &record.class_dirs)
        && record.class_files == Some(compile::class_files_stamp(&record.class_dirs)))
    .then_some(record.class_dirs)
}

/// Whether an input of the last Maven build of a launch without jdtls is gone from `current`:
/// Maven never deletes the copy of a deleted resource from `target/classes`, only a clean does.
pub(super) fn lost_input(root: &Path, cache: &Path, module: &Path, test: bool, current: &LaunchFingerprint) -> bool {
    build_record_path(root, cache, module, test)
        .and_then(|path| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<BuildRecord>(&bytes).ok())
        .is_some_and(|record| record.fingerprint.has_removed_input(current))
}

/// Records a Maven build of a launch without jdtls: `fingerprint` is that of its inputs.
/// `class_dirs` is empty when it failed or they changed while it ran; the record then only
/// serves [`lost_input`], not [`unchanged_build`].
pub(super) fn record_build(
    root: &Path,
    cache: &Path,
    module: &Path,
    test: bool,
    fingerprint: Option<LaunchFingerprint>,
    class_dirs: &[PathBuf],
) {
    let Some(path) = build_record_path(root, cache, module, test) else { return };
    let written = match fingerprint {
        Some(fingerprint) => {
            let class_files = Some(compile::class_files_stamp(class_dirs));
            let record = BuildRecord { fingerprint, class_dirs: class_dirs.to_vec(), class_files };
            write_record(&path, &record).map_err(|e| e.message)
        }
        None => match fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        },
    };
    if let Err(error) = written {
        tracing::debug!(path = %path.display(), %error, "Cannot record the Maven launch build");
    }
}

pub(super) fn fingerprint(
    root: &Path,
    model: &ide_build::BuildModel,
    module: &Path,
    test: bool,
    local_repo: &Option<PathBuf>,
    cancel: &CancellationToken,
) -> IdeResult<Option<LaunchFingerprint>> {
    match compile::launch_fingerprint(root, model, module, test, local_repo.clone(), cancel) {
        Ok(value) => Ok(value),
        Err(e) if cancel.is_cancelled() => Err(e),
        Err(e) => {
            tracing::debug!(error = %e, "Cannot fingerprint Maven launch; rebuilding");
            Ok(None)
        }
    }
}

fn write_record(record: &Path, outputs: &impl Serialize) -> IdeResult<()> {
    fs::create_dir_all(record.parent().unwrap())?;
    let mut file = tempfile::NamedTempFile::new_in(record.parent().unwrap())?;
    serde_json::to_writer(file.as_file_mut(), outputs).map_err(|e| IdeError::internal(e.to_string()))?;
    ide_core::replace::persist(file, record)?;
    Ok(())
}

impl Drop for Session {
    fn drop(&mut self) {
        // Recheck all records: another module or launch mode may reference a path.
        if let Ok(referenced) = referenced_snapshots(&self.cache) {
            let snapshots = self.cache.join("java-launch/snapshots");
            for path in &self.unreferenced {
                remove_unreferenced(path, &snapshots, &referenced);
            }
        }
    }
}

/// Clears the fingerprint of every launch record under `cache`, so no snapshot matches the
/// sources any more. Delegation ownership is stored separately and is not invalidated.
fn forget_reusable_snapshots(cache: &Path) -> std::io::Result<()> {
    let records = cache.join("java-launch/records");
    if !records.try_exists()? {
        return Ok(());
    }
    let mut pending = vec![records];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                pending.push(entry.path());
            } else if kind.is_file() && entry.path().extension().is_some_and(|ext| ext == "json") {
                let outputs: Option<Outputs> = serde_json::from_slice(&fs::read(entry.path())?).unwrap_or(None);
                if let Some(mut outputs) = outputs.filter(|o| o.fingerprint.is_some()) {
                    outputs.fingerprint = None;
                    write_record(&entry.path(), &outputs).map_err(|e| std::io::Error::other(e.message))?;
                }
            }
        }
    }
    Ok(())
}

fn referenced_snapshots(cache: &Path) -> std::io::Result<HashSet<PathBuf>> {
    let mut referenced = HashSet::new();
    let records = cache.join("java-launch/records");
    if !records.try_exists()? {
        return Ok(referenced);
    }
    let mut pending = vec![records];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                pending.push(entry.path());
            } else if kind.is_file() && entry.path().extension().is_some_and(|ext| ext == "json") {
                let outputs: Option<Outputs> = serde_json::from_slice(&fs::read(entry.path())?)?;
                if let Some(outputs) = outputs
                    && let Ok(path) = fs::canonicalize(outputs.snapshot)
                {
                    referenced.insert(path);
                }
            }
        }
    }
    Ok(referenced)
}

fn remove_unreferenced(path: &Path, snapshots: &Path, referenced: &HashSet<PathBuf>) {
    // Only real launch-* directories directly inside snapshots, never symlinks.
    if path.parent() != Some(snapshots)
        || !path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("launch-"))
        || !fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_dir())
    {
        return;
    }
    if let (Ok(path), Ok(snapshots)) = (fs::canonicalize(path), fs::canonicalize(snapshots))
        && path.parent() == Some(snapshots.as_path())
        && !referenced.contains(&path)
        && let Err(error) = fs::remove_dir_all(&path)
    {
        tracing::warn!(%error, path = %path.display(), "Cannot remove Java launch snapshot");
    }
}

fn sweep(cache: &Path) -> std::io::Result<()> {
    let referenced = referenced_snapshots(cache)?;
    let snapshots = cache.join("java-launch/snapshots");
    if snapshots.try_exists()? {
        for entry in fs::read_dir(&snapshots)? {
            remove_unreferenced(&entry?.path(), &snapshots, &referenced);
        }
    }
    Ok(())
}

#[cfg(test)]
mod delegation_tests {
    use super::*;

    fn fixture(root: &Path, mixed: bool) -> ide_build::BuildModel {
        let plugins = if mixed {
            "<build><plugins><plugin>\
             <groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-maven-plugin</artifactId>\
             </plugin></plugins></build>"
        } else {
            ""
        };
        let pom = format!(
            "<project><groupId>sample</groupId><artifactId>app</artifactId><version>1</version>{plugins}</project>"
        );
        fs::write(root.join("pom.xml"), pom).unwrap();
        fs::create_dir_all(root.join("src/main/java")).unwrap();
        fs::write(root.join("src/main/java/Main.java"), "java-source").unwrap();
        if mixed {
            fs::create_dir_all(root.join("src/main/kotlin")).unwrap();
            fs::write(root.join("src/main/kotlin/Extra.kt"), "mixed-source").unwrap();
        }
        // A synthetic Maven wrapper: no JDK, Maven installation or network required.
        #[cfg(windows)]
        fs::write(root.join("mvnw.cmd"), concat!(
            "@echo off\r\necho %*>>calls\r\n",
            "if exist fail-build exit /b 1\r\n",
            "for %%a in (%*) do if \"%%a\"==\"clean\" if exist target rmdir /s /q target\r\n",
            "if not exist target\\classes mkdir target\\classes\r\n",
            "copy /y src\\main\\java\\Main.java target\\classes\\Main.class >nul\r\n",
            "if exist src\\main\\resources\\app.properties copy /y src\\main\\resources\\app.properties target\\classes\\app.properties >nul\r\n",
            "if exist src\\main\\kotlin\\Extra.kt copy /y src\\main\\kotlin\\Extra.kt target\\classes\\Extra.class >nul\r\n",
            "if exist edit-during-build echo changed>>src\\main\\java\\Main.java\r\n",
            "if exist block-record (\r\n",
            "if not exist cache\\java-launch\\records mkdir cache\\java-launch\\records\r\n",
            "if exist cache\\java-launch\\records\\main.json del /q cache\\java-launch\\records\\main.json\r\n",
            "mkdir cache\\java-launch\\records\\main.json\r\n",
            ")\r\n",
            "exit /b 0\r\n",
        )).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = root.join("mvnw");
            fs::write(&script, concat!(
                "#!/bin/sh\nset -e\nprintf '%s\\n' \"$*\" >> calls\n",
                "if [ -f fail-build ]; then exit 1; fi\n",
                "for arg in \"$@\"; do if [ \"$arg\" = clean ]; then rm -rf target; fi; done\n",
                "mkdir -p target/classes\ncp src/main/java/Main.java target/classes/Main.class\n",
                "if [ -f src/main/resources/app.properties ]; then cp src/main/resources/app.properties target/classes/app.properties; fi\n",
                "if [ -f src/main/kotlin/Extra.kt ]; then cp src/main/kotlin/Extra.kt target/classes/Extra.class; fi\n",
                "if [ -f edit-during-build ]; then echo changed >> src/main/java/Main.java; fi\n",
                "if [ -f block-record ]; then\n",
                "mkdir -p cache/java-launch/records\nrm -f cache/java-launch/records/main.json\n",
                "mkdir cache/java-launch/records/main.json\nfi\n",
            )).unwrap();
            fs::set_permissions(script, fs::Permissions::from_mode(0o755)).unwrap();
        }
        ide_build::load(root, &root.join("cache"), None)
    }

    fn legacy(root: &Path, test: bool, bytes: &[u8]) {
        let record = record_path(root, &root.join("cache"), root, test).unwrap();
        fs::create_dir_all(record.parent().unwrap()).unwrap();
        fs::write(record, bytes).unwrap();
    }

    fn calls(root: &Path) -> Vec<String> {
        fs::read_to_string(root.join("calls")).unwrap_or_default().lines().map(str::to_owned).collect()
    }

    #[test]
    fn failed_record_publication_keeps_new_and_previous_snapshots_until_session_drop() {
        for has_previous in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            let model = fixture(root, false);
            let cache = root.join("cache");
            let cancel = CancellationToken::new();
            let mut session = Session::new(cache.clone());
            if has_previous {
                session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
            }
            fs::write(root.join("src/main/java/Main.java"), "edited-java-source").unwrap();
            fs::write(root.join("block-record"), "").unwrap();
            let error = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap_err();
            // Reach publication, rather than accepting an earlier wrapper/build failure.
            assert!(!error.message.starts_with("Build failed:"), "{error:?}");
            assert!(cache.join("java-launch/records/main.json").is_dir());
            assert_eq!(session.unreferenced.len(), if has_previous { 2 } else { 1 });
            let snapshots = session.unreferenced.clone();
            assert_eq!(
                fs::read_to_string(snapshots.last().unwrap().join("0/Main.class")).unwrap(),
                "edited-java-source"
            );
            assert!(snapshots.iter().all(|p| p.join("0/Main.class").is_file()));
            drop(session);
            assert!(snapshots.iter().all(|p| !p.exists()));
        }
    }

    #[test]
    fn null_record_without_outputs_does_not_keep_delegation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let cache = root.join("cache");
        let model = fixture(root, false);
        legacy(root, false, b"null");
        assert!(!needs_cleanup(root, &cache, &model, root, false));
        // The IDE's Java builder may produce outputs afterwards: migration must stick.
        fs::create_dir_all(root.join("target/classes")).unwrap();
        fs::write(root.join("target/classes/Main.class"), "java-output").unwrap();
        assert!(!needs_cleanup(root, &cache, &model, root, false));
        assert!(calls(root).is_empty());
    }

    #[test]
    fn plain_java_failures_and_unpublished_snapshots_do_not_require_maven() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root, false);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        fs::write(root.join("fail-build"), "").unwrap();
        assert!(session.build(root, &model, root, BuildOptions::default(), None, &cancel).is_err());
        assert!(!needs_cleanup(root, &cache, &model, root, false));
        fs::remove_file(root.join("fail-build")).unwrap();
        fs::write(root.join("edit-during-build"), "").unwrap();
        let outputs = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert!(outputs.fingerprint.is_none());
        assert!(!cache.join("java-launch/records/main.json").exists());
        assert!(!needs_cleanup(root, &cache, &model, root, false));
        // A valid snapshot is also not a reason to override the user's build preference.
        fs::remove_file(root.join("edit-during-build")).unwrap();
        session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert!(cache.join("java-launch/records/main.json").is_file());
        assert!(!needs_cleanup(root, &cache, &model, root, false));
    }

    #[test]
    fn legacy_null_or_damaged_records_with_outputs_are_cleaned_once() {
        for bytes in [b"null".as_slice(), b"{invalid".as_slice()] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            let model = fixture(root, false);
            let cache = root.join("cache");
            legacy(root, false, bytes);
            fs::create_dir_all(root.join("target/classes")).unwrap();
            fs::write(root.join("target/classes/Old.class"), "unknown-old-output").unwrap();
            assert!(needs_cleanup(root, &cache, &model, root, false));
            let mut session = Session::new(cache.clone());
            session.build(root, &model, root, BuildOptions::default(), None, &CancellationToken::new()).unwrap();
            drop(session);
            assert!(!root.join("target/classes/Old.class").exists());
            assert!(!needs_cleanup(root, &cache, &model, root, false));
            assert_eq!(calls(root).len(), 1);
            assert!(calls(root)[0].contains("clean"));
        }
    }

    #[test]
    fn a_legacy_reusable_snapshot_cannot_skip_pending_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root, false);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        let before = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        // Simulate a successful record written before ownership was tracked separately.
        fs::remove_file(cache.join("java-launch/delegation/main.json")).unwrap();
        assert!(needs_cleanup(root, &cache, &model, root, false));
        let after = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(before.snapshot, after.snapshot);
        assert_eq!(calls(root).len(), 2);
        assert!(calls(root)[1].contains("clean"));
        assert!(!needs_cleanup(root, &cache, &model, root, false));
    }

    #[test]
    fn mixed_cleanup_survives_failure_and_reopen_then_releases_delegation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root, true);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert!(root.join("target/classes/Extra.class").is_file());
        fs::remove_file(root.join("src/main/kotlin/Extra.kt")).unwrap();
        fs::write(root.join("fail-build"), "").unwrap();
        assert!(session.build(root, &model, root, BuildOptions::default(), None, &cancel).is_err());
        drop(session);
        assert!(needs_cleanup(root, &cache, &model, root, false));
        fs::remove_file(root.join("fail-build")).unwrap();
        let mut session = Session::new(cache.clone());
        session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert!(!root.join("target/classes/Extra.class").exists());
        assert!(!needs_cleanup(root, &cache, &model, root, false));
        assert_eq!(calls(root).len(), 3);
        assert!(calls(root)[1..].iter().all(|call| call.contains("clean")));
    }

    #[test]
    fn test_cleanup_does_not_force_a_main_launch_and_a_clean_test_build_releases_both_modes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root, false);
        let cache = root.join("cache");
        legacy(root, true, b"null");
        fs::create_dir_all(root.join("target/test-classes")).unwrap();
        fs::write(root.join("target/test-classes/OldTest.class"), "old-test-output").unwrap();
        assert!(!needs_cleanup(root, &cache, &model, root, false));
        assert!(needs_cleanup(root, &cache, &model, root, true));
        delegation::remember(root, &cache, root, false, true).unwrap();
        let mut session = Session::new(cache.clone());
        session
            .build(
                root,
                &model,
                root,
                BuildOptions { test: true, ..Default::default() },
                None,
                &CancellationToken::new(),
            )
            .unwrap();
        assert!(!needs_cleanup(root, &cache, &model, root, false));
        assert!(!needs_cleanup(root, &cache, &model, root, true));
        assert!(!root.join("target/test-classes/OldTest.class").exists());
    }

    #[test]
    fn a_failed_build_still_tells_which_inputs_are_gone() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let resource = root.join("src/main/resources/app.properties");
        fs::create_dir_all(resource.parent().unwrap()).unwrap();
        fs::write(&resource, "value=true").unwrap();
        let model = fixture(root, false);
        let cache = root.join("cache");
        let inputs = || fingerprint(root, &model, root, false, &None, &CancellationToken::new()).unwrap();
        let before = inputs().unwrap();

        record_build(root, &cache, root, false, Some(before.clone()), &[]);
        assert!(unchanged_build(root, &cache, root, false, &before).is_none());
        assert!(!lost_input(root, &cache, root, false, &before));
        fs::remove_file(&resource).unwrap();
        assert!(lost_input(root, &cache, root, false, &inputs().unwrap()));
    }

    #[test]
    fn deleted_maven_resource_forces_clean_before_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src/main/resources")).unwrap();
        fs::write(root.join("src/main/resources/app.properties"), "value=true").unwrap();
        let model = fixture(root, false);
        let cancel = CancellationToken::new();
        let mut session = Session::new(root.join("cache"));

        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(fs::read_to_string(first.snapshot.join("0/app.properties")).unwrap(), "value=true");

        fs::remove_file(root.join("src/main/resources/app.properties")).unwrap();
        let second = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(second.snapshot, first.snapshot);
        assert!(!second.snapshot.join("0/app.properties").exists());
        assert!(calls(root).last().is_some_and(|call| call.contains("clean")));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fixture(root: &Path) -> ide_build::BuildModel {
        fs::write(
            root.join("pom.xml"),
            "<project><groupId>demo</groupId><artifactId>app</artifactId><version>1</version>\
             <build><plugins><plugin>\
             <groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-maven-plugin</artifactId>\
             </plugin></plugins></build></project>",
        )
        .unwrap();
        let script = root.join("mvnw");
        fs::write(&script, "#!/bin/sh\necho build \"$@\" >> calls\nif [ -f src/main/kotlin/broken ]; then exit 1; fi\nmkdir -p target/classes\ncp src/main/kotlin/Main.kt target/classes/Main.class\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(root.join("src/main/kotlin")).unwrap();
        fs::write(root.join("src/main/kotlin/Main.kt"), "first").unwrap();
        ide_build::load(root, &root.join("cache"), None)
    }

    /// A reactor of `lib` and the applications `a` and `b` depending on it; the build script
    /// compiles every module and logs its arguments.
    fn reactor_fixture(root: &Path) -> ide_build::BuildModel {
        let pom = |artifact: &str, extra: &str| {
            format!(
                "<project><groupId>demo</groupId><artifactId>{artifact}</artifactId><version>1</version>{extra}</project>"
            )
        };
        fs::write(
            root.join("pom.xml"),
            pom(
                "root",
                "<packaging>pom</packaging><modules><module>lib</module><module>a</module><module>b</module></modules>",
            ),
        )
        .unwrap();
        let lib = "<dependencies><dependency><groupId>demo</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies>";
        for (module, extra) in [("lib", ""), ("a", lib), ("b", lib), ("other", "")] {
            fs::create_dir_all(root.join(module).join("src/main/java")).unwrap();
            fs::write(root.join(module).join("pom.xml"), pom(module, extra)).unwrap();
            fs::write(root.join(module).join("src/main/java/Main.java"), module).unwrap();
        }
        let script = root.join("mvnw");
        fs::write(&script, "#!/bin/sh\necho build \"$@\" >> calls\nif [ -f broken ]; then exit 1; fi\nfor m in lib a b; do mkdir -p $m/target/classes; cp $m/src/main/java/Main.java $m/target/classes/Main.class; done\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        ide_build::load(root, &root.join("cache"), None)
    }

    fn calls(root: &Path) -> Vec<String> {
        fs::read_to_string(root.join("calls")).unwrap_or_default().lines().map(str::to_owned).collect()
    }

    #[test]
    fn runtime_snapshot_excludes_provided_reactor_classes_and_is_reusable() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = reactor_fixture(root);
        let cache = root.join("cache");
        let module = root.join("a");
        let provided = root.join("lib/target/classes");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        let old = session.build(root, &model, &module, BuildOptions::default(), None, &cancel).unwrap();
        assert!(old.originals.contains(&provided));

        let pom = module.join("pom.xml");
        let text = fs::read_to_string(&pom).unwrap().replace("</dependency>", "<scope>provided</scope></dependency>");
        fs::write(pom, text).unwrap();
        let model = ide_build::load(root, &cache, None);
        fs::write(root.join("broken"), "").unwrap();
        let options = BuildOptions { policy: BuildPolicy::MakeAndContinueOnErrors, ..Default::default() };
        let failed = session.build(root, &model, &module, options, None, &cancel).unwrap();
        assert!(failed.failure.is_some());
        assert!(!failed.originals.contains(&provided));

        fs::remove_file(root.join("broken")).unwrap();
        let fresh = session.build(root, &model, &module, BuildOptions::default(), None, &cancel).unwrap();
        assert!(provided.join("Main.class").is_file());
        assert_eq!(fresh.originals, [module.join("target/classes")]);
        let reused = session.build(root, &model, &module, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(fresh.snapshot, reused.snapshot);
        assert_eq!(calls(root).len(), 3);
    }

    #[test]
    fn waiting_launches_of_one_reactor_share_one_maven_build() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = reactor_fixture(root);
        let cancel = CancellationToken::new();
        let mut session = Session::new(root.join("cache"));
        let (a, b) = (root.join("a"), root.join("b"));
        let with = |rebuild_on_jdt_errors: bool| BuildOptions {
            members: vec![Member { module: b.clone(), rebuild_on_jdt_errors, events: None }],
            ..Default::default()
        };
        // The lead's and the member's launches both follow the shared build.
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = |name: &'static str| -> LaunchEvents {
            let seen = seen.clone();
            Arc::new(move |event| {
                if let BuildEvent::Step { command, .. } = event {
                    seen.lock().push(format!("{name}: {command}"));
                }
            })
        };
        let options = BuildOptions {
            members: vec![Member { module: b.clone(), rebuild_on_jdt_errors: false, events: Some(sink("b")) }],
            events: Some(sink("a")),
            ..Default::default()
        };
        let lead = session.build(root, &model, &a, options, None, &cancel).unwrap();
        let seen = seen.lock().clone();
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert!(
            seen[0].starts_with("a: ") && seen[1].starts_with("b: ") && seen[0].contains("-pl a,b -am"),
            "{seen:?}"
        );
        assert_eq!(fs::read_to_string(lead.snapshot.join("0/Main.class")).unwrap(), "a");
        assert_eq!(fs::read_to_string(lead.snapshot.join("1/Main.class")).unwrap(), "lib");
        // b's own launch runs from the snapshot the shared build recorded for it.
        let member = session.build(root, &model, &b, BuildOptions::default(), None, &cancel).unwrap();
        assert!(member.authoritative);
        assert_eq!(fs::read_to_string(member.snapshot.join("0/Main.class")).unwrap(), "b");
        assert_eq!(calls(root).len(), 1);
        assert!(
            calls(root)[0].contains("-pl a,b -am") && calls(root)[0].ends_with(" process-classes"),
            "{:?}",
            calls(root)
        );
        // A member whose JDT errors call for a clean build makes the shared build a rebuild.
        fs::write(root.join("lib/src/main/java/Main.java"), "lib 2").unwrap();
        session.build(root, &model, &a, with(true), None, &cancel).unwrap();
        assert!(calls(root)[1].contains("-pl a,b -am clean process-classes"), "{:?}", calls(root));
        let member = session.build(root, &model, &b, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(fs::read_to_string(member.snapshot.join("1/Main.class")).unwrap(), "lib 2");
        assert_eq!(calls(root).len(), 2);
        // A failed shared build fails the member's launch without running Maven again,
        // once: unchanged inputs built on their own afterwards fail in their own build.
        fs::write(root.join("lib/src/main/java/Main.java"), "lib 3").unwrap();
        fs::write(root.join("broken"), "").unwrap();
        assert!(session.build(root, &model, &a, with(false), None, &cancel).is_err());
        let failure = session.build(root, &model, &b, BuildOptions::default(), None, &cancel).unwrap_err();
        assert!(failure.message.contains("Build failed"), "{failure:?}");
        assert_eq!(calls(root).len(), 3);
        assert!(session.build(root, &model, &b, BuildOptions::default(), None, &cancel).is_err());
        assert_eq!(calls(root).len(), 4);
        assert!(calls(root)[3].contains("-pl b -am"));
        // With nothing waiting, a launch builds just its own module, as before.
        fs::remove_file(root.join("broken")).unwrap();
        session.build(root, &model, &a, BuildOptions::default(), None, &cancel).unwrap();
        assert!(calls(root)[4].contains("-pl a -am process-classes"), "{:?}", calls(root));
    }

    #[test]
    fn only_incremental_launches_of_the_same_reactor_and_scope_join_a_build() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = reactor_fixture(root);
        let waiting = Waiting::default();
        let lead = waiting.add(root.join("a"), false, BuildPolicy::Automatic, None);
        let _guards = [
            waiting.add(root.join("b"), false, BuildPolicy::Make, None),
            waiting.add(root.join("lib"), false, BuildPolicy::Automatic, None),
            waiting.add(root.join("b"), false, BuildPolicy::Automatic, None),
            waiting.add(root.join("a"), false, BuildPolicy::Automatic, None),
            waiting.add(root.join("lib"), true, BuildPolicy::Automatic, None),
            waiting.add(root.join("lib"), false, BuildPolicy::Rebuild, None),
            waiting.add(root.join("lib"), false, BuildPolicy::MakeAndContinueOnErrors, None),
            waiting.add(root.join("lib"), false, BuildPolicy::NoBuild, None),
            waiting.add(root.join("other"), false, BuildPolicy::Automatic, None),
        ];
        let join = |prefer_maven| {
            super::super::joining_launches(
                root,
                &root.join("cache"),
                &model,
                &root.join("a"),
                false,
                lead.others(),
                prefer_maven,
            )
            .into_iter()
            .map(|l| l.module.strip_prefix(root).unwrap().to_path_buf())
            .collect::<Vec<_>>()
        };
        assert_eq!(join(true), [PathBuf::from("b"), PathBuf::from("lib")]);
        // Without "Delegate to Maven", these Java-only modules build with the language server.
        assert!(join(false).is_empty());
        drop(_guards);
        assert!(lead.others().is_empty());
    }

    /// Like [`fixture`], but the build script skips sources whose mtime did not advance,
    /// mirroring Maven's (and the Kotlin plugin's) timestamp-incremental compilation.
    fn fixture_timestamp_incremental(root: &Path) -> ide_build::BuildModel {
        fs::write(
            root.join("pom.xml"),
            "<project><groupId>demo</groupId><artifactId>app</artifactId><version>1</version>\
             <build><plugins><plugin>\
             <groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-maven-plugin</artifactId>\
             </plugin></plugins></build></project>",
        )
        .unwrap();
        let script = root.join("mvnw");
        fs::write(&script, "#!/bin/sh\necho build \"$@\" >> calls\nif [ -f src/main/kotlin/broken ]; then exit 1; fi\nmkdir -p target/classes\nif [ ! -f target/classes/Main.class ] || [ src/main/kotlin/Main.kt -nt target/classes/Main.class ]; then\ncp src/main/kotlin/Main.kt target/classes/Main.class\nfi\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(root.join("src/main/kotlin")).unwrap();
        fs::write(root.join("src/main/kotlin/Main.kt"), "first").unwrap();
        ide_build::load(root, &root.join("cache"), None)
    }

    #[test]
    fn rebuild_bypasses_snapshots_and_error_continuation_retains_previous_classes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cancel = CancellationToken::new();
        let mut session = Session::new(root.join("cache"));
        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        let rebuilt = session
            .build(
                root,
                &model,
                root,
                BuildOptions { policy: BuildPolicy::Rebuild, ..Default::default() },
                None,
                &cancel,
            )
            .unwrap();
        assert_ne!(first.snapshot, rebuilt.snapshot);
        assert_eq!(fs::read_to_string(root.join("calls")).unwrap().lines().count(), 2);
        assert!(fs::read_to_string(root.join("calls")).unwrap().lines().last().unwrap().contains("clean"));
        fs::write(root.join("src/main/kotlin/broken"), "broken").unwrap();
        let continued = session
            .build(
                root,
                &model,
                root,
                BuildOptions { policy: BuildPolicy::MakeAndContinueOnErrors, ..Default::default() },
                None,
                &cancel,
            )
            .unwrap();
        assert_eq!(continued.snapshot, rebuilt.snapshot);
        assert!(continued.failure.unwrap().contains("Build failed"));
        assert_eq!(fs::read_to_string(continued.snapshot.join("0/Main.class")).unwrap(), "first");
        let again = session
            .build(
                root,
                &model,
                root,
                BuildOptions { policy: BuildPolicy::MakeAndContinueOnErrors, ..Default::default() },
                None,
                &cancel,
            )
            .unwrap();
        assert_eq!(again.snapshot, rebuilt.snapshot);
        assert!(again.failure.is_some());
        cancel.cancel();
        assert_eq!(
            session
                .build(
                    root,
                    &model,
                    root,
                    BuildOptions { policy: BuildPolicy::MakeAndContinueOnErrors, ..Default::default() },
                    None,
                    &cancel
                )
                .unwrap_err()
                .kind,
            ide_core::error::ErrorKind::Cancelled
        );
    }

    #[test]
    fn a_menu_rebuild_stops_reusing_snapshots_that_hold_removed_classes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cancel = CancellationToken::new();
        // A class jdtls wrote for a source since moved to another package; an incremental
        // Maven build leaves it in target/classes.
        fs::create_dir_all(root.join("target/classes")).unwrap();
        fs::write(root.join("target/classes/Stale.class"), "stale").unwrap();
        let mut session = Session::new(root.join("cache"));
        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert!(first.snapshot.join("0/Stale.class").is_file());
        let reused = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(reused.snapshot, first.snapshot);

        // Build › Rebuild cleans the outputs and compiles again.
        fs::remove_file(root.join("target/classes/Stale.class")).unwrap();
        session.forget_reusable_snapshots();
        assert!(needs_cleanup(root, &root.join("cache"), &model, root, false));
        let next = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(next.snapshot, first.snapshot);
        assert!(!next.snapshot.join("0/Stale.class").exists());
        assert!(next.snapshot.join("0/Main.class").is_file());
        let again = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(again.snapshot, next.snapshot);
    }

    #[test]
    fn jdt_errors_reuse_an_unchanged_snapshot_and_rebuild_only_on_a_cache_miss() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cancel = CancellationToken::new();
        let mut session = Session::new(root.join("cache"));
        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert!(!first.authoritative);

        let reused = session
            .build(
                root,
                &model,
                root,
                BuildOptions { rebuild_on_jdt_errors: true, ..Default::default() },
                None,
                &cancel,
            )
            .unwrap();
        assert_eq!(reused.snapshot, first.snapshot);
        assert!(reused.authoritative);
        assert_eq!(fs::read_to_string(root.join("calls")).unwrap().lines().count(), 1);

        fs::write(root.join("target/classes/Main.class"), "JDT stub").unwrap();
        let rebuilt = session
            .build(
                root,
                &model,
                root,
                BuildOptions { rebuild_on_jdt_errors: true, ..Default::default() },
                None,
                &cancel,
            )
            .unwrap();
        assert_ne!(rebuilt.snapshot, first.snapshot);
        assert!(rebuilt.authoritative);
        assert_eq!(fs::read_to_string(rebuilt.snapshot.join("0/Main.class")).unwrap(), "first");
        let calls = fs::read_to_string(root.join("calls")).unwrap();
        assert_eq!(calls.lines().count(), 2);
        assert!(calls.lines().last().unwrap().contains("clean"));
    }

    #[test]
    fn successful_snapshots_reuse_across_close_and_rebuild_for_changes_missing_outputs_or_failure() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        let mut build = || session.build(root, &model, root, BuildOptions::default(), None, &cancel);
        let first = build().unwrap();
        let snapshot = first.snapshot.clone();
        drop(first);
        // Dropping an Outputs value leaves the persisted snapshot reusable.
        let second = build().unwrap();
        assert_eq!(snapshot, second.snapshot);
        assert_eq!(fs::read_to_string(root.join("calls")).unwrap().lines().count(), 1);
        assert_eq!(fs::read_to_string(snapshot.join("0/Main.class")).unwrap(), "first");
        fs::write(root.join("src/main/kotlin/Main.kt"), "updated").unwrap();
        let updated = build().unwrap();
        assert_ne!(snapshot, updated.snapshot);
        assert_eq!(fs::read_to_string(updated.snapshot.join("0/Main.class")).unwrap(), "updated");
        assert!(snapshot.join("0/Main.class").is_file(), "previous JVMs may still load it");
        fs::remove_dir_all(updated.snapshot.join("0")).unwrap();
        let rebuilt = build().unwrap();
        assert_ne!(rebuilt.snapshot, updated.snapshot);
        fs::write(root.join("src/main/kotlin/broken"), "broken").unwrap();
        assert!(build().is_err());
        assert!(!cache.join("java-launch/records/main.json").exists());
        fs::remove_file(root.join("src/main/kotlin/broken")).unwrap();
        assert_ne!(rebuilt.snapshot, build().unwrap().snapshot, "a failed build invalidates success");
        cancel.cancel();
        assert!(build().is_err());
        assert_eq!(fs::read_to_string(root.join("calls")).unwrap().lines().count(), 5);
    }
    /// An external tool (e.g. an AI code editor) rewrites a source file with the same byte
    /// length and preserves its mtime. The `(length, mtime)` fingerprint reads that as
    /// "unchanged" and would reuse the stale snapshot; the content hash must catch it.
    #[test]
    fn external_edit_preserving_length_and_mtime_rebuilds_the_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(fs::read_to_string(first.snapshot.join("0/Main.class")).unwrap(), "first");

        let source = root.join("src/main/kotlin/Main.kt");
        let mtime = fs::metadata(&source).unwrap().modified().unwrap();
        fs::write(&source, "other").unwrap(); // 5 bytes, same length as "first"
        fs::File::options().write(true).open(&source).unwrap().set_modified(mtime).unwrap();
        let rebuilt = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(rebuilt.snapshot, first.snapshot, "a same-length, same-mtime content change must rebuild");
        assert_eq!(fs::read_to_string(rebuilt.snapshot.join("0/Main.class")).unwrap(), "other");
    }

    #[test]
    fn restart_after_mtime_preserving_external_edit_actually_recompiles() {
        // The content hash triggers a rebuild for a same-length, same-mtime external
        // edit, but a timestamp-incremental builder (real Maven) would still compile
        // nothing and the stale snapshot would be re-recorded as fresh. Dropping the
        // session simulates the IDE restart from the report.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture_timestamp_incremental(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(fs::read_to_string(first.snapshot.join("0/Main.class")).unwrap(), "first");
        // Pin the old output's mtime so the `-nt` check below is deterministic even on
        // coarse-granularity filesystems.
        fs::File::options()
            .write(true)
            .open(root.join("target/classes/Main.class"))
            .unwrap()
            .set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(42))
            .unwrap();
        drop(session);

        let source = root.join("src/main/kotlin/Main.kt");
        let mtime = fs::metadata(&source).unwrap().modified().unwrap();
        fs::write(&source, "other").unwrap(); // 5 bytes, same length as "first"
        fs::File::options().write(true).open(&source).unwrap().set_modified(mtime).unwrap();

        let mut session = Session::new(cache.clone());
        let rebuilt = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(rebuilt.snapshot, first.snapshot);
        assert_eq!(
            fs::read_to_string(rebuilt.snapshot.join("0/Main.class")).unwrap(),
            "other",
            "the re-stamped source must actually recompile instead of re-recording stale outputs"
        );
    }

    #[test]
    fn session_drop_removes_superseded_snapshots_and_preserves_records_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        fs::write(root.join("src/main/kotlin/Main.kt"), "updated").unwrap();
        let second = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert!(first.snapshot.is_dir());
        assert!(second.snapshot.is_dir());
        // Another mode can keep a superseded snapshot alive.
        let test_record = cache.join("java-launch/records/nested/test.json");
        fs::create_dir_all(test_record.parent().unwrap()).unwrap();
        fs::write(&test_record, serde_json::to_vec(&first).unwrap()).unwrap();
        drop(session);
        assert!(first.snapshot.is_dir());
        assert!(second.snapshot.is_dir());
        let mut session = Session::new(cache.clone());
        let reused = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(reused.snapshot, second.snapshot);
        fs::write(root.join("src/main/kotlin/Main.kt"), "third version").unwrap();
        let third = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert!(second.snapshot.is_dir());
        drop(session);
        assert!(!second.snapshot.exists());
        assert!(first.snapshot.is_dir());
        assert!(third.snapshot.is_dir());
        assert_eq!(fs::read_to_string(root.join("calls")).unwrap().lines().count(), 3);
    }

    #[test]
    fn initial_sweep_only_removes_unreferenced_direct_snapshot_directories() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache");
        let snapshots = cache.join("java-launch/snapshots");
        let retained = snapshots.join("launch-retained");
        let orphan = snapshots.join("launch-orphan");
        let other = snapshots.join("other");
        let nested = other.join("launch-nested");
        let outside = dir.path().join("launch-outside");
        for path in [&retained, &orphan, &nested, &outside] {
            fs::create_dir_all(path).unwrap();
        }
        fs::write(outside.join("classes"), "keep").unwrap();
        std::os::unix::fs::symlink(&outside, snapshots.join("launch-link")).unwrap();
        fs::write(snapshots.join("launch-file"), "keep").unwrap();
        let record = cache.join("java-launch/records/deep/module/test.json");
        fs::create_dir_all(record.parent().unwrap()).unwrap();
        let outputs = Outputs {
            selected_classpath: None,
            fingerprint: None,
            snapshot: retained.clone(),
            originals: Vec::new(),
            output_stamps: None,
            failure: None,
            authoritative: false,
        };
        fs::write(record, serde_json::to_vec(&outputs).unwrap()).unwrap();
        let mut session = Session::new(cache);
        session.initialize();
        assert!(!orphan.exists());
        assert!(retained.is_dir());
        assert!(nested.is_dir());
        assert!(outside.join("classes").is_file());
        assert!(snapshots.join("launch-link").is_symlink());
        assert!(snapshots.join("launch-file").is_file());
        // Initialization must not sweep snapshots still in use by this session.
        fs::create_dir_all(&orphan).unwrap();
        session.initialize();
        assert!(orphan.is_dir());
        session.unreferenced.extend([outside.clone(), snapshots.join("../../launch-outside"), nested]);
        drop(session);
        assert!(outside.join("classes").is_file());
        assert!(other.join("launch-nested").is_dir());
    }

    #[test]
    fn failed_record_publish_retains_snapshot_until_session_drop() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let script = root.join("mvnw");
        let mut text = fs::read_to_string(&script).unwrap();
        // Snapshot invalidation no longer writes a null record or creates its parent.
        // Arrange a publish failure independently of that earlier implementation detail.
        text.push_str("mkdir -p cache/java-launch/records\nrm -f cache/java-launch/records/main.json\nmkdir cache/java-launch/records/main.json\n");
        fs::write(script, text).unwrap();
        let cache = root.join("cache");
        let mut session = Session::new(cache.clone());
        let error =
            session.build(root, &model, root, BuildOptions::default(), None, &CancellationToken::new()).unwrap_err();
        assert!(!error.message.starts_with("Build failed:"), "{error:?}");
        assert!(cache.join("java-launch/records/main.json").is_dir());
        assert_eq!(session.unreferenced.len(), 1);
        let snapshot = session.unreferenced[0].clone();
        assert!(snapshot.join("0/Main.class").is_file());
        drop(session);
        assert!(!snapshot.exists());
    }

    #[test]
    fn edits_during_build_do_not_publish_a_success_record() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let script = root.join("mvnw");
        let mut text = fs::read_to_string(&script).unwrap();
        text.push_str("echo edited-during-build >> src/main/kotlin/Main.kt\n");
        fs::write(script, text).unwrap();
        let cache = root.join("cache");
        let mut session = Session::new(cache.clone());
        let outputs =
            session.build(root, &model, root, BuildOptions::default(), None, &CancellationToken::new()).unwrap();
        assert!(outputs.fingerprint.is_none());
        assert!(!cache.join("java-launch/records/main.json").exists());
        assert!(outputs.snapshot.join("0/Main.class").is_file());
        drop(session);
        assert!(!outputs.snapshot.exists());
    }

    /// An external `mvn` removes a dependency module's classes (`clean`) while this launch
    /// builds and copies the outputs, and compiles them again only after the copy (#5404).
    /// The sources never change, so only the copied outputs can tell the snapshot is broken.
    fn assert_outputs_cleaned_by_an_external_build_are_not_reused(clean: &str) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = reactor_fixture(root);
        let script = root.join("mvnw");
        let mut text = fs::read_to_string(&script).unwrap();
        text.push_str("echo resource > lib/target/classes/app.yml\n");
        text.push_str(&format!("if [ -f external-build ]; then {clean}; fi\n"));
        fs::write(&script, text).unwrap();
        let cancel = CancellationToken::new();
        let mut session = Session::new(root.join("cache"));
        let a = root.join("a");
        fs::write(root.join("external-build"), "").unwrap();
        let first = session.build(root, &model, &a, BuildOptions::default(), None, &cancel).unwrap();
        assert!(!first.snapshot.join("1/Main.class").exists());
        // The external build finished: the classes are complete again, sources unchanged.
        fs::remove_file(root.join("external-build")).unwrap();
        fs::create_dir_all(root.join("lib/target/classes")).unwrap();
        fs::write(root.join("lib/target/classes/Main.class"), "lib").unwrap();
        let second = session.build(root, &model, &a, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(second.snapshot, first.snapshot, "the incomplete snapshot must not be reused");
        assert_eq!(fs::read_to_string(second.snapshot.join("1/Main.class")).unwrap(), "lib");
        assert_eq!(calls(root).len(), 2);
        let third = session.build(root, &model, &a, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(third.snapshot, second.snapshot, "a complete snapshot is reused");
        assert_eq!(calls(root).len(), 2);
    }

    #[test]
    fn a_snapshot_of_classes_cleaned_by_an_external_build_is_not_reused() {
        assert_outputs_cleaned_by_an_external_build_are_not_reused("rm lib/target/classes/Main.class");
    }

    #[test]
    fn a_snapshot_missing_an_output_directory_removed_by_an_external_build_is_not_reused() {
        assert_outputs_cleaned_by_an_external_build_are_not_reused("rm -r lib/target/classes");
    }

    #[test]
    fn a_partially_recompiled_dependency_snapshot_is_not_reused() {
        assert_outputs_cleaned_by_an_external_build_are_not_reused(
            "echo other > lib/target/classes/Other.class; rm lib/target/classes/Main.class",
        );
    }

    #[test]
    fn a_new_output_directory_invalidates_a_test_launch_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cancel = CancellationToken::new();
        let mut session = Session::new(root.join("cache"));
        let mut build =
            || session.build(root, &model, root, BuildOptions { test: true, ..Default::default() }, None, &cancel);
        let first = build().unwrap();
        assert_eq!(first.originals, [root.join("target/classes")]);
        fs::create_dir_all(root.join("target/test-classes")).unwrap();
        fs::write(root.join("target/test-classes/GeneratedTest.class"), "test").unwrap();
        let second = build().unwrap();
        assert_ne!(first.snapshot, second.snapshot);
        assert!(second.snapshot.join("0/GeneratedTest.class").is_file());
        assert_eq!(second.snapshot, build().unwrap().snapshot);
        assert_eq!(calls(root).len(), 2);
    }

    #[test]
    fn a_record_without_output_stamps_is_rebuilt_once() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cancel = CancellationToken::new();
        let mut session = Session::new(root.join("cache"));
        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        // A count-only record may still hold a partial copy.
        let record = root.join("cache/java-launch/records/main.json");
        let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
        json.as_object_mut().unwrap().remove("output_stamps").unwrap();
        json["contents"] = serde_json::json!([{ "files": 1, "bytes": 5, "classes": 1 }]);
        fs::write(&record, serde_json::to_vec(&json).unwrap()).unwrap();
        let rebuilt = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(rebuilt.snapshot, first.snapshot);
        let reused = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(reused.snapshot, rebuilt.snapshot);
        // A file the launched app wrote under its classpath root keeps the snapshot.
        fs::write(reused.snapshot.join("0/app.log"), "log").unwrap();
        let kept = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_eq!(kept.snapshot, reused.snapshot);
        // A snapshot that lost a class since it was recorded is rebuilt.
        fs::remove_file(reused.snapshot.join("0/Main.class")).unwrap();
        let again = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(again.snapshot, reused.snapshot);
        assert_eq!(calls(root).len(), 3);
    }

    #[test]
    fn contents_tell_a_rewritten_output_from_its_copy() {
        let dir = tempfile::tempdir().unwrap();
        let classes = dir.path().join("classes");
        let cancel = CancellationToken::new();
        let scan = |path: &Path| Contents::scan(path, &cancel);
        fs::create_dir_all(classes.join("pkg")).unwrap();
        fs::write(classes.join("pkg/A.class"), "a").unwrap();
        fs::write(classes.join("app.yml"), "yml").unwrap();
        let class = fs::File::options().write(true).open(classes.join("pkg/A.class")).unwrap();
        let resource = fs::File::options().write(true).open(classes.join("app.yml")).unwrap();
        let before = SystemTime::now();
        resource.set_modified(before + std::time::Duration::from_secs(10)).unwrap();
        let contents = scan(&classes).unwrap();
        ide_vfs::copy(&classes, &dir.path().join("copy")).unwrap();
        assert!(contents.matches_copy(&scan(&dir.path().join("copy")).unwrap()));
        // A rewrite can preserve both the class file's size and the tree's newest mtime.
        class.set_modified(before + std::time::Duration::from_secs(1)).unwrap();
        let rewritten = scan(&classes).unwrap();
        assert!(contents.matches_copy(&rewritten));
        assert_ne!(rewritten.stamp(), contents.stamp());
        fs::rename(classes.join("pkg/A.class"), classes.join("pkg/B.class")).unwrap();
        let renamed = scan(&classes).unwrap();
        assert!(!rewritten.matches_copy(&renamed));
        assert_ne!(renamed.stamp(), rewritten.stamp());
        assert!(scan(&dir.path().join("missing")).is_none());
    }

    #[test]
    fn deleting_the_last_mixed_source_keeps_maven_delegation_after_failure() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let mut session = Session::new(cache.clone());
        let first = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        fs::remove_file(root.join("src/main/kotlin/Main.kt")).unwrap();
        assert!(!compile::launch_has_non_java_sources(root, &model, root, false));
        assert!(needs_cleanup(root, &cache, &model, root, false));
        assert!(session.build(root, &model, root, BuildOptions::default(), None, &cancel).is_err());
        assert!(needs_cleanup(root, &cache, &model, root, false));
        fs::write(root.join("src/main/kotlin/Main.kt"), "restored").unwrap();
        let restored = session.build(root, &model, root, BuildOptions::default(), None, &cancel).unwrap();
        assert_ne!(first.snapshot, restored.snapshot);
    }
}
