//! A semantic sample is valid only during the focused document lifetime which supplied it.
//! The stamp is assigned by the host (never by IPC) and rechecked on the guest actor.
use super::{PluginEditor, api::Shared};
use ide_plugin::{EditorSyntaxSnapshot, WorkbenchEvent};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub(super) struct FocusedContexts {
    serial: u64,
    windows: HashMap<String, (PathBuf, EditorSyntaxSnapshot)>,
}
impl FocusedContexts {
    pub(super) fn focus(&mut self, window: &str, path: Option<&str>) {
        if self.windows.get(window).is_some_and(|(_, sample)| Some(sample.path.as_str()) != path) {
            self.clear(window);
        }
    }

    pub(super) fn clear(&mut self, window: &str) {
        self.windows.remove(window);
    }

    pub(super) fn observe(
        &mut self,
        client: &str,
        root: Option<&Path>,
        editor: Option<&PluginEditor>,
        events: &mut Vec<WorkbenchEvent>,
    ) {
        events.retain_mut(|event| self.admit(client, root, editor, event));
    }

    fn admit(
        &mut self,
        client: &str,
        root: Option<&Path>,
        editor: Option<&PluginEditor>,
        event: &mut WorkbenchEvent,
    ) -> bool {
        match event {
            WorkbenchEvent::EditorContextChanged(None) => {
                self.clear(client);
                return false;
            }
            WorkbenchEvent::EditorContextChanged(Some(sample)) => {
                let Some(root) = root else {
                    self.clear(client);
                    return false;
                };
                if editor.is_none_or(|e| e.path != sample.path)
                    || !Path::new(&sample.path).is_absolute()
                    || sample.language.len() > 128
                    || sample.language.chars().any(char::is_control)
                    || sample.document_version > (1_u64 << 53) - 1
                {
                    self.clear(client);
                    return false;
                }
                if self.windows.get(client).is_some_and(|(project, old)| {
                    project == root
                        && old.path == sample.path
                        && old.language == sample.language
                        && old.context == sample.context
                }) {
                    return false;
                }
                self.serial = self.serial.checked_add(1).expect("editor context stamp exhausted");
                sample.admission = self.serial;
                self.windows.insert(client.to_owned(), (root.to_owned(), sample.clone()));
            }
            _ => {}
        }
        true
    }
    fn current(&self, client: &str, root: &Path, snapshot: &EditorSyntaxSnapshot) -> bool {
        self.windows.get(client).is_some_and(|(project, s)| {
            project == root
                && s.admission == snapshot.admission
                && s.path == snapshot.path
                && s.context == snapshot.context
                && s.language == snapshot.language
                && s.document_version == snapshot.document_version
        })
    }
}

/// No fallback to another window's project. Resolve symlinks and prefer the innermost
/// open root, so a parent project's plugin cannot receive a nested project's files.
fn scoped_path(root: &Path, projects: Vec<PathBuf>, path: &Path) -> Option<String> {
    if !path.is_absolute() {
        return None;
    }
    let real_root = ide_core::canonicalize(root).ok()?;
    let real_path = ide_core::canonicalize(path).ok()?;
    let relative = real_path.strip_prefix(&real_root).ok()?;
    if relative.as_os_str().is_empty() {
        return None;
    }
    if projects
        .into_iter()
        .filter(|p| p != root)
        .filter_map(|p| ide_core::canonicalize(p).ok())
        .any(|p| p != real_root && p.starts_with(&real_root) && real_path.starts_with(&p))
    {
        return None;
    }
    relative.to_str()?;
    Some(ide_core::ipc_path::to_ipc(relative))
}

pub(super) fn current_relative(
    shared: &Shared,
    client: Option<&str>,
    s: &EditorSyntaxSnapshot,
) -> Option<(PathBuf, String)> {
    let client = client?;
    if shared.client_closed(client) {
        return None;
    }
    let workspace = shared.workspace()?;
    let root = workspace.project_of(client)?;
    let relative = scoped_path(&root, workspace.projects(), Path::new(&s.path))?;
    if !shared.focused_contexts.lock().current(client, &root, s) {
        return None;
    }
    Some((root, relative))
}

#[cfg(test)]
mod tests {
    use super::scoped_path;
    use std::{fs, path::Path};
    #[test]
    fn semantic_editor_context_rejects_non_owner_and_unresolved_files() {
        let tmp = tempfile::tempdir().unwrap();
        let outer = tmp.path().join("outer");
        let nested = outer.join("inner");
        let other = tmp.path().join("elsewhere");
        for dir in [&outer, &nested, &other] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("editor.rs"), "").unwrap();
        }
        let open = vec![outer.clone(), nested.clone(), other.clone()];
        for dir in [&outer, &nested, &other] {
            assert_eq!(scoped_path(dir, open.clone(), &dir.join("editor.rs")).as_deref(), Some("editor.rs"));
        }
        assert_eq!(scoped_path(&outer, open.clone(), &nested.join("editor.rs")), None);
        assert_eq!(scoped_path(&outer, open.clone(), &other.join("editor.rs")), None);
        assert_eq!(scoped_path(&outer, open.clone(), &outer.join("already-closed.rs")), None);
        assert_eq!(scoped_path(&outer, open.clone(), Path::new("editor.rs")), None);
        #[cfg(unix)]
        {
            let alias = outer.join("alias.rs");
            std::os::unix::fs::symlink(other.join("editor.rs"), &alias).unwrap();
            assert_eq!(scoped_path(&outer, open, &alias), None);
        }
    }
}
