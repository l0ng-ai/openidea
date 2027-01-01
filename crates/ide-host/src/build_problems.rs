//! Which files the last build of each kind reported problems in, so that the next one replaces them.

use ide_core::{Diagnostic, IdeEvent, SharedSink};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Default)]
struct Reported {
    /// Counts the builds: only the latest may report.
    generation: u64,
    files: Vec<PathBuf>,
    /// Folders cleared since the latest build started: it no longer reports on files there.
    cleared: Vec<PathBuf>,
}

/// By key: an Xcode configuration's `xcodebuild` by the configuration's id, the builds of Android
/// modules (the Build window's and Gradle runs) by [`crate::ops::build::GRADLE_PROBLEMS`].
///
/// Events go out under the lock, in the order the builds reported.
#[derive(Default)]
pub(crate) struct BuildProblems(Mutex<HashMap<String, Reported>>);

fn emit(sink: &SharedSink, source: &str, path: &Path, items: Vec<Diagnostic>) {
    sink.emit(IdeEvent::Diagnostics { path: path.to_path_buf().into(), source: source.into(), items });
}

impl BuildProblems {
    /// A build starts: clears what the one before reported and returns the number to
    /// [`publish`](Self::publish) with.
    pub(crate) fn begin(&self, key: &str, source: &str, sink: &SharedSink) -> u64 {
        let mut all = self.0.lock();
        let reported = all.entry(key.to_owned()).or_default();
        reported.generation += 1;
        reported.cleared.clear();
        for path in reported.files.drain(..) {
            emit(sink, source, &path, Vec::new());
        }
        reported.generation
    }

    /// Reports `items` as all the problems of `path`, unless a later build has started.
    pub(crate) fn publish(
        &self,
        key: &str,
        generation: u64,
        source: &str,
        sink: &SharedSink,
        path: &Path,
        items: Vec<Diagnostic>,
    ) {
        let mut all = self.0.lock();
        let Some(reported) = all.get_mut(key).filter(|r| r.generation == generation) else { return };
        if reported.cleared.iter().any(|root| path.starts_with(root)) {
            return;
        }
        if !reported.files.iter().any(|p| p == path) {
            reported.files.push(path.to_path_buf());
        }
        emit(sink, source, path, items);
    }

    /// Whether a build has reported under `key`: without one there is nothing to [`clear`](Self::clear).
    pub(crate) fn started(&self, key: &str) -> bool {
        self.0.lock().contains_key(key)
    }

    /// Clears the problems in files under `root`, or with `None` all of them: the builds there no
    /// longer report any, and one that is still going must not bring them back.
    pub(crate) fn clear(&self, root: Option<&Path>, key: &str, source: &str, sink: &SharedSink) {
        let mut all = self.0.lock();
        let Some(reported) = all.get_mut(key) else { return };
        match root {
            None => reported.generation += 1,
            Some(root) if !reported.cleared.iter().any(|r| r == root) => reported.cleared.push(root.to_path_buf()),
            Some(_) => {}
        }
        reported.files.retain(|path| {
            let keep = root.is_some_and(|root| !path.starts_with(root));
            if !keep {
                emit(sink, source, path, Vec::new());
            }
            keep
        });
    }
}

/// Files the Build window's builds reported on. The value says whether that still holds while the
/// file's module is unchanged: a successful Build Project reported it.
#[derive(Default)]
pub(crate) struct ReportedFiles(Mutex<HashMap<PathBuf, bool>>);

impl ReportedFiles {
    pub(crate) fn insert(&self, path: PathBuf, holds: bool) {
        self.0.lock().insert(path, holds);
    }

    /// Adds `paths`, the files the frontend knows of, without changing the ones already here.
    pub(crate) fn merge(&self, paths: Vec<PathBuf>) {
        let mut files = self.0.lock();
        for path in paths {
            files.entry(path).or_default();
        }
    }

    /// Every file reported on.
    pub(crate) fn paths(&self) -> Vec<PathBuf> {
        self.0.lock().keys().cloned().collect()
    }

    /// Clears the problems of the files under `roots`.
    pub(crate) fn clear_under(&self, roots: &[PathBuf], source: &str, sink: &SharedSink) {
        self.clear_where(|path| roots.iter().any(|root| path.starts_with(root)), source, sink);
    }

    /// Clears the problems of the files `stale` picks.
    pub(crate) fn clear_where(&self, stale: impl Fn(&Path) -> bool, source: &str, sink: &SharedSink) {
        self.clear_matching(|path, _| stale(path), source, sink);
    }

    /// Clears the problems of the files `stale` picks, given each file's path and whether its
    /// problems hold when the file is not compiled again (warnings from a clean build do; errors
    /// do not).
    pub(crate) fn clear_matching(&self, stale: impl Fn(&Path, bool) -> bool, source: &str, sink: &SharedSink) {
        self.0.lock().retain(|path, holds| {
            let clears = stale(path, *holds);
            if clears {
                emit(sink, source, path, Vec::new());
            }
            !clears
        });
    }

    /// Clears the problems of every file except those in `unchanged` that still hold, and returns
    /// these.
    pub(crate) fn clear_except(&self, unchanged: &HashSet<PathBuf>, source: &str, sink: &SharedSink) -> Vec<PathBuf> {
        let mut files = self.0.lock();
        files.retain(|path, holds| {
            let keep = *holds && unchanged.contains(path);
            if !keep {
                emit(sink, source, path, Vec::new());
            }
            keep
        });
        files.keys().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn only_what_a_successful_project_build_reported_is_kept() {
        let events: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
        let seen = events.clone();
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            if let IdeEvent::Diagnostics { path, .. } = e {
                seen.lock().push(path.to_path_buf());
            }
        });
        let [a, b, c] = ["/p/A.java", "/p/B.java", "/p/C.java"].map(PathBuf::from);
        let files = ReportedFiles::default();
        files.insert(a.clone(), true);
        files.insert(b.clone(), false);
        files.merge(vec![a.clone(), c.clone()]);
        let cleared = |unchanged: &[&PathBuf]| {
            files.clear_except(&unchanged.iter().map(|p| (*p).clone()).collect(), "build", &sink);
            let mut paths = std::mem::take(&mut *events.lock());
            paths.sort();
            paths
        };
        assert_eq!(cleared(&[&a, &b, &c]), [b, c]);
        assert_eq!(cleared(&[&a]), Vec::<PathBuf>::new());
        assert_eq!(cleared(&[]), std::slice::from_ref(&a));
        assert_eq!(cleared(&[]), Vec::<PathBuf>::new());

        files.insert(a.clone(), true);
        files.insert("/q/D.java".into(), true);
        files.clear_under(&["/p".into()], "build", &sink);
        assert_eq!(*events.lock(), [a]);
        assert_eq!(files.paths(), [PathBuf::from("/q/D.java")]);

        events.lock().clear();
        let err = PathBuf::from("/q/E.java");
        files.insert(err.clone(), false);
        files.clear_matching(|path, holds| !holds && path.starts_with("/q"), "build", &sink);
        assert_eq!(*events.lock(), [err]);
        assert_eq!(files.paths(), [PathBuf::from("/q/D.java")]);
    }

    #[test]
    fn only_the_latest_build_reports() {
        let events: Arc<Mutex<Vec<(String, usize)>>> = Arc::default();
        let seen = events.clone();
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            if let IdeEvent::Diagnostics { path, items, .. } = e {
                seen.lock().push((path.to_path_buf().to_string_lossy().into_owned(), items.len()));
            }
        });
        let problem = || {
            vec![Diagnostic {
                range: Default::default(),
                severity: ide_core::Severity::Warning,
                message: "w".into(),
                source: None,
                code: None,
                unnecessary: false,
                deprecated: false,
                server: None,
            }]
        };
        let problems = BuildProblems::default();
        assert!(!problems.started("gradle"));
        let run = problems.begin("gradle", "build", &sink);
        assert!(problems.started("gradle"));
        problems.publish("gradle", run, "build", &sink, Path::new("/p/A.kt"), problem());
        let build = problems.begin("gradle", "build", &sink);
        // The older run goes on.
        problems.publish("gradle", run, "build", &sink, Path::new("/p/A.kt"), problem());
        problems.publish("gradle", build, "build", &sink, Path::new("/p/B.kt"), problem());
        // A workspace member, then the whole window: a build still going reports nothing there.
        problems.publish("gradle", build, "build", &sink, Path::new("/q/C.kt"), problem());
        problems.clear(Some(Path::new("/p")), "gradle", "build", &sink);
        problems.publish("gradle", build, "build", &sink, Path::new("/p/B.kt"), problem());
        problems.publish("gradle", build, "build", &sink, Path::new("/q/D.kt"), problem());
        problems.clear(None, "gradle", "build", &sink);
        problems.publish("gradle", build, "build", &sink, Path::new("/q/D.kt"), problem());
        let expected = [
            ("/p/A.kt", 1),
            ("/p/A.kt", 0),
            ("/p/B.kt", 1),
            ("/q/C.kt", 1),
            ("/p/B.kt", 0),
            ("/q/D.kt", 1),
            ("/q/C.kt", 0),
            ("/q/D.kt", 0),
        ];
        assert_eq!(*events.lock(), expected.map(|(p, n)| (p.to_owned(), n)));
    }
}
