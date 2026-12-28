//! The number of agent tasks that wait for the user, on the app's icon (macOS: the Dock icon;
//! Windows: the taskbar button of every window; Linux: the launcher, on desktops that show a count there).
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

/// The pictures `pnpm gen:icons` draws: 1 to 9 and 9+ in a grid of 4 columns.
#[cfg(any(windows, test))]
mod sheet {
    use tauri::image::Image;

    const COLUMNS: usize = 4;
    /// By the size of a cell: the small icon at 100, 125, 150 and 200 %.
    pub const SHEETS: [(usize, &[u8]); 4] = [
        (16, include_bytes!("../icons/taskbar-badges-16.png")),
        (20, include_bytes!("../icons/taskbar-badges-20.png")),
        (24, include_bytes!("../icons/taskbar-badges-24.png")),
        (32, include_bytes!("../icons/taskbar-badges-32.png")),
    ];

    /// The picture for `total` tasks as RGBA with its edge, at least `size` pixels when there is one.
    pub fn picture(total: usize, size: usize) -> Option<(usize, Vec<u8>)> {
        // Two digits do not fit; the description has the exact number.
        let cell = total.min(10).checked_sub(1)?;
        let (edge, png) = SHEETS.into_iter().find(|(edge, _)| *edge >= size).unwrap_or(SHEETS[SHEETS.len() - 1]);
        let sheet = Image::from_bytes(png).ok()?;
        let row = sheet.width() as usize * 4;
        let (left, top) = (cell % COLUMNS * edge * 4, cell / COLUMNS * edge);
        let pixels = sheet.rgba().chunks_exact(row).skip(top).take(edge);
        Some((edge, pixels.flat_map(|line| &line[left..left + edge * 4]).copied().collect()))
    }

    /// What a screen reader says for the picture.
    pub fn description(total: usize) -> String {
        format!("{total} agent task{} waiting for you", if total == 1 { "" } else { "s" })
    }
}

#[cfg(windows)]
pub use native::init;

#[cfg(windows)]
mod native {
    use super::sheet;
    use std::sync::{
        LazyLock,
        atomic::{AtomicUsize, Ordering},
    };
    use tauri::Manager;
    use windows::{
        Win32::{
            Foundation::HWND,
            System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
            UI::{
                Shell::{ITaskbarList3, TaskbarList},
                WindowsAndMessaging::HICON,
            },
        },
        core::{HSTRING, w},
    };
    use windows_sys::Win32::{
        Foundation::{LPARAM, LRESULT, WPARAM},
        UI::{
            HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{DestroyIcon, RegisterWindowMessageW, SM_CXSMICON, WM_NCDESTROY},
        },
    };

    const SUBCLASS: usize = 0x411;
    /// The number shown now, for buttons that appear later.
    static TOTAL: AtomicUsize = AtomicUsize::new(0);
    /// Sent to a window when its taskbar button is created: it is shown for the first time or again
    /// (a tab that was hidden), or Explorer restarted. A picture set before that is lost.
    static BUTTON_CREATED: LazyLock<u32> =
        LazyLock::new(|| unsafe { RegisterWindowMessageW(windows_sys::core::w!("TaskbarButtonCreated")) });

    pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
        tauri::plugin::Builder::new("app-badge")
            .on_window_ready(|window| {
                let Ok(hwnd) = window.hwnd().map(|hwnd| hwnd.0 as usize) else { return };
                // Subclasses must be installed and removed on the owning GUI thread.
                let _ = window.run_on_main_thread(move || {
                    if unsafe { SetWindowSubclass(hwnd as _, Some(window_proc), SUBCLASS, 0) } == 0 {
                        tracing::warn!("cannot watch the taskbar button: {}", std::io::Error::last_os_error());
                    }
                    if TOTAL.load(Ordering::Relaxed) > 0 {
                        report(show_on_button(hwnd, TOTAL.load(Ordering::Relaxed)));
                    }
                });
            })
            .build()
    }

    /// The same number on every window: by default the taskbar combines them into one button, which
    /// shows the picture of the window that changed last.
    pub fn show(app: &tauri::AppHandle, total: usize) {
        if TOTAL.swap(total, Ordering::Relaxed) == total {
            return;
        }
        for window in app.webview_windows().values() {
            if let Ok(hwnd) = window.hwnd() {
                report(show_on_button(hwnd.0 as usize, total));
            }
        }
    }

    fn report(result: windows::core::Result<()>) {
        if let Err(error) = result {
            tracing::debug!("cannot show the number of waiting agent tasks: {error}");
        }
    }

    fn show_on_button(hwnd: usize, total: usize) -> windows::core::Result<()> {
        let window = HWND(hwnd as _);
        let taskbar: ITaskbarList3 = unsafe { CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER) }?;
        unsafe { taskbar.HrInit() }?;
        let size = unsafe { GetSystemMetricsForDpi(SM_CXSMICON, GetDpiForWindow(hwnd as _)) };
        let Some((edge, picture)) = sheet::picture(total, size.max(0) as usize) else {
            // Not null: screen readers would go on reading the last number.
            return unsafe { taskbar.SetOverlayIcon(window, HICON::default(), w!("")) };
        };
        let icon = crate::app_icon::create_icon(picture, edge as i32);
        if icon.is_null() {
            return Err(windows::core::Error::from_thread());
        }
        let description = HSTRING::from(sheet::description(total));
        let shown = unsafe { taskbar.SetOverlayIcon(window, HICON(icon), &description) };
        // The taskbar keeps its own copy.
        unsafe { DestroyIcon(icon) };
        shown
    }

    unsafe extern "system" fn window_proc(
        hwnd: windows_sys::Win32::Foundation::HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if message == WM_NCDESTROY {
            unsafe { RemoveWindowSubclass(hwnd, Some(window_proc), SUBCLASS) };
        }
        let result = unsafe { DefSubclassProc(hwnd, message, wparam, lparam) };
        // 0: the message could not be registered.
        if message != 0 && message == *BUTTON_CREATED {
            report(show_on_button(hwnd as usize, TOTAL.load(Ordering::Relaxed)));
        }
        result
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

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod native {
    pub fn show(_app: &tauri::AppHandle, _total: usize) {}
}

#[cfg(test)]
mod tests {
    use super::{Waiting, dock_label, sheet};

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

    #[test]
    fn has_a_taskbar_picture_for_every_number_and_size() {
        for (edge, _) in sheet::SHEETS {
            let pictures: Vec<_> = (1..=10).map(|total| sheet::picture(total, edge).unwrap()).collect();
            for (n, (size, pixels)) in pictures.iter().enumerate() {
                assert_eq!((*size, pixels.len()), (edge, edge * edge * 4));
                assert!(!pictures[..n].contains(&pictures[n]), "{} looks like a smaller number", n + 1);
            }
            assert_eq!(sheet::picture(120, edge), sheet::picture(10, edge));
        }
        assert_eq!(sheet::picture(0, 16), None);
    }

    #[test]
    fn picks_the_taskbar_picture_that_is_not_scaled_up() {
        let edge = |size| sheet::picture(1, size).unwrap().0;
        assert_eq!([16, 17, 28, 32, 48].map(edge), [16, 20, 32, 32, 32]);
    }

    #[test]
    fn describes_the_exact_number_on_the_taskbar() {
        assert_eq!(sheet::description(1), "1 agent task waiting for you");
        assert_eq!(sheet::description(12), "12 agent tasks waiting for you");
    }
}
