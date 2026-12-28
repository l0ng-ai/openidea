//! GTK file chooser for Linux sessions where the dialog plugin has nothing to show.
//!
//! The dialog plugin is built with rfd's `xdg-portal` backend so KDE and GNOME show their own
//! chooser. A failed dialog looks like a cancellation to the UI, so check the file chooser
//! before opening it. GTK3 is already linked by the webview.

use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, IpcPath};
use serde::Deserialize;
use specta::Type;
use std::path::PathBuf;

#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct GtkFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct GtkPickOptions {
    pub title: Option<String>,
    pub default_path: Option<PathBuf>,
    pub directory: bool,
    pub multiple: bool,
    /// A save dialog: one path, with overwrite confirmation.
    pub save: bool,
    pub filters: Vec<GtkFilter>,
}

/// Whether to use the built-in GTK chooser when the desktop picker is unavailable.
/// The welcome window opens projects with this picker, so no trust check.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn file_dialog_needs_gtk() -> bool {
    #[cfg(target_os = "linux")]
    {
        tauri::async_runtime::spawn_blocking(linux::needs_gtk).await.unwrap_or(true)
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Shows a GTK file chooser attached to `window`. `None` when the user cancels.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn gtk_pick_paths(window: tauri::Window, options: GtkPickOptions) -> IdeResult<Option<Vec<IpcPath>>> {
    #[cfg(target_os = "linux")]
    {
        let picked = gtk::glib::MainContext::default()
            .spawn_from_within(move || async move { linux::pick(window.gtk_window().ok().as_ref(), &options).await })
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?;
        Ok(picked.map(|paths| paths.into_iter().map(IpcPath).collect()))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (window, options);
        Err(IdeError::unavailable("The GTK file chooser is only available on Linux"))
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::GtkPickOptions;
    use gtk::gio;
    use gtk::prelude::*;
    use std::path::PathBuf;

    pub fn needs_gtk() -> bool {
        if let Ok(connection) = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE) {
            // A registered portal may lack FileChooser if its desktop backend failed to start.
            match connection.call_sync(
                Some("org.freedesktop.portal.Desktop"),
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.DBus.Properties",
                "Get",
                Some(&("org.freedesktop.portal.FileChooser", "version").to_variant()),
                None,
                gio::DBusCallFlags::NONE,
                250,
                gio::Cancellable::NONE,
            ) {
                Ok(_) => return false,
                Err(err) if err.matches(gio::DBusError::ServiceUnknown) => {}
                Err(_) => return true,
            }
        }
        // rfd can reach zenity promptly when the portal is absent, but waits on a broken portal.
        gtk::glib::find_program_in_path("zenity").is_none()
    }

    pub async fn pick(parent: Option<&gtk::ApplicationWindow>, options: &GtkPickOptions) -> Option<Vec<PathBuf>> {
        let action = match (options.save, options.directory) {
            (true, _) => gtk::FileChooserAction::Save,
            (false, true) => gtk::FileChooserAction::SelectFolder,
            (false, false) => gtk::FileChooserAction::Open,
        };
        let accept = if options.save { "_Save" } else { "_Open" };
        let dialog = gtk::FileChooserDialog::with_buttons(
            Some(options.title.as_deref().unwrap_or(if options.save { "Save" } else { "Open" })),
            parent,
            action,
            &[("_Cancel", gtk::ResponseType::Cancel), (accept, gtk::ResponseType::Accept)],
        );
        dialog.set_modal(true);
        dialog.set_destroy_with_parent(true);
        dialog.set_select_multiple(options.multiple && !options.save);
        dialog.set_do_overwrite_confirmation(options.save);
        if let Some(default) = &options.default_path {
            if default.is_dir() {
                let _ = dialog.set_current_folder(default);
            } else {
                if let Some(parent) = default.parent().filter(|p| p.is_dir()) {
                    let _ = dialog.set_current_folder(parent);
                }
                if options.save {
                    if let Some(name) = default.file_name() {
                        dialog.set_current_name(&name.to_string_lossy());
                    }
                } else if default.is_file() {
                    let _ = dialog.set_filename(default);
                }
            }
        } else if options.directory {
            // GTK's Recent view can leave Open disabled for a folder typed with Ctrl+L.
            let _ = dialog.set_current_folder(gtk::glib::home_dir());
        }
        for filter in options.filters.iter().filter(|f| !f.extensions.is_empty()) {
            let gtk_filter = gtk::FileFilter::new();
            gtk_filter.set_name(Some(&filter.name));
            for extension in &filter.extensions {
                if extension == "*" {
                    gtk_filter.add_pattern("*");
                } else {
                    // GTK patterns are case sensitive; match `.TXT` as well as `.txt`.
                    let ext: String = extension
                        .chars()
                        .map(|c| {
                            if c.is_ascii_alphabetic() {
                                format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase())
                            } else {
                                c.to_string()
                            }
                        })
                        .collect();
                    gtk_filter.add_pattern(&format!("*.{ext}"));
                }
            }
            dialog.add_filter(gtk_filter);
        }
        let response = dialog.run_future().await;
        let paths = (response == gtk::ResponseType::Accept).then(|| dialog.filenames());
        dialog.close();
        paths.filter(|p| !p.is_empty())
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use gtk::gio;
    use gtk::prelude::*;

    #[test]
    #[ignore = "TestDBus changes the process environment, run this test alone"]
    fn registered_portal_without_a_file_chooser_needs_gtk() {
        let bus = gio::TestDBus::new(gio::TestDBusFlags::NONE);
        bus.up();
        // Own the portal's name without exporting the FileChooser interface.
        let connection = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).unwrap();
        let reply = connection
            .call_sync(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "RequestName",
                Some(&("org.freedesktop.portal.Desktop", 0u32).to_variant()),
                None,
                gio::DBusCallFlags::NONE,
                1000,
                gio::Cancellable::NONE,
            )
            .unwrap();
        assert_eq!(reply.get::<(u32,)>(), Some((1,)));
        assert!(linux::needs_gtk());
        drop(connection);
        bus.down();
    }

    /// Needs a display and no portal service, e.g. `xvfb-run` with no session bus.
    #[test]
    #[ignore = "needs a display"]
    fn gtk_chooser_opens_without_a_portal_or_zenity() {
        gtk::init().expect("a display");
        assert!(linux::needs_gtk(), "run without a session bus or zenity");
        let mut options = GtkPickOptions {
            title: Some("Open Folder".into()),
            default_path: None,
            directory: true,
            multiple: false,
            save: false,
            filters: vec![],
        };
        // Accept the chooser once it is on screen, and note its title.
        let accept = || {
            let chooser =
                gtk::Window::list_toplevels().into_iter().find_map(|w| w.downcast::<gtk::FileChooserDialog>().ok());
            let chooser = chooser.expect("the chooser is shown");
            assert_eq!(chooser.title().as_deref(), Some("Open Folder"));
            assert!(chooser.is_visible());
            assert!(chooser.is_modal());
            chooser.response(gtk::ResponseType::Accept);
            gtk::glib::ControlFlow::Break
        };
        for default in [None, Some(std::env::temp_dir())] {
            options.default_path = default.clone();
            gtk::glib::timeout_add_local(std::time::Duration::from_millis(500), accept);
            let picked = gtk::glib::MainContext::default()
                .block_on(linux::pick(None, &options))
                .expect("the chooser returned the accepted folder");
            assert_eq!(picked, vec![default.unwrap_or_else(gtk::glib::home_dir)]);
        }
    }
}

ide_command::desktop_domain!(file_dialog_needs_gtk, gtk_pick_paths);
