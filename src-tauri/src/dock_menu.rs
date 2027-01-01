//! The menu of the macOS Dock icon: New Window and the recent projects.
//!
//! AppKit asks the application delegate for it on every right click, so it is built from the app
//! menu's current labels and recent lists and needs no refresh. Its items act without a page: the
//! app may have no window, or only windows that are minimized, hidden or on another Space.
use crate::{
    macos::on_active_space,
    menu::{self, MenuState, RenderedItem},
    state::AppState,
    windows,
};
use objc2::{
    MainThreadMarker, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    sel,
};
use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
use objc2_foundation::{NSString, ns_string};
use std::{
    ffi::CStr,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use tauri::{AppHandle, Manager};

type DockMenu = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> *mut NSMenu;
type ItemChosen = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut NSMenuItem);

static APP: OnceLock<AppHandle> = OnceLock::new();

/// Adds `applicationDockMenu:` and the action of its items to tao's delegate, which has neither.
pub fn install(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let Some(mtm) = MainThreadMarker::new() else { return };
    let application = NSApplication::sharedApplication(mtm);
    let add = |class: *mut AnyClass, selector: Sel, imp: Imp, types: &CStr| {
        // SAFETY: `imp` has the signature `types` describes.
        unsafe { objc2::ffi::class_addMethod(class, selector, imp, types.as_ptr()) }.as_bool()
    };
    // SAFETY: the delegate is a live object, and both functions match their type encodings.
    unsafe {
        let delegate: *mut AnyObject = msg_send![&*application, delegate];
        if delegate.is_null() {
            return;
        }
        let class = objc2::ffi::object_getClass(delegate.cast()) as *mut AnyClass;
        let menu: Imp = std::mem::transmute(dock_menu as DockMenu);
        let chosen: Imp = std::mem::transmute(item_chosen as ItemChosen);
        if !add(class, sel!(openIdeaDockItemChosen:), chosen, c"v@:@")
            || !add(class, sel!(applicationDockMenu:), menu, c"@@:@")
        {
            tracing::warn!("could not add the Dock menu");
        }
    }
}

unsafe extern "C-unwind" fn dock_menu(this: *mut AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> *mut NSMenu {
    let items = MainThreadMarker::new().zip(APP.get()).and_then(|(mtm, app)| Some((mtm, current_items(app)?)));
    let Some((mtm, items)) = items else { return std::ptr::null_mut() };
    // SAFETY: AppKit passes the live delegate as `this`.
    Retained::autorelease_return(build(mtm, &items, unsafe { &*this }))
}

fn current_items(app: &AppHandle) -> Option<Vec<RenderedItem>> {
    let state = app.try_state::<AppState>()?;
    let menu_state = app.try_state::<MenuState>()?;
    let home = dirs::home_dir();
    let recent =
        menu::dock_recent(&state.recent.list(), &menu_state.remote_recent.lock(), &open_projects(app), home.as_deref());
    Some(menu::dock_items(&menu_state.config.lock(), &recent))
}

/// The project path of every open project window: the project it has open, or the one it is still
/// opening. Settings windows, Welcome windows and LightEdit windows hold no project.
fn open_projects(app: &AppHandle) -> Vec<PathBuf> {
    let windows_state = app.state::<windows::WindowsState>();
    app.webview_windows()
        .into_keys()
        .filter(|label| windows::auxiliary_parent(label).is_none())
        .filter_map(|label| {
            windows::window_project_path(app, &label).or_else(|| {
                let launch = windows_state.pending(&label)?;
                match launch.remote {
                    Some(remote) => Some(crate::remote_dev::remote_location(&remote.target, &remote.path).into()),
                    None => launch.project.map(Into::into),
                }
            })
        })
        .collect()
}

fn build(mtm: MainThreadMarker, items: &[RenderedItem], target: &AnyObject) -> Retained<NSMenu> {
    let menu = NSMenu::new(mtm);
    menu.setAutoenablesItems(false);
    for item in items {
        let (text, id) = match item {
            RenderedItem::Action { text, id, .. } => (text, Some(id)),
            RenderedItem::Placeholder { text, .. } => (text, None),
            _ => {
                menu.addItem(&NSMenuItem::separatorItem(mtm));
                continue;
            }
        };
        let native = NSMenuItem::new(mtm);
        native.setTitle(&NSString::from_str(text));
        native.setKeyEquivalent(ns_string!(""));
        native.setEnabled(id.is_some());
        if let Some(id) = id {
            // SAFETY: `target` is the delegate, which has this action and outlives the menu.
            unsafe {
                native.setTarget(Some(target));
                native.setAction(Some(sel!(openIdeaDockItemChosen:)));
                native.setRepresentedObject(Some(&NSString::from_str(id)));
            }
        }
        menu.addItem(&native);
    }
    menu
}

unsafe extern "C-unwind" fn item_chosen(_this: *mut AnyObject, _cmd: Sel, item: *mut NSMenuItem) {
    // SAFETY: AppKit passes the chosen item, or nil.
    let id = unsafe { item.as_ref() }
        .and_then(|item| item.representedObject())
        .and_then(|id| id.downcast::<NSString>().ok())
        .map(|id| id.to_string());
    // Like the app menu's items, these do nothing while a native dialog waits for an answer.
    let (Some(id), Some(app)) = (id, APP.get()) else { return };
    if crate::macos::native_modal_open() {
        return;
    }
    match id.strip_prefix(menu::RECENT_PREFIX) {
        Some(path) => open_recent(app, path.into()),
        None => windows::spawn_window(app, None),
    }
}

fn open_recent(app: &AppHandle, path: PathBuf) {
    // Joining the tabs of a window on another Space would take the user there.
    let join_tabs = windows::target_window(app).is_some_and(|w| on_active_space(&w));
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = windows::open_recent_project(&app, Path::new(&path), join_tabs) {
            tracing::warn!("cannot open the project chosen in the Dock menu: {}", e.message);
        }
    });
}
