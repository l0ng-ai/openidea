//! Lists the Unity Editors to attach to through UnityDebug's discovery (`unity-debug list`).

use crate::{
    adapter,
    attach::{AttachKind, AttachableProcess},
};
use ide_core::{IdeError, IdeResult};
use std::{path::PathBuf, process::Stdio, time::Duration};

/// Waits until Mono reports its threads.
pub(crate) async fn wait_for_threads(session: &crate::session::Session) -> IdeResult<()> {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let body = session.conn.request_timeout("threads", serde_json::json!({}), Duration::from_secs(5)).await?;
            if body.get("threads").and_then(serde_json::Value::as_array).is_some_and(|t| !t.is_empty()) {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .map_err(|_| {
        IdeError::unavailable(
            "Unity debugger did not become ready. Enable Editor Attaching and Debug Mode in Unity, then retry.",
        )
    })?
}

// Mono binds breakpoints asynchronously and resumes threads itself during startup: wait for that burst to end.
pub(crate) async fn settle_startup(session: &crate::session::Session) {
    *session.unity_startup_activity.lock() = std::time::Instant::now();
    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        while session.unity_startup_activity.lock().elapsed() < Duration::from_secs(1) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
}

pub fn require_runtime(cwd: &std::path::Path) -> IdeResult<()> {
    if cfg!(unix) && ide_core::tool_path::find_command("mono", &ide_core::tool_path::search_path(), cwd).is_none() {
        return Err(IdeError::unavailable(
            "Unity Debugger requires Mono. Install Mono, make sure mono is on PATH, then refresh the Unity process list.",
        ));
    }
    Ok(())
}

const NOT_INSTALLED: &str = "debug adapter `unity` not found. Install Unity Debugger in Settings > Language Servers or configure the unity-debug tool path";

pub async fn editors(command: Option<String>, cwd: PathBuf) -> IdeResult<Vec<AttachableProcess>> {
    require_runtime(&cwd)?;
    let command = command.unwrap_or_else(|| "unity-debug".into());
    let lookup = command.clone();
    let dir = cwd.clone();
    let binary = tokio::task::spawn_blocking(move || adapter::resolve_binary(&lookup, &dir))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
        .ok_or_else(|| IdeError::unavailable(NOT_INSTALLED))?;
    let mut cmd = std::process::Command::new(binary);
    cmd.current_dir(&cwd).env("PATH", ide_core::tool_path::search_path());
    let mut cmd = tokio::process::Command::from(ide_core::process::prepare_tool_async(cmd, None).await?);
    cmd.arg("list").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(15), cmd.output())
        .await
        .map_err(|_| {
            IdeError::unavailable("Unity process discovery timed out. Check that Unity Editor is responsive.")
        })?
        .map_err(|e| IdeError::unavailable(format!("Cannot start Unity process discovery: {e}")))?;
    if !out.status.success() {
        return Err(IdeError::unavailable(format!(
            "Unity process discovery failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let mut rows = parse_editors(&String::from_utf8_lossy(&out.stdout));
    #[cfg(windows)]
    if !rows.is_empty() {
        match editor_process_ids() {
            Ok(editors) => rows.retain(|p| editors.contains(&p.pid)),
            Err(error) => tracing::warn!(%error, "Unity process filtering failed; using adapter discovery results"),
        }
    }
    // The Editor of the open project comes first; the user picks which one to attach to.
    let pid = editor_instance_pid(&cwd);
    for row in &mut rows {
        if Some(row.pid) == pid {
            row.command_line = cwd.to_string_lossy().into_owned();
        }
    }
    rows.sort_by_key(|p| Some(p.pid) != pid);
    Ok(rows)
}

fn editor_instance_pid(cwd: &std::path::Path) -> Option<u32> {
    let path = cwd.join("Library/EditorInstance.json");
    std::fs::File::open(path).ok().and_then(|file| {
        use std::io::Read;
        let json: serde_json::Value = serde_json::from_reader(file.take(4096)).ok()?;
        json.get("process_id")?.as_u64().and_then(|n| u32::try_from(n).ok())
    })
}

/// Discovers a running Unity 7 (CoreCLR) Editor from `Library/EditorInstance.json` so
/// `netcoredbg` can attach without Mono or `unity-debug` (and before the IDE UDP connection opens).
pub fn coreclr_editor(cwd: &std::path::Path) -> IdeResult<Vec<AttachableProcess>> {
    coreclr_editor_if(cwd, is_unity_editor)
}

/// The editor executables: Unity and Tuanjie Engine (a Unity 2022 LTS derivative).
fn is_editor_executable(name: &str) -> bool {
    ["Unity.exe", "Tuanjie.exe", "Unity", "Tuanjie"].iter().any(|known| name.eq_ignore_ascii_case(known))
}

/// A crashed Editor leaves `EditorInstance.json` behind, and its process id can be reused.
#[cfg(windows)]
fn is_unity_editor(pid: u32) -> bool {
    match editor_process_ids() {
        Ok(editors) => editors.contains(&pid),
        Err(error) => {
            tracing::warn!(%error, "Unity process filtering failed; trusting EditorInstance.json");
            true
        }
    }
}

/// A crashed Editor leaves `EditorInstance.json` behind, and its process id can be reused.
#[cfg(unix)]
fn is_unity_editor(pid: u32) -> bool {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let exe = ide_workspace::memory::exe_path(pid);
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let exe = std::fs::read_link(format!("/proc/{pid}/exe")).ok();
    exe.is_some_and(|path| path.file_name().and_then(|name| name.to_str()).is_some_and(is_editor_executable))
}

fn coreclr_editor_if(cwd: &std::path::Path, is_editor: impl Fn(u32) -> bool) -> IdeResult<Vec<AttachableProcess>> {
    let Some(pid) = editor_instance_pid(cwd) else {
        return Ok(Vec::new());
    };
    if !ide_core::process::process_alive(pid) || !is_editor(pid) {
        return Ok(Vec::new());
    }
    let project_name = cwd.file_name().and_then(|n| n.to_str()).unwrap_or("Unity");
    Ok(vec![AttachableProcess {
        pid,
        name: format!("Unity Editor ({project_name})"),
        command_line: cwd.to_string_lossy().into_owned(),
        kind: AttachKind::Unity,
        adapter: "netcoredbg".into(),
        host: None,
        port: None,
    }])
}

#[cfg(windows)]
fn editor_process_ids() -> IdeResult<std::collections::HashSet<u32>> {
    use std::collections::HashMap;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
        },
    };

    let mut unity = HashMap::new();
    // The adapter also finds the asset import worker processes: keep the Unity processes whose parent isn't Unity.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error().into());
        }
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..std::mem::zeroed() };
        let mut found = Process32FirstW(snapshot, &mut entry);
        if found == 0 {
            let error = std::io::Error::last_os_error();
            CloseHandle(snapshot);
            return Err(error.into());
        }
        while found != 0 {
            let end = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
            if is_editor_executable(&name) {
                unity.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            }
            found = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
    Ok(unity.iter().filter_map(|(&pid, parent)| (!unity.contains_key(parent)).then_some(pid)).collect())
}

pub fn parse_editors(output: &str) -> Vec<AttachableProcess> {
    let mut editors = Vec::new();
    for line in output.lines() {
        let line = line.trim().trim_start_matches('\u{feff}');
        let tuanjie = line.starts_with("Tuanjie Editor (");
        if !tuanjie && !line.starts_with("Unity Editor (") {
            continue;
        }
        // 3.0.1 prints `Unity Editor (Unity) (123)`; later versions append the project name.
        let Some((name, pid, project)) = line.match_indices(" (").find_map(|(at, _)| {
            let (id, project) = line[at + 2..].split_once(')')?;
            let pid = id.parse::<u32>().ok().filter(|n| *n > 0)?;
            Some((&line[..at], pid, project))
        }) else {
            continue;
        };
        if editors.iter().any(|p: &AttachableProcess| p.pid == pid) {
            continue;
        }
        editors.push(AttachableProcess {
            pid,
            name: if tuanjie { "Tuanjie Editor".into() } else { "Unity Editor".into() },
            command_line: if project.trim().is_empty() { name.into() } else { project.trim().into() },
            kind: AttachKind::Unity,
            adapter: "unity".into(),
            host: None,
            port: None,
        });
    }
    editors.sort_by(|a, b| a.command_line.cmp(&b.command_line).then(a.pid.cmp(&b.pid)));
    editors
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_editor_ids_and_projects_without_mistaking_players_or_logs_for_editors() {
        let rows = parse_editors(
            "\u{feff}Unity Editor (Unity) (42) Game (Test)\r\nUnity Editor (7) My Game\nUnity Editor (42) duplicate\nTuanjie Editor (77) My Tuanjie Game\nWindowsPlayer (123) Player\nUnity Hub (44)\nUnity Editor (invalid)\nUnity Editor (0)\nlog text",
        );
        assert_eq!(rows.len(), 3);
        assert_eq!((rows[0].pid, rows[0].command_line.as_str()), (42, "Game (Test)"));
        assert_eq!(rows[1].pid, 7);
        assert_eq!((rows[2].pid, rows[2].name.as_str()), (77, "Tuanjie Editor"));
        assert!(rows.iter().all(|p| p.kind == AttachKind::Unity && p.adapter == "unity"));
        assert!(is_editor_executable("Tuanjie.exe"));
        assert!(is_editor_executable("unity"));
        assert!(!is_editor_executable("Unity Hub.exe"));
    }

    #[test]
    fn discovers_coreclr_editor_from_editor_instance_json_with_netcoredbg() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        assert!(coreclr_editor(root).unwrap().is_empty());

        std::fs::create_dir_all(root.join("Library")).unwrap();
        let pid = std::process::id();
        std::fs::write(
            root.join("Library/EditorInstance.json"),
            format!(r#"{{"process_id": {pid}, "version": "7000.0.0a1"}}"#),
        )
        .unwrap();
        // The test process is alive but is not Unity: its id stands for a reused one.
        assert!(coreclr_editor_if(root, |_| false).unwrap().is_empty());
        assert!(coreclr_editor(root).unwrap().is_empty());

        let rows = coreclr_editor_if(root, |_| true).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].pid, pid);
        assert_eq!(rows[0].kind, AttachKind::Unity);
        assert_eq!(rows[0].adapter, "netcoredbg");
    }
}
