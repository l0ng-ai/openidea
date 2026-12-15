//! Built-in completion and diagnostics for Unity `.asmdef` / `.asmref` files.
//!
//! The JSON language server handles the schema, but project-aware assembly names,
//! platform names and cross-file diagnostics come from a scan of the Unity project.
//! The scan is cached and refreshed whenever the workspace revision changes.

use crate::LspManager;
use crate::types::{CompletionItem, CompletionKind, CompletionList, Markup};
use ide_core::ServerId;
use ide_language::unity_asmdef::{self as language, EntryKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// Built-in items use the non-LSP server id, like plugin items.
const BUILTIN_SERVER: ServerId = ServerId(0);

#[derive(Default)]
pub(crate) struct Cache {
    revision: u64,
    root: Option<PathBuf>,
    scan: Option<Arc<language::ProjectScan>>,
}

impl Cache {
    fn scan(&mut self, root: &Path, revision: u64) -> Arc<language::ProjectScan> {
        if self.revision == revision
            && self.root.as_deref() == Some(root)
            && let Some(scan) = &self.scan
        {
            return scan.clone();
        }
        let scan = Arc::new(language::ProjectScan::scan(root));
        self.revision = revision;
        self.root = Some(root.to_path_buf());
        self.scan = Some(scan.clone());
        scan
    }
}

/// Whether `path` is a file (or directory) whose change can affect the assembly scan.
pub(crate) fn is_project_file_change(path: &Path) -> bool {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) => matches!(ext.to_ascii_lowercase().as_str(), "asmdef" | "asmref" | "meta"),
        None => true,
    }
}

impl LspManager {
    fn asmdef_project_root(&self, path: &Path) -> PathBuf {
        for ancestor in path.ancestors() {
            if ancestor.join("Assets").is_dir() || ancestor.join("Packages").is_dir() {
                return ancestor.to_path_buf();
            }
        }
        self.project_root.clone()
    }

    pub(crate) fn asmdef_scan(&self, path: &Path) -> Arc<language::ProjectScan> {
        let root = self.asmdef_project_root(path);
        let revision = self.workspace_revision.load(Ordering::Acquire);
        self.asmdef_cache.lock().scan(&root, revision)
    }

    pub(crate) fn bump_workspace_revision(&self) {
        self.workspace_revision.fetch_add(1, Ordering::AcqRel);
    }

    /// Publishes the built-in diagnostics for an open `.asmdef` / `.asmref` document.
    pub(crate) fn publish_asmdef_diagnostics(&self, path: &Path, text: &str) {
        let Some(kind) = language::kind_for_path(path) else { return };
        let project = self.asmdef_scan(path);
        let items = language::diagnostics(kind, path, text, &project);
        self.asmdef_diagnostics.lock().insert(path.to_path_buf(), items.clone());
        self.sink.emit(ide_core::IdeEvent::Diagnostics { path: path.into(), source: language::SOURCE.into(), items });
    }

    /// Re-checks every open assembly definition after the project's files changed.
    pub(crate) fn refresh_asmdef_diagnostics(&self) {
        let open: Vec<(PathBuf, String)> = self
            .docs
            .lock()
            .values()
            .filter(|doc| language::kind_for_path(&doc.path).is_some())
            .map(|doc| (doc.path.clone(), doc.text.as_str().to_owned()))
            .collect();
        for (path, text) in open {
            self.publish_asmdef_diagnostics(&path, &text);
        }
    }

    pub(crate) fn clear_asmdef_diagnostics(&self, path: &Path) {
        let removed = self.asmdef_diagnostics.lock().remove(path);
        if removed.is_some() || language::kind_for_path(path).is_some() {
            self.sink.emit(ide_core::IdeEvent::Diagnostics {
                path: path.into(),
                source: language::SOURCE.into(),
                items: Vec::new(),
            });
        }
    }

    pub(crate) fn resend_asmdef_diagnostics(&self) {
        let entries: Vec<(PathBuf, Vec<ide_core::Diagnostic>)> =
            self.asmdef_diagnostics.lock().iter().map(|(path, items)| (path.clone(), items.clone())).collect();
        for (path, items) in entries {
            self.sink.emit(ide_core::IdeEvent::Diagnostics {
                path: path.into(),
                source: language::SOURCE.into(),
                items,
            });
        }
    }

    /// Project-aware completion for `.asmdef` / `.asmref` values, if the file is one.
    pub(crate) fn asmdef_completion(&self, path: &Path, text: &str, offset: usize) -> Option<CompletionList> {
        let kind = language::kind_for_path(path)?;
        let project = self.asmdef_scan(path);
        let result = language::completion(kind, text, offset, &project)?;
        let items = result
            .entries
            .into_iter()
            .map(|entry| {
                let kind = match entry.kind {
                    EntryKind::Assembly => CompletionKind::Module,
                    EntryKind::Platform => CompletionKind::Value,
                };
                CompletionItem {
                    label: entry.label.clone(),
                    label_detail: None,
                    label_description: None,
                    detail: Some(entry.detail.to_owned()),
                    kind: Some(kind),
                    documentation: Some(Markup { kind: "markdown".into(), value: entry.documentation.to_owned() }),
                    sort_text: None,
                    filter_text: Some(entry.label.clone()),
                    preselect: false,
                    deprecated: false,
                    insert_text: entry.label,
                    is_snippet: false,
                    replace_range: Some(result.range),
                    replace_range_tab: None,
                    additional_edits: Vec::new(),
                    commit_characters: Vec::new(),
                    command: None,
                    data: None,
                    server: BUILTIN_SERVER,
                    distance: None,
                }
            })
            .collect();
        Some(CompletionList { is_incomplete: false, items })
    }
}
