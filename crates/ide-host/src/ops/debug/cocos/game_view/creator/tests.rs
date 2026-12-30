//! Synthetic process rows and temporary paths only. No editor is started or signalled.
use super::*;
use std::fs;

fn editor(base: &Path) -> PathBuf {
    base.join("Creator with spaces").join(&config().game_view.creator_executable)
}

fn process(pid: u32, exe: &Path, flags: &str) -> RawProcess {
    RawProcess { pid, exe: exe.display().to_string(), args: format!(r#""{}" {flags}"#, exe.display()) }
}

#[test]
fn only_the_exact_project_main_process_qualifies() {
    let temp = tempfile::tempdir().unwrap();
    let exe = editor(temp.path());
    let root = temp.path().join("Game with spaces");
    let other = temp.path().join("Game with spaces 2");
    for dir in [&root, &other] {
        fs::create_dir(dir).unwrap();
    }
    let root = installation::local(&root).unwrap();
    let archive = exe.parent().unwrap().join(&config().game_view.creator_archive);
    let project = format!(r#"--project "{}""#, root.display());
    let argv = format!(r#""{}" {} --can-show-upgrade-dialog true"#, archive.display(), project);
    let mut rows = vec![
        process(1, &exe, &format!(r#"--project "{}""#, other.display())),
        process(2, &exe, &format!("{project} --type=renderer --remote-debugging-port=9222")),
        process(3, &temp.path().join("chrome.exe"), &project),
        process(4, &exe, &format!("--type gpu-process {project}")),
    ];
    assert!(select(&root, &rows).unwrap().is_none());
    let image = exe.display().to_string();
    let unknown = RawProcess { pid: 8, exe: image.clone(), args: image };
    assert!(matches!(select(&root, &[unknown]), Err(FindError::Unavailable)));
    rows.push(process(5, &exe, &argv));
    assert_eq!(select(&root, &rows).unwrap().map(|(row, port)| (row.pid, port)), Some((5, None)));
    rows.push(process(6, &exe, &project));
    assert!(matches!(select(&root, &rows), Err(FindError::Ambiguous)));
}

#[test]
fn accepts_only_an_interactive_project_command_and_unambiguous_debug_port() {
    let temp = tempfile::tempdir().unwrap();
    let root = installation::local(temp.path()).unwrap();
    let exe = editor(temp.path());
    let project = format!(r#"--project="{}""#, root.display());
    let lookup = |flags: &str| {
        let rows = [process(7, &exe, &format!("{project} {flags}"))];
        select(&root, &rows).map(|found| found.map(|(_, port)| port))
    };
    assert_eq!(
        lookup(
            r#"--user-data-dir="D:\Test profile" --remote-debugging-address=127.0.0.1 --remote-debugging-port=52741"#
        ),
        Ok(Some(Some(52741)))
    );
    assert_eq!(lookup("--remote-debugging-port 52741 --can-show-upgrade-dialog=false"), Ok(Some(Some(52741))));
    assert_eq!(lookup("--can-show-upgrade-dialog=false"), Ok(Some(None)));
    assert_eq!(lookup(&project), Err(FindError::Ambiguous));
    assert_eq!(lookup("--remote-debugging-port 1000 --remote-debugging-port=1000"), Err(FindError::Ambiguous));
    for flags in [
        "--remote-debugging-port=0",
        "--remote-debugging-port=65536",
        "--remote-debugging-port=+9000",
        "--remote-debugging-port",
        "--remote-debugging-address=0.0.0.0 --remote-debugging-port=52100",
        "--remote-debugging-address=127.0.0.2 --remote-debugging-port=52100",
        "--build platform=web-desktop",
        "--test",
        "--can-show-upgrade-dialog --build",
        "another.asar",
    ] {
        assert_eq!(lookup(flags), Err(FindError::Unsupported), "{flags}");
    }
}

#[test]
fn only_the_selected_project_and_loopback_flags_are_passed_to_creator() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("Game & Editor");
    let exe = editor(temp.path());
    let cmd = command(&root, &exe, 53421).unwrap();
    assert_eq!(cmd.get_program(), exe.as_os_str());
    assert_eq!(cmd.get_current_dir(), exe.parent());
    let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    assert_eq!(
        args,
        [
            "--project".to_owned(),
            to_ipc(&root),
            "--remote-debugging-address=127.0.0.1".to_owned(),
            "--remote-debugging-port=53421".to_owned(),
        ]
    );
    for name in ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"] {
        assert!(cmd.get_envs().any(|(k, value)| k == name && value.is_none()));
    }
    assert!(command(&root, &exe, 0).is_err());
}

#[test]
fn temporary_profile_is_used_only_for_the_exact_opted_in_fixture() {
    let temp = tempfile::tempdir().unwrap();
    let base = installation::local(temp.path()).unwrap();
    let root = base.join("Game");
    let other = base.join("Another Game");
    let profile = base.join("Test profile");
    for dir in [&root, &other, &profile] {
        fs::create_dir(dir).unwrap();
    }
    assert!(test_profile(&root, None, Some(&profile)).unwrap().is_none());
    assert!(test_profile(&root, Some(&other), Some(&profile)).unwrap().is_none());
    assert!(test_profile(&root, Some(&root), None).is_err());
    assert!(test_profile(&root, Some(&root), Some(&root)).is_err());
    assert!(test_profile(&root, Some(&root), Some(&base)).is_err());
    assert_eq!(test_profile(&root, Some(&root), Some(&profile)).unwrap(), Some(profile));
}

#[test]
fn unsafe_or_unsigned_editor_paths_are_not_candidates_for_launch() {
    let temp = tempfile::tempdir().unwrap();
    let root = installation::local(temp.path()).unwrap().join("Project");
    fs::create_dir_all(root.join("assets")).unwrap();
    fs::write(root.join("package.json"), r#"{"creator":{"version":"3.8.8"}}"#).unwrap();
    let version = installation::project_version(&root).unwrap();
    assert_eq!(version, "3.8.8");
    for path in [r"\\server\share\Creator.exe", r"\\.\pipe\Creator", "Creator.exe", r"C:\Editor\..\Creator.exe"] {
        assert!(installation::local(Path::new(path)).is_none());
    }
    let exe = editor(temp.path());
    let archive = exe.parent().unwrap().join(&config().game_view.creator_archive);
    fs::create_dir_all(archive.parent().unwrap()).unwrap();
    fs::write(&archive, b"fixture").unwrap();
    fs::write(&exe, b"untrusted binary").unwrap();
    assert!(installation::verify(&exe, &root, &version).is_none());
    assert!(installation::verify(&exe, temp.path(), &version).is_none());
    fs::create_dir_all(root.join("ProjectSettings")).unwrap();
    fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.0f1").unwrap();
    assert!(installation::project_version(&root).is_none());
}
