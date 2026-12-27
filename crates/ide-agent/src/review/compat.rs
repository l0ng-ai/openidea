//! The queue beside what else uses the store: another process, the checkpoint sweep, an
//! earlier version of the IDE.

#[cfg(test)]
mod tests {
    use super::super::store::Store;
    use super::super::{Author, State};
    use std::collections::HashSet;
    use std::path::Path;

    fn queue(path: &Path, agent: &str) -> State {
        std::fs::write(path, agent).unwrap();
        let mut state = State::default();
        state.change(path.to_owned(), Some("base\n"), agent.into(), Author::Agent);
        state
    }

    #[test]
    fn two_processes_writing_one_store_leave_a_readable_index() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let dir = root.join("store/review");
        std::thread::scope(|scope| {
            for name in ["a", "b"] {
                let (dir, root) = (dir.clone(), root.clone());
                scope.spawn(move || {
                    let mut store = Store::new(dir, root.clone());
                    for i in 0..50 {
                        let state = queue(&root.join(name), &format!("{name} {i}\n"));
                        store.write(&state.saved()).unwrap();
                    }
                });
            }
        });
        let mut back = State::default();
        back.restore(Store::new(dir, root.clone()).read().unwrap());
        // Whoever wrote last: its file, whole and with its true base.
        assert_eq!(back.files.len(), 1);
        assert_eq!(back.files.values().next().unwrap().base.as_deref(), Some("base\n"));
    }

    #[test]
    fn a_checkpoint_sweep_leaves_the_queue_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let store_dir = root.join("store");
        let state = queue(&root.join("a"), "agent\n");
        Store::new(store_dir.join("review"), root.clone()).write(&state.saved()).unwrap();
        let listing = || {
            let mut names: Vec<_> =
                std::fs::read_dir(store_dir.join("review")).unwrap().map(|e| e.unwrap().file_name()).collect();
            names.sort();
            names
        };
        let before = listing();
        crate::checkpoint_retention::sweep(&store_dir, &mut [], true, &HashSet::new(), f64::MAX);
        assert_eq!(listing(), before);
    }

    #[test]
    fn settings_of_a_newer_version_are_read_past_their_unknown_keys() {
        let agents: ide_core::settings::AgentSettings =
            serde_json::from_value(serde_json::json!({"reviewEdits": true, "aKeyOfLater": {"deep": 1}})).unwrap();
        assert!(agents.review_edits);
    }
}
