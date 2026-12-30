//! The project model that ties documents, settings and history together.

pub mod caches;
pub mod cocos;
pub mod dependencies;
pub mod devcontainer;
pub mod documents;
pub mod editorconfig;
pub mod file_defaults;
pub mod file_moves;
pub mod file_ops;
pub mod file_refs;
pub mod history;
pub mod memory;
pub mod process;
pub mod project_discovery;
pub mod project_icon;
pub mod recent;
pub mod roots;
pub mod sass_members;
pub mod settings;
pub mod settings_sync;
mod style_imports;
pub mod system;
pub mod text_refs;
pub mod unity;
pub mod unreal;
pub mod window_groups;
pub mod workspace;

pub use documents::{
    DetectLanguage, DocumentEncoding, DocumentInfo, DocumentLanguage, Documents, SaveIoBlock, TextSnapshot,
};
pub use editorconfig::{EditorConfig, EditorConfigProps};
pub use file_defaults::FileDefaults;
pub use file_moves::{FileMove, FileMoves, UndoOutcome};
pub use history::{DeletionUndo, DirectoryHistory, HistoryEntry, HistoryKind, LocalHistory, Retention};
pub use recent::{RecentProject, RecentProjectGroup, RecentProjects};
pub use roots::{ProjectRoots, RootKind, SourceFolder};
pub use settings::{ProjectSettingsReader, SettingsScope, SettingsStore};

#[cfg(test)]
mod assertions {
    fn send_sync<T: Send + Sync>() {}

    #[test]
    fn types_are_thread_safe() {
        send_sync::<super::Documents>();
        send_sync::<super::LocalHistory>();
        send_sync::<super::RecentProjects>();
        send_sync::<super::SettingsStore>();
    }
}
