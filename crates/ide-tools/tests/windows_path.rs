#![cfg(windows)]

use ide_core::process::{exceeds_windows_cmd_limit, windows_child_path, windows_run_path};
use std::ffi::OsStr;

// This test owns its process PATH, just like the desktop app at startup.
#[test]
fn npm_has_room_for_local_bins_and_sees_tools_installed_after_startup() {
    let data = tempfile::tempdir().unwrap();
    ide_tools::extend_process_path(data.path());
    let dirs = ide_tools::tools_bin_dirs(data.path());
    let startup = std::env::var_os("PATH").unwrap();
    let mut entries: Vec<_> = std::env::split_paths(&startup).filter(|p| dirs.contains(p)).take(10).collect();
    let bin = entries[0].clone();
    let user = data.path().join("future-user-bin");
    entries.push(user.clone());
    // npm adds node_modules/.bin for the working directory and its ancestors.
    while std::env::join_paths(&entries).unwrap().to_string_lossy().encode_utf16().count() < 8000 {
        entries.push(format!(r"C:\user\{}\{}", "x".repeat(75), entries.len()).into());
    }
    let path = std::env::join_paths(entries).unwrap();
    let npm_path = |value: &OsStr| format!(r"C:\{}\node_modules\.bin;{}", "p".repeat(200), value.to_string_lossy());
    assert!(!exceeds_windows_cmd_limit(&path));
    assert!(exceeds_windows_cmd_limit(OsStr::new(&npm_path(&path))));

    for child in [
        windows_run_path(&path),
        windows_child_path(OsStr::new("powershell.exe"), &path),
        windows_child_path(OsStr::new("vtsls.cmd"), &path),
    ] {
        let child = child.as_deref().unwrap_or(&path);
        assert!(!exceeds_windows_cmd_limit(OsStr::new(&npm_path(child))));
        assert!(std::env::split_paths(child).any(|p| p == user));
        assert!(!std::env::split_paths(child).any(|p| p == bin));
    }
    let output = std::process::Command::new("cmd.exe")
        .args(["/d", "/c", "set PATH"])
        .env("PATH", npm_path(&windows_run_path(&path).unwrap()))
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&output.stdout).contains("future-user-bin"));

    std::fs::create_dir_all(&bin).unwrap();
    let next = windows_run_path(&path).unwrap_or(path);
    assert_eq!(std::env::split_paths(&next).next(), Some(bin));
}
