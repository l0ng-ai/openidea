//! HotSwap of a java-debug session whose program runs classes the IDE's build (or the build tool)
//! compiled. java-debug's own `redefineClasses` follows the builds of JDT, whose classes differ
//! from javac's (lambda names), so the JVM refuses them.

use crate::session::Session;
use crate::{HotSwapResult, jvm_memory};
use ide_core::{IdeError, IdeResult};
use ide_jvm_inspect::{ClassRedefiner, RedefinedClasses};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

/// java-debug reports this after a successful reload: active frames keep the old code.
const OBSOLETE_METHODS: &str = "JVM contains obsolete methods";

#[derive(Clone, Copy, PartialEq)]
struct Stamp {
    modified: SystemTime,
    len: u64,
    hash: u64,
}

/// Class file (relative to its output folder) → what was there when the program loaded it.
type Classes = HashMap<PathBuf, Stamp>;

/// What the program runs, to tell which classes a build changed.
pub(crate) struct HotSwap {
    started: SystemTime,
    output_dirs: Vec<PathBuf>,
    /// `None` until a reload in a session that attached: what its JVM loaded is not known.
    loaded: Option<Classes>,
}

impl Default for HotSwap {
    fn default() -> Self {
        Self { started: SystemTime::now(), output_dirs: Vec::new(), loaded: None }
    }
}

impl HotSwap {
    /// The class files that differ from the loaded ones, and the outputs as they are now.
    fn changed(&self, dirs: &[PathBuf], written: &[PathBuf]) -> std::io::Result<(Vec<PathBuf>, Classes)> {
        let mut now = Classes::new();
        let mut changed = Vec::new();
        for dir in dirs {
            let mut files = Vec::new();
            class_files(dir, &mut files)?;
            for file in files {
                let relative = file.strip_prefix(dir).unwrap_or(&file).to_path_buf();
                // The first folder wins, as on the class path.
                if now.contains_key(&relative) {
                    continue;
                }
                let before = self.loaded.as_ref().and_then(|l| l.get(&relative));
                let stamp = stamp(&file, before)?;
                let differs = match &self.loaded {
                    Some(_) => before.is_none_or(|b| b.hash != stamp.hash || b.len != stamp.len),
                    None if !written.is_empty() => written.contains(&file),
                    None => stamp.modified > self.started,
                };
                if differs {
                    changed.push(file);
                }
                now.insert(relative, stamp);
            }
        }
        Ok((changed, now))
    }
}

fn class_files(dir: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
    // A module without classes has no output folder; a library's jar can be listed too.
    if !dir.is_dir() {
        return Ok(());
    }
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            class_files(&path, out)?;
        } else if path.extension().is_some_and(|e| e == "class") {
            out.push(path);
        }
    }
    Ok(())
}

/// Reads the file only when its time or size differs from `before`.
fn stamp(file: &Path, before: Option<&Stamp>) -> std::io::Result<Stamp> {
    let meta = file.metadata()?;
    let (modified, len) = (meta.modified()?, meta.len());
    if let Some(before) = before.filter(|b| b.modified == modified && b.len == len) {
        return Ok(*before);
    }
    let mut hasher = DefaultHasher::new();
    std::fs::read(file)?.hash(&mut hasher);
    Ok(Stamp { modified, len, hash: hasher.finish() })
}

/// Records the classes of a launch's class path, without holding the launch back: a reload waits
/// for it. They can be copies of `output_dirs`, which a build writes.
pub(crate) async fn record_launch(s: &Session, class_paths: Vec<PathBuf>, output_dirs: Vec<PathBuf>) {
    if output_dirs.is_empty() {
        return;
    }
    let mut state = s.hot_swap.clone().lock_owned().await;
    tokio::task::spawn_blocking(move || {
        state.output_dirs = output_dirs;
        match state.changed(&class_paths, &[]) {
            Ok((_, now)) => state.loaded = Some(now),
            Err(e) => tracing::debug!("recording the launched classes: {e}"),
        }
    });
}

pub(crate) fn set_redefiner(s: &Session, redefiner: Arc<dyn ClassRedefiner>) {
    *s.class_redefiner.lock() = Some(redefiner);
}

/// Reloads what changed in the outputs the program runs; `None` when no build of the IDE's is
/// known for the session, and java-debug follows JDT's builds.
pub(crate) async fn redefine(
    s: &Session,
    output_dirs: Vec<PathBuf>,
    written: Vec<PathBuf>,
) -> IdeResult<Option<HotSwapResult>> {
    let state = s.hot_swap.clone().lock_owned().await;
    let dirs = if output_dirs.is_empty() { state.output_dirs.clone() } else { output_dirs };
    if dirs.is_empty() {
        return Ok(None);
    }
    let redefiner = s
        .class_redefiner
        .lock()
        .clone()
        .ok_or_else(|| IdeError::unavailable("the Java language server of this debug session is not running"))?;
    let (mut state, dirs, scanned) = tokio::task::spawn_blocking(move || {
        let scanned = state.changed(&dirs, &written);
        (state, dirs, scanned)
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?;
    let (changed, now) = scanned?;
    let reloaded = if changed.is_empty() {
        RedefinedClasses { classes: Vec::new(), error: None }
    } else {
        let target = jvm_memory::vm_target(s);
        tokio::select! {
            result = redefiner.redefine(&target, &changed) => {
                result.map_err(|e| IdeError::unavailable(format!("cannot reload classes: {e}")))?
            }
            () = s.ended.cancelled() => return Err(IdeError::unavailable("the debug session ended")),
        }
    };
    let refused = reloaded.error.as_deref().is_some_and(|e| e.trim() != OBSOLETE_METHODS);
    // Refused classes stay different from the loaded ones: the next reload tries them again.
    if !refused {
        state.loaded = Some(now);
        state.output_dirs = dirs;
    }
    Ok(Some(HotSwapResult {
        changed_classes: if refused { Vec::new() } else { reloaded.classes },
        error_message: reloaded.error,
    }))
}
