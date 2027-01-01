// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "macos")]
mod macos_webview;
#[cfg(any(windows, test))]
mod windows_update;

fn main() {
    // Started by the elevation helper launcher: run one requested process as administrator.
    if let Some(code) = ide_core::elevated::run_helper() {
        std::process::exit(code);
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
