//! The number of agent tasks that wait for the user, on the app's icon (macOS: the Dock icon;
//! Linux: the launcher, on desktops that show a count there).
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
        let total = handle.state::<AppBadge>().0.lock().total();
        native::show(&handle, total);
    });
}

/// The Dock's label, capped like the badges of the tool window icons.
#[cfg(any(target_os = "macos", test))]
fn dock_label(total: usize) -> Option<String> {
    match total {
        0 => None,
        1..=99 => Some(total.to_string()),
        _ => Some("99+".to_owned()),
    }
}

#[cfg(target_os = "macos")]
mod native {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSString;

    /// On the application, not a window: it can outlive its last window.
    pub fn show(_app: &tauri::AppHandle, total: usize) {
        let Some(main) = MainThreadMarker::new() else { return };
        let label = super::dock_label(total).map(|label| NSString::from_str(&label));
        NSApplication::sharedApplication(main).dockTile().setBadgeLabel(label.as_deref());
    }
}

#[cfg(target_os = "linux")]
pub use native::{clear_on_exit, supported};

/// The launcher API that Unity introduced: a signal on the session bus with the app's launcher entry
/// and its count (<https://wiki.ubuntu.com/Unity/LauncherAPI>).
#[cfg(target_os = "linux")]
mod native {
    use gtk::gio::{self, prelude::*};
    use gtk::glib::{Variant, VariantDict, VariantTy};
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;
    use tauri::AppHandle;

    /// The docks that show the count own this name (Ubuntu Dock, Dash to Dock, KDE Plasma).
    const DOCK: &str = "com.canonical.Unity";
    /// The bus itself answers, so only a stuck bus takes this long.
    const TIMEOUT_MS: i32 = 1000;

    /// Ubuntu Dock forgets the count when the sender leaves the bus, so the connection stays open.
    struct Launcher {
        connection: gio::DBusConnection,
        app_uri: String,
        total: Cell<usize>,
    }

    thread_local! {
        /// Used on the main thread only. `None`: not needed yet.
        static LAUNCHER: RefCell<Option<Rc<Launcher>>> = const { RefCell::new(None) };
    }

    /// Whether the desktop shows a count on this install's launcher entry.
    pub fn supported(app: &AppHandle) -> bool {
        app_uri(app).is_some() && session_bus().is_some_and(|bus| has_dock(&bus))
    }

    pub fn show(app: &AppHandle, total: usize) {
        let launcher = LAUNCHER.with_borrow(|launcher| launcher.clone());
        if let Some(launcher) = launcher {
            if launcher.total.replace(total) != total {
                launcher.send();
            }
        } else if let (Some(app_uri), Some(connection)) = (app_uri(app), session_bus()) {
            // Also 0: Plasma keeps the count of a process that crashed.
            LAUNCHER.set(Some(Launcher::start(connection, app_uri, total)));
        }
    }

    /// Plasma keeps the count when the app quits.
    pub fn clear_on_exit() {
        if let Some(launcher) = LAUNCHER.take()
            && launcher.total.replace(0) > 0
        {
            launcher.send();
            let _ = launcher.connection.flush_sync(gio::Cancellable::NONE);
        }
    }

    impl Launcher {
        /// Sends `total` to the dock that runs now, and the current number to one that starts later.
        fn start(connection: gio::DBusConnection, app_uri: String, total: usize) -> Rc<Self> {
            let launcher = Rc::new(Self { connection, app_uri, total: Cell::new(total) });
            let watching = Rc::downgrade(&launcher);
            // The watch ends with the connection.
            let _ = gio::bus_watch_name_on_connection(
                &launcher.connection,
                DOCK,
                gio::BusNameWatcherFlags::NONE,
                move |_, _, _| {
                    if let Some(launcher) = watching.upgrade() {
                        launcher.send();
                    }
                },
                |_, _| {},
            );
            launcher
        }

        fn send(&self) {
            if let Err(error) = self.connection.emit_signal(
                None,
                "/ai/l0ng/openidea/LauncherEntry",
                "com.canonical.Unity.LauncherEntry",
                "Update",
                Some(&update(&self.app_uri, self.total.get())),
            ) {
                tracing::debug!("cannot show the number of waiting agent tasks: {error}");
            }
        }
    }

    fn app_uri(app: &AppHandle) -> Option<String> {
        // A debug build would put its number on the release's launcher.
        if cfg!(debug_assertions) {
            return None;
        }
        crate::app_icon::launcher_entry(&app.package_info().name).map(|name| uri(&name))
    }

    fn uri(entry: &str) -> String {
        format!("application://{entry}")
    }

    fn update(app_uri: &str, total: usize) -> Variant {
        let properties = VariantDict::new(None);
        properties.insert("count", total as i64);
        properties.insert("count-visible", total > 0);
        (app_uri, properties).to_variant()
    }

    fn session_bus() -> Option<gio::DBusConnection> {
        gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).ok()
    }

    fn has_dock(bus: &gio::DBusConnection) -> bool {
        bus.call_sync(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "NameHasOwner",
            Some(&(DOCK,).to_variant()),
            VariantTy::new("(b)").ok(),
            gio::DBusCallFlags::NONE,
            TIMEOUT_MS,
            gio::Cancellable::NONE,
        )
        .ok()
        .and_then(|reply| reply.get::<(bool,)>())
        .is_some_and(|(owned,)| owned)
    }

    #[cfg(test)]
    mod tests {
        use super::{update, uri};
        use gtk::glib::VariantDict;

        #[test]
        fn the_dock_gets_the_launcher_entry_and_the_exact_count() {
            let message = update(&uri("OpenIDEA.desktop"), 120);
            assert_eq!(message.type_().as_str(), "(sa{sv})");
            assert_eq!(message.child_value(0).str(), Some("application://OpenIDEA.desktop"));
            let properties = VariantDict::new(Some(&message.child_value(1)));
            assert_eq!(properties.lookup::<i64>("count").unwrap(), Some(120));
            assert_eq!(properties.lookup::<bool>("count-visible").unwrap(), Some(true));
        }

        #[test]
        fn the_dock_hides_the_count_when_no_task_waits() {
            let message = update(&uri("OpenIDEA.desktop"), 0);
            let properties = VariantDict::new(Some(&message.child_value(1)));
            assert_eq!(properties.lookup::<bool>("count-visible").unwrap(), Some(false));
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod native {
    pub fn show(_app: &tauri::AppHandle, _total: usize) {}
}

#[cfg(test)]
mod tests {
    use super::{Waiting, dock_label};

    fn waiting(windows: &[(&str, &[&str])]) -> Waiting {
        Waiting(windows.iter().map(|(w, tasks)| ((*w).into(), tasks.iter().map(|t| (*t).into()).collect())).collect())
    }

    #[test]
    fn counts_the_tasks_of_every_window() {
        let mut state = waiting(&[("main", &["a", "b"]), ("project-2", &["c", "d", "e"])]);
        assert_eq!(state.total(), 5);
        state.0.remove("main");
        assert_eq!(state.total(), 3);
    }

    #[test]
    fn counts_a_task_listed_in_two_windows_once() {
        let state = waiting(&[("main", &["chat", "a"]), ("project-2", &["chat"])]);
        assert_eq!(state.total(), 2);
    }

    #[test]
    fn shows_nothing_when_no_task_waits() {
        assert_eq!(waiting(&[]).total(), 0);
        assert_eq!(waiting(&[("main", &[]), ("project-2", &[])]).total(), 0);
    }

    #[test]
    fn caps_the_number_on_the_dock() {
        assert_eq!(dock_label(0), None);
        assert_eq!(dock_label(99).as_deref(), Some("99"));
        assert_eq!(dock_label(100).as_deref(), Some("99+"));
    }
}
