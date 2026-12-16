// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "macos")]
mod macos_webview;
#[cfg(any(windows, test))]
mod windows_update;

/// What `go` can start as the `-toolexec` wrapper for as long as the app runs.
fn toolexec_executable() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    // An AppImage's mounted executable doesn't run without the image's environment, which
    // children don't get. `APPIMAGE` is inherited, so only trust it for the mounted one.
    #[cfg(target_os = "linux")]
    if let (Some(image), Some(appdir)) = (std::env::var_os("APPIMAGE"), std::env::var_os("APPDIR"))
        && !appdir.is_empty()
        && exe.starts_with(appdir)
    {
        return Some(image.into());
    }
    Some(exe)
}

fn main() {
    // Started by `go` as the `-toolexec` wrapper: before anything reads the tool's arguments.
    if let Some(code) = ide_sdk::go_source_tree::run_toolexec_helper() {
        std::process::exit(code);
    }
    if let Some(exe) = toolexec_executable() {
        ide_sdk::go_source_tree::set_toolexec_helper(exe);
    }
    #[cfg(windows)]
    if let Some(code) = ide_run::run_interrupt_helper() {
        std::process::exit(code);
    }
    // Started by `ssh` / `git` as their askpass program: answer and exit, no UI.
    if let Some(code) = ide_ssh::askpass::run_helper() {
        std::process::exit(code);
    }
    #[cfg(windows)]
    if windows_update::relaunched_from_desktop() {
        return;
    }
    // A portable install's `openidea.properties` moves the data directories.
    ide_host::data_dirs::load_properties_file();
    #[cfg(target_os = "macos")]
    macos_webview::ensure_modern_webkit();
    openidea_lib::run()
}
