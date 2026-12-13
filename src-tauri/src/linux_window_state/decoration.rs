use gtk::gio::{self, prelude::*};
use std::path::PathBuf;

const WM_SCHEMA: &str = "org.gnome.desktop.wm.preferences";
const CLASSIC_SCHEMA: &str = "org.gnome.shell.extensions.classic-overrides";
const KEY: &str = "button-layout";

pub(super) fn read(gtk_layout: Option<String>, wayland: bool) -> Option<String> {
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
    let appimage = std::env::var_os("APPDIR").is_some_and(|dir| !dir.is_empty());
    if !uses_host_schema(wayland, appimage, &desktop) {
        return gtk_layout;
    }
    let current = gio::SettingsSchemaSource::default().and_then(|source| layout_from_source(&source, &desktop, None));
    if !matches_schema_layout(gtk_layout.as_deref(), current.as_deref()) {
        return gtk_layout;
    }
    host_source()
        .and_then(|source| layout_from_source(&source, &desktop, None))
        .filter(|layout| ide_core::platform::WindowButtonLayout::from_gtk_decoration_layout(layout).is_some())
        .or(gtk_layout)
}

fn matches_schema_layout(gtk_layout: Option<&str>, schema_layout: Option<&str>) -> bool {
    use ide_core::platform::WindowButtonLayout;
    gtk_layout
        .and_then(WindowButtonLayout::from_gtk_decoration_layout)
        .zip(schema_layout.and_then(WindowButtonLayout::from_gtk_decoration_layout))
        .is_some_and(|(gtk, schema)| gtk == schema)
}

fn uses_host_schema(wayland: bool, appimage: bool, desktop: &str) -> bool {
    wayland
        && appimage
        && desktop
            .split(':')
            .any(|name| name.eq_ignore_ascii_case("GNOME") || name.eq_ignore_ascii_case("GNOME-Classic"))
}

fn host_source() -> Option<gio::SettingsSchemaSource> {
    use ide_core::process::host_var_os;
    let mut dirs = Vec::new();
    if let Some(schema_dirs) = host_var_os("GSETTINGS_SCHEMA_DIR") {
        dirs.extend(std::env::split_paths(&schema_dirs));
    }
    let data_home = host_var_os("XDG_DATA_HOME").filter(|value| !value.is_empty()).map(PathBuf::from).or_else(|| {
        host_var_os("HOME").filter(|value| !value.is_empty()).map(|home| PathBuf::from(home).join(".local/share"))
    });
    if let Some(home) = data_home {
        dirs.push(home.join("glib-2.0/schemas"));
    }
    let data_dirs = host_var_os("XDG_DATA_DIRS")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    dirs.extend(std::env::split_paths(&data_dirs).map(|dir| dir.join("glib-2.0/schemas")));
    schema_source(dirs)
}

fn schema_source(dirs: Vec<PathBuf>) -> Option<gio::SettingsSchemaSource> {
    // Do not inherit GLib's default source: AppImages prepend their own desktop schemas.
    dirs.into_iter().rev().fold(None, |parent, dir| {
        gio::SettingsSchemaSource::from_directory(dir, parent.as_ref(), false).ok().or(parent)
    })
}

fn layout_from_source(
    source: &gio::SettingsSchemaSource,
    desktop: &str,
    backend: Option<&gio::SettingsBackend>,
) -> Option<String> {
    let classic = desktop.split(':').any(|name| name.eq_ignore_ascii_case("GNOME-Classic"));
    let schema =
        classic.then(|| source.lookup(CLASSIC_SCHEMA, true)).flatten().or_else(|| source.lookup(WM_SCHEMA, true))?;
    if !schema.has_key(KEY) || schema.path().is_none() {
        return None;
    }
    let settings = gio::Settings::new_full(&schema, backend, None);
    settings.value(KEY).str().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn schemas(default: &str, classic: Option<&str>) -> tempfile::TempDir {
        let schema = |id: &str, path: &str, value: &str| {
            format!(
                "<schema id='{id}' path='{path}'><key name='button-layout' type='s'><default>'{value}'</default></key></schema>"
            )
        };
        let mut xml = schema(WM_SCHEMA, "/org/gnome/desktop/wm/preferences/", default);
        if let Some(value) = classic {
            xml.push_str(&schema(CLASSIC_SCHEMA, "/org/gnome/shell/extensions/classic-overrides/", value));
        }
        compile_schemas(&xml)
    }

    fn compile_schemas(xml: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("test.gschema.xml"), format!("<schemalist>{xml}</schemalist>")).unwrap();
        let output = ide_core::process::prepare(std::process::Command::new("glib-compile-schemas").arg(dir.path()))
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        dir
    }

    #[test]
    fn only_gnome_appimages_on_wayland_use_host_schemas() {
        assert!(uses_host_schema(true, true, "ubuntu:GNOME"));
        assert!(uses_host_schema(true, true, "GNOME-Classic:GNOME"));
        for (wayland, appimage, desktop) in
            [(false, true, "GNOME"), (true, false, "GNOME"), (true, true, "KDE"), (true, true, "")]
        {
            assert!(!uses_host_schema(wayland, appimage, desktop));
        }
    }

    #[test]
    fn a_distinct_gtk_override_is_not_replaced() {
        assert!(matches_schema_layout(Some("menu:close"), Some("appmenu:close")));
        assert!(!matches_schema_layout(Some("close,minimize,maximize:"), Some("appmenu:close")));
        assert!(!matches_schema_layout(Some(":minimize,maximize,close"), Some("appmenu:close")));
        assert!(!matches_schema_layout(None, Some("appmenu:close")));
        assert!(!matches_schema_layout(Some("menu:close"), None));
    }

    #[test]
    fn host_defaults_do_not_inherit_the_bundled_close_only_layout() {
        let bundled = schemas("appmenu:close", None);
        let host = schemas(":minimize,maximize,close", None);
        let backend = gio::memory_settings_backend_new();
        let bundled = schema_source(vec![bundled.path().into()]).unwrap();
        let host = schema_source(vec![host.path().into()]).unwrap();
        assert_eq!(layout_from_source(&bundled, "GNOME", Some(&backend)).as_deref(), Some("appmenu:close"));
        assert_eq!(layout_from_source(&host, "GNOME", Some(&backend)).as_deref(), Some(":minimize,maximize,close"));
    }

    #[test]
    fn user_layouts_override_host_defaults_including_close_only() {
        let dir = schemas(":minimize,maximize,close", None);
        let source = schema_source(vec![dir.path().into()]).unwrap();
        let backend = gio::memory_settings_backend_new();
        let settings = gio::Settings::new_full(&source.lookup(WM_SCHEMA, true).unwrap(), Some(&backend), None);
        for layout in ["appmenu:close", "close,maximize,minimize:"] {
            settings.set_string(KEY, layout).unwrap();
            assert_eq!(layout_from_source(&source, "GNOME", Some(&backend)).as_deref(), Some(layout));
        }
    }

    #[test]
    fn schema_search_order_and_missing_directories_are_preserved() {
        let first = schemas("close,minimize,maximize:", None);
        let second = schemas(":minimize,maximize,close", None);
        let source =
            schema_source(vec![first.path().join("missing"), first.path().into(), second.path().into()]).unwrap();
        let backend = gio::memory_settings_backend_new();
        assert_eq!(layout_from_source(&source, "GNOME", Some(&backend)).as_deref(), Some("close,minimize,maximize:"));
        assert!(schema_source(vec![first.path().join("missing")]).is_none());
    }

    #[test]
    fn missing_or_incompatible_schemas_leave_gtk_as_the_fallback() {
        let backend = gio::memory_settings_backend_new();
        for xml in [
            "<schema id='org.openidea.test' path='/org/openidea/test/'/>",
            "<schema id='org.gnome.desktop.wm.preferences' path='/org/gnome/desktop/wm/preferences/'/>",
            "<schema id='org.gnome.desktop.wm.preferences'><key name='button-layout' type='s'><default>':close'</default></key></schema>",
            "<schema id='org.gnome.desktop.wm.preferences' path='/org/gnome/desktop/wm/preferences/'><key name='button-layout' type='b'><default>true</default></key></schema>",
        ] {
            let dir = compile_schemas(xml);
            let source = schema_source(vec![dir.path().into()]).unwrap();
            assert_eq!(layout_from_source(&source, "GNOME", Some(&backend)), None);
        }
    }

    #[test]
    fn gnome_classic_uses_its_override_and_falls_back_to_the_normal_schema() {
        let dir = schemas(":minimize,maximize,close", Some("menu:minimize,close"));
        let source = schema_source(vec![dir.path().into()]).unwrap();
        let backend = gio::memory_settings_backend_new();
        assert_eq!(
            layout_from_source(&source, "GNOME-Classic:GNOME", Some(&backend)).as_deref(),
            Some("menu:minimize,close")
        );
        assert_eq!(layout_from_source(&source, "GNOME", Some(&backend)).as_deref(), Some(":minimize,maximize,close"));
        let dir = schemas(":close", None);
        let source = schema_source(vec![dir.path().into()]).unwrap();
        assert_eq!(layout_from_source(&source, "GNOME-Classic:GNOME", Some(&backend)).as_deref(), Some(":close"));
    }
}
