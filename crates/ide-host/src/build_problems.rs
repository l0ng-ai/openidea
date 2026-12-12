//! Which files the last build of each kind reported problems in, so that the next one replaces them.

use ide_core::{Diagnostic, IdeEvent, SharedSink};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Default)]
struct Reported {
    /// Counts the builds: only the latest may report.
    generation: u64,
    files: Vec<PathBuf>,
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
        if !reported.files.iter().any(|p| p == path) {
            reported.files.push(path.to_path_buf());
        }
        emit(sink, source, path, items);
    }

    /// Clears the problems in files under `root`, whose builds no longer report any.
    pub(crate) fn clear_under(&self, root: &Path, key: &str, source: &str, sink: &SharedSink) {
        let mut all = self.0.lock();
        let Some(reported) = all.get_mut(key) else { return };
        reported.files.retain(|path| {
            let keep = !path.starts_with(root);
            if !keep {
                emit(sink, source, path, Vec::new());
            }
            keep
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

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
        let run = problems.begin("gradle", "build", &sink);
        problems.publish("gradle", run, "build", &sink, Path::new("/p/A.kt"), problem());
        let build = problems.begin("gradle", "build", &sink);
        // The older run goes on.
        problems.publish("gradle", run, "build", &sink, Path::new("/p/A.kt"), problem());
        problems.publish("gradle", build, "build", &sink, Path::new("/p/B.kt"), problem());
        problems.clear_under(Path::new("/other"), "gradle", "build", &sink);
        problems.clear_under(Path::new("/p"), "gradle", "build", &sink);
        let expected = [("/p/A.kt", 1), ("/p/A.kt", 0), ("/p/B.kt", 1), ("/p/B.kt", 0)];
        assert_eq!(*events.lock(), expected.map(|(p, n)| (p.to_owned(), n)));
    }
}
