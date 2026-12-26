//! Saves each agent session's AI provenance (Markdown and JSON) after every turn, for projects
//! that turned it on in Settings › Agents › Observability.

use ide_agent::{AgentEvent, AgentManager, AgentStatus};
use ide_core::event::NotifyLevel;
use ide_core::settings::Settings;
use ide_core::{IdeEvent, IdeResult, SharedSink};
use ide_workspace::settings::SettingsStore;
use parking_lot::Mutex;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

/// Host subscribers are `__`-prefixed so they stay attached while the project runs without a window.
const SUBSCRIBER: &str = "__provenance";

/// Where `root`'s provenance is saved after every turn, when auto-save is on for it.
pub(crate) fn auto_save_folder(settings: &Settings, root: &Path) -> Option<PathBuf> {
    let entry = settings.agents.observability.provenance.get(root.to_string_lossy().as_ref())?;
    (entry.enabled && !entry.folder.trim().is_empty()).then(|| resolve_folder(root, &entry.folder))
}

/// A configured folder: absolute, or relative to the project root.
pub(crate) fn resolve_folder(root: &Path, folder: &str) -> PathBuf {
    let folder = Path::new(folder.trim());
    if folder.is_absolute() { folder.to_path_buf() } else { root.join(folder) }
}

/// Writes `task`'s provenance into `dir`; returns the Markdown and JSON files.
pub(crate) fn save(agents: &AgentManager, task: &str, dir: &Path) -> IdeResult<[PathBuf; 2]> {
    let snapshot = agents.task_observability_snapshot(task)?;
    let record = ide_agent::provenance::provenance_record(&snapshot, dirs::home_dir().as_deref(), now_ms());
    Ok(ide_agent::provenance::write_provenance(dir, &snapshot.task, &record)?)
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// Saves a task's provenance whenever one of its turns ends (it stops running) and auto-save is on.
pub(crate) fn watch(
    agents: &Arc<AgentManager>,
    root: PathBuf,
    settings: Arc<SettingsStore>,
    sink: SharedSink,
    runtime: tokio::runtime::Handle,
) {
    let weak: Weak<AgentManager> = Arc::downgrade(agents);
    let running: Arc<Mutex<HashSet<String>>> = Arc::default();
    // Saves of one project run one at a time, so two quick turn ends don't write the same file at once.
    let writing: Arc<Mutex<()>> = Arc::default();
    // Report a failing folder once, not after every turn; a successful save re-arms it.
    let failing = Arc::new(AtomicBool::new(false));
    let tracked = running.clone();
    let initial = agents.subscribe_as(
        SUBSCRIBER,
        Arc::new(move |event| {
            let AgentEvent::Task { task } = &event else { return };
            let busy = matches!(task.status, AgentStatus::Starting | AgentStatus::Running);
            let turn_ended = {
                let mut running = tracked.lock();
                if busy {
                    running.insert(task.id.clone());
                    false
                } else {
                    running.remove(&task.id)
                }
            };
            if !turn_ended {
                return;
            }
            let Some(dir) = auto_save_folder(&settings.effective(), &root) else { return };
            let (weak, writing, failing, sink, id) =
                (weak.clone(), writing.clone(), failing.clone(), sink.clone(), task.id.clone());
            runtime.spawn_blocking(move || {
                let Some(agents) = weak.upgrade() else { return };
                let _one_at_a_time = writing.lock();
                match save(&agents, &id, &dir) {
                    Ok(_) => failing.store(false, Ordering::Relaxed),
                    Err(e) => {
                        tracing::warn!("couldn't save AI provenance of task {id} to {}: {e}", dir.display());
                        if !failing.swap(true, Ordering::Relaxed) {
                            sink.emit(IdeEvent::Notify {
                                level: NotifyLevel::Warning,
                                title: "Couldn't save AI provenance".into(),
                                body: Some(format!("{}: {e}", dir.display())),
                            });
                        }
                    }
                }
            });
        }),
    );
    running.lock().extend(
        initial.into_iter().filter(|t| matches!(t.status, AgentStatus::Starting | AgentStatus::Running)).map(|t| t.id),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::settings::ProvenanceAutoSave;

    #[test]
    fn auto_save_needs_the_projects_entry_enabled_with_a_folder() {
        let root = Path::new("/work/app");
        let mut settings = Settings::default();
        assert_eq!(auto_save_folder(&settings, root), None);

        let mut set = |enabled: bool, folder: &str| {
            settings
                .agents
                .observability
                .provenance
                .insert("/work/app".into(), ProvenanceAutoSave { enabled, folder: folder.into() });
            auto_save_folder(&settings, root)
        };
        assert_eq!(set(false, "/tmp/prov"), None);
        assert_eq!(set(true, "  "), None);
        assert_eq!(set(true, "/tmp/prov"), Some(PathBuf::from("/tmp/prov")));
        assert_eq!(set(true, "docs/ai-provenance"), Some(PathBuf::from("/work/app/docs/ai-provenance")));
        assert_eq!(auto_save_folder(&settings, Path::new("/work/other")), None, "other projects stay off");
    }
}
