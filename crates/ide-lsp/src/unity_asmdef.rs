//! Built-in completion and diagnostics for Unity `.asmdef` / `.asmref` files.
//!
//! The JSON language server handles the schema, but project-aware assembly names,
//! `GUID:<guid>` references, platform names and cross-file diagnostics come from the
//! shared Unity project model. The model is cached and refreshed when the workspace
//! revision (or project exclusions) change.

use crate::LspManager;
use crate::types::{CompletionItem, CompletionKind, CompletionList, Markup};
use ide_core::ServerId;
use ide_language::unity_asmdef::{self as language, EntryKind};
use ide_unity::model::UnityProjectModel;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// Built-in items use the non-LSP server id, like plugin items.
const BUILTIN_SERVER: ServerId = ServerId(0);

#[derive(Default)]
pub(crate) struct Cache {
    revision: u64,
    root: Option<PathBuf>,
    excluded: Vec<String>,
    model: Option<Arc<UnityProjectModel>>,
}

impl Cache {
    fn model(&mut self, root: &Path, excluded: Vec<String>, revision: u64) -> Arc<UnityProjectModel> {
        if self.revision == revision
            && self.root.as_deref() == Some(root)
            && self.excluded == excluded
            && let Some(model) = &self.model
        {
            return model.clone();
        }
        let cancel = ide_core::CancellationToken::new();
        let Ok(model) = ide_unity::model::load(root, &excluded, &cancel) else {
            return Arc::new(UnityProjectModel::default());
        };
        let model = Arc::new(model);
        self.revision = revision;
        self.root = Some(root.to_path_buf());
        self.excluded = excluded;
        self.model = Some(model.clone());
        model
    }
}

/// Whether `path` is a file (or directory) whose change can affect the assembly model.
pub(crate) fn is_project_file_change(path: &Path) -> bool {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) => matches!(ext.to_ascii_lowercase().as_str(), "asmdef" | "asmref" | "meta"),
        None => true,
    }
}

impl LspManager {
    pub(crate) fn asmdef_project_root(&self, path: &Path) -> PathBuf {
        for ancestor in path.ancestors() {
            if ancestor.join("Assets").is_dir() || ancestor.join("Packages").is_dir() {
                return ancestor.to_path_buf();
            }
        }
        self.project_root.clone()
    }

    pub(crate) fn asmdef_model(&self, path: &Path) -> Arc<UnityProjectModel> {
        let root = self.asmdef_project_root(path);
        let excluded = self.excludes_hook.read().as_ref().map(|hook| hook()).unwrap_or_default();
        let revision = self.workspace_revision.load(Ordering::Acquire);
        self.asmdef_cache.lock().model(&root, excluded, revision)
    }

    pub(crate) fn bump_workspace_revision(&self) {
        self.workspace_revision.fetch_add(1, Ordering::AcqRel);
    }

    /// Publishes the built-in diagnostics for an open `.asmdef` / `.asmref` document.
    pub(crate) fn publish_asmdef_diagnostics(&self, path: &Path, text: &str) {
        let Some(kind) = language::kind_for_path(path) else { return };
        let model = self.asmdef_model(path);
        let items = language::diagnostics(kind, path, text, &model);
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
        let model = self.asmdef_model(path);
        let result = language::completion(kind, text, offset, &model)?;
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
