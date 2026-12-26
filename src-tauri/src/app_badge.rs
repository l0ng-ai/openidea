//! The number of agent tasks that wait for the user, on the app's icon (macOS: the Dock icon).
//!
//! Each project window reports the tasks counted on its Agents icon. The app has one icon for all of
//! them, and an automation's task without a project is listed in several windows, so the windows
//! report task ids and each task counts once.
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Manager};

/// The waiting tasks by window label.
#[derive(Default)]
pub struct AppBadge(Mutex<Waiting>);

#[derive(Default)]
struct Waiting(HashMap<String, Vec<String>>);

impl Waiting {
    fn total(&self) -> usize {
        self.0.values().flatten().collect::<HashSet<_>>().len()
    }

    /// Capped like the badges of the tool window icons.
    fn label(&self) -> Option<String> {
        match self.total() {
            0 => None,
            n @ 1..=99 => Some(n.to_string()),
            _ => Some("99+".to_owned()),
        }
    }
}

/// Replaces the waiting tasks of window `label`.
pub fn set(app: &AppHandle, label: &str, tasks: Vec<String>) {
    app.state::<AppBadge>().0.lock().0.insert(label.to_owned(), tasks);
    show(app);
}

/// Drops the tasks of a closed window.
pub fn forget(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<AppBadge>() else { return };
    if state.0.lock().0.remove(label).is_some() {
        show(app);
    }
}

fn show(app: &AppHandle) {
    let handle = app.clone();
    // Read there, so the last change is the one that stays.
    let _ = app.run_on_main_thread(move || {
        let label = handle.state::<AppBadge>().0.lock().label();
        native::show(label.as_deref());
    });
}

#[cfg(target_os = "macos")]
mod native {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSString;

    /// On the application, not a window: it can outlive its last window.
    pub fn show(label: Option<&str>) {
        let Some(main) = MainThreadMarker::new() else { return };
        NSApplication::sharedApplication(main).dockTile().setBadgeLabel(label.map(NSString::from_str).as_deref());
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    pub fn show(_label: Option<&str>) {}
}

#[cfg(test)]
mod tests {
    use super::Waiting;

    fn waiting(windows: &[(&str, &[&str])]) -> Waiting {
        Waiting(windows.iter().map(|(w, tasks)| ((*w).into(), tasks.iter().map(|t| (*t).into()).collect())).collect())
    }

    #[test]
    fn counts_the_tasks_of_every_window() {
        let mut state = waiting(&[("main", &["a", "b"]), ("project-2", &["c", "d", "e"])]);
        assert_eq!(state.label().as_deref(), Some("5"));
        state.0.remove("main");
        assert_eq!(state.label().as_deref(), Some("3"));
    }

    #[test]
    fn counts_a_task_listed_in_two_windows_once() {
        let state = waiting(&[("main", &["chat", "a"]), ("project-2", &["chat"])]);
        assert_eq!(state.label().as_deref(), Some("2"));
    }

    #[test]
    fn shows_nothing_when_no_task_waits() {
        assert_eq!(waiting(&[]).label(), None);
        assert_eq!(waiting(&[("main", &[]), ("project-2", &[])]).label(), None);
    }

    #[test]
    fn caps_the_number() {
        let ids: Vec<String> = (0..100).map(|n| n.to_string()).collect();
        let state = |n: usize| Waiting([("main".to_owned(), ids[..n].to_vec())].into());
        assert_eq!(state(99).label().as_deref(), Some("99"));
        assert_eq!(state(100).label().as_deref(), Some("99+"));
    }
}
