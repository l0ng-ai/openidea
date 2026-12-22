//! Host-owned diagnostics snapshot: every `Diagnostics` event lands here, whoever
//! emitted it and whatever window it was addressed to. Plugins read this instead of
//! the UI-reported Problems reports, so what a plugin sees no longer depends on
//! window lifetime, the invoking window's project, or the report loop's liveness.

use ide_core::{Diagnostic, EventSink, IdeEvent, SharedSink};
use parking_lot::RwLock;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Default)]
pub struct DiagnosticsStore(RwLock<BTreeMap<PathBuf, BTreeMap<String, Vec<Diagnostic>>>>);

impl DiagnosticsStore {
    /// Full replacement for one (file, producer), like the event itself.
    pub fn replace(&self, path: &PathBuf, source: &str, items: Vec<Diagnostic>) {
        let mut map = self.0.write();
        let sources = map.entry(path.clone()).or_default();
        if items.is_empty() {
            sources.remove(source);
            if sources.is_empty() {
                map.remove(path);
            }
        } else {
            sources.insert(source.to_owned(), items);
        }
    }

    /// Every file's diagnostics as one entry per producer.
    pub fn problems(&self) -> Vec<(PathBuf, String, Vec<Diagnostic>)> {
        let map = self.0.read();
        map.iter()
            .flat_map(|(path, sources)| {
                sources.iter().map(move |(source, items)| (path.clone(), source.clone(), items.clone()))
            })
            .collect()
    }

    /// One file's diagnostics as one entry per producer, using the stored path key.
    pub(crate) fn problems_for(&self, path: &Path) -> Vec<(PathBuf, String, Vec<Diagnostic>)> {
        let map = self.0.read();
        let Some((file, sources)) = map.get_key_value(path) else {
            return Vec::new();
        };
        sources.iter().map(|(source, items)| (file.clone(), source.clone(), items.clone())).collect()
    }

    pub fn file(&self, path: &PathBuf) -> BTreeMap<String, Vec<Diagnostic>> {
        self.0.read().get(path).cloned().unwrap_or_default()
    }

    /// Drops the files under `root` (their project closed; the producers will re-report
    /// on open). Returns the number of files removed.
    pub fn forget_root(&self, root: &PathBuf) -> usize {
        let mut map = self.0.write();
        let before = map.len();
        map.retain(|path, _| !path.starts_with(root));
        before - map.len()
    }
}

/// Records `Diagnostics` events, then delivers them as usual.
pub struct RecordingSink {
    pub inner: SharedSink,
    pub store: Arc<DiagnosticsStore>,
}

impl EventSink for RecordingSink {
    fn emit(&self, event: IdeEvent) {
        if let IdeEvent::Diagnostics { path, source, items } = &event {
            self.store.replace(&path.0.clone(), source, items.clone());
        }
        self.inner.emit(event);
    }
}

/// `inner`, recording the diagnostics that pass through it.
pub fn recording(store: Arc<DiagnosticsStore>, inner: SharedSink) -> SharedSink {
    Arc::new(RecordingSink { inner, store })
}

/// Wraps a sink factory so every sink it creates records diagnostics.
pub fn recording_sink_factory(store: Arc<DiagnosticsStore>, inner: crate::SinkFactory) -> crate::SinkFactory {
    Box::new(move |window| {
        let inner = inner(window);
        Arc::new(RecordingSink { inner, store: store.clone() }) as SharedSink
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Range, Severity};

    fn diagnostic(message: &str) -> Diagnostic {
        Diagnostic {
            range: Range::default(),
            severity: Severity::Warning,
            message: message.into(),
            source: None,
            code: None,
            unnecessary: false,
            deprecated: false,
            server: None,
        }
    }

    #[test]
    fn path_lookup_matches_filtering_the_full_snapshot() {
        let store = DiagnosticsStore::default();
        // The stored key keeps its original spelling; lookup by the normalized path still finds it.
        let stored = PathBuf::from("project/./first.rs");
        let lookup_path = Path::new("project/first.rs");
        store.replace(&stored, "zeta", vec![diagnostic("z1"), diagnostic("z2")]);
        store.replace(&stored, "alpha", vec![diagnostic("a1")]);
        store.replace(&PathBuf::from("project/second.rs"), "build", vec![diagnostic("b1")]);

        let expected: Vec<_> =
            store.problems().into_iter().filter(|(path, ..)| path.as_path() == lookup_path).collect();
        let found = store.problems_for(lookup_path);
        assert_eq!(found, expected);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].0.as_os_str(), stored.as_os_str());
        assert_eq!(found[0].1, "alpha");
        assert_eq!(found[1].1, "zeta");
        assert!(store.problems_for(Path::new("project/missing.rs")).is_empty());
        assert!(store.problems_for(Path::new("project")).is_empty());
    }

    #[test]
    fn path_lookup_sees_replacement_and_removal() {
        let store = DiagnosticsStore::default();
        let path = PathBuf::from("a.rs");
        store.replace(&path, "lsp", vec![diagnostic("old")]);
        store.replace(&path, "lsp", vec![diagnostic("new")]);
        let found = store.problems_for(&path);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].2[0].message, "new");

        store.replace(&path, "lsp", Vec::new());
        assert!(store.problems_for(&path).is_empty());
    }
}
