//! Projects without Android get the environment they would get without the Android SDK support,
//! whatever names an SDK: what a terminal, a Gradle sync and a language server start with.
//! Its own test process: it changes this process's `HOME`.
#![cfg(unix)]

mod common;

use ide_host::{Host, ops};
use ide_workspace::settings::SettingsScope;
use std::ffi::OsString;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const VARS: [&str; 3] = ["ANDROID_HOME", "ANDROID_SDK_ROOT", "PATH"];

fn script(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, format!("#!/bin/sh\n{text}\n")).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// The `VARS` a program wrote to `dir/seen`, each unset one left out; the file goes.
async fn seen(dir: &Path, what: &str) -> Vec<String> {
    let file = dir.join("seen");
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Ok(text) = std::fs::read_to_string(&file)
            && text.ends_with("end\n")
        {
            std::fs::remove_file(&file).unwrap();
            let named = |l: &&str| VARS.iter().any(|v| l.starts_with(&format!("{v}=")));
            let mut vars: Vec<String> = text.lines().filter(named).map(str::to_owned).collect();
            vars.sort();
            return vars;
        }
        assert!(Instant::now() < deadline, "{what} in {} did not run", dir.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The `VARS` of a language server started in `root` as the IDE starts them.
async fn language_server(program: &Path, root: &Path) -> Vec<String> {
    let config: ide_language::LanguageServerConfig =
        toml::from_str(&format!("name = \"dump\"\ncommand = {:?}", program.to_str().unwrap())).unwrap();
    let launch_root = root.to_path_buf();
    let peer = tokio::task::spawn_blocking(move || {
        use ide_lsp::Launcher;
        let handler = Arc::new(ide_jsonrpc::NoopHandler);
        ide_lsp::ProcessLauncher.launch(&config, &launch_root, handler, Box::new(|_| {})).ok()
    })
    .await
    .unwrap();
    let vars = seen(root, "the language server").await;
    drop(peer);
    vars
}

#[test]
fn projects_without_android_keep_their_environment() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let home = base.join("home");
    // The default SDK folders exist: a project taken for Android would get one.
    for sdk in ["Library/Android/sdk", "Android/Sdk"] {
        std::fs::create_dir_all(home.join(sdk)).unwrap();
    }
    // SAFETY: no runtime or worker threads have been started.
    unsafe {
        std::env::set_var("HOME", &home);
        std::env::remove_var("ANDROID_HOME");
        std::env::remove_var("ANDROID_SDK_ROOT");
    }
    let dump = base.join("bin/dump");
    script(&dump, "env > \"$PWD/seen.tmp\"; echo end >> \"$PWD/seen.tmp\"; mv \"$PWD/seen.tmp\" \"$PWD/seen\"");
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
    runtime.block_on(async {
        let host = Arc::new(Host::new(common::host_config(&base.join("app"))));
        let model = r#"printf '%s\n' "@openidea-model	{\"path\":\":\",\"dir\":\"$PWD\"}""#;
        let quoted = dump.to_str().unwrap().replace('\'', r"'\''");
        let gradlew = format!("'{quoted}'\n{model}");
        // A synced Android build reports its module's Android model.
        let android_model = r#"printf '%s\n' "@openidea-model	{\"path\":\":\",\"dir\":\"$PWD\",\"android\":{\"type\":\"application\"}}""#;
        let android_gradlew = format!("'{quoted}'\n{android_model}");
        let files: [(&str, &[(&str, &str)]); 4] = [
            (
                "gradle",
                &[
                    ("settings.gradle", "include 'lib'"),
                    ("build.gradle", "plugins { id 'java' }"),
                    ("lib/build.gradle", "plugins { id 'java-library' }"),
                ],
            ),
            (
                "maven",
                &[("pom.xml", "<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version></project>")],
            ),
            ("node", &[("package.json", "{}")]),
            // The control: what the others must not get.
            ("android", &[("build.gradle", "plugins { id 'com.android.application' }")]),
        ];
        for (kind, contents) in files {
            let root = base.join(kind);
            for (name, text) in contents {
                std::fs::create_dir_all(root.join(name).parent().unwrap()).unwrap();
                std::fs::write(root.join(name), text).unwrap();
            }
            let gradle = root.join("build.gradle").is_file();
            if gradle {
                script(&root.join("gradlew"), if kind == "android" { &android_gradlew } else { &gradlew });
            }
            host.trust.decide(&root, true, false).unwrap();
            for system in [None, Some("/system-sdk")] {
                for source in ["none", "global setting", "sdk.dir", ".envrc"] {
                    let overlay: Vec<(OsString, Option<OsString>)> =
                        system.map(|sdk| ("ANDROID_HOME".into(), Some(sdk.into()))).into_iter().collect();
                    ide_core::process::set_env_overlay(overlay);
                    let _ = std::fs::remove_file(root.join("local.properties"));
                    if source == "sdk.dir" {
                        std::fs::write(root.join("local.properties"), "sdk.dir=/properties-sdk\n").unwrap();
                    }
                    // Opened with the source in place, as after a start of the IDE.
                    let project = host.open_project("main", &root).unwrap();
                    let global = if source == "global setting" { "/global-sdk" } else { "" };
                    project
                        .settings
                        .set(SettingsScope::Global, "languages.android.sdk", serde_json::json!(global))
                        .unwrap();
                    host.close_project("main");
                    let project = host.open_project("main", &root).unwrap();
                    // Without the support: this process's environment and what the `.envrc` changes.
                    let mut expected: Vec<String> = VARS
                        .iter()
                        .filter_map(|v| Some(format!("{v}={}", ide_core::process::host_var_os(v)?.to_str()?)))
                        .collect();
                    if source == ".envrc" {
                        let changes = vec![("ANDROID_SDK_ROOT".into(), Some("/envrc-sdk".into()))];
                        ide_core::project_env::set(&root, changes);
                        expected.push("ANDROID_SDK_ROOT=/envrc-sdk".into());
                    }
                    expected.sort();
                    let name = format!("{kind}, system SDK {system:?}, {source}");
                    // An `.envrc` SDK is left to the `.envrc` in an Android project too.
                    let same = kind != "android" || source == ".envrc";
                    let check = |what: &str, vars: Vec<String>| {
                        assert_eq!(vars == expected, same, "{what}: {name}\n{vars:#?}\nexpected {expected:#?}");
                    };
                    let terminal = async || {
                        let terminal = ops::term::term_spawn(
                            &host,
                            "main",
                            ide_terminal::TerminalOptions {
                                cwd: root.clone().into(),
                                shell: Some(dump.to_string_lossy().into_owned()),
                                args: vec![],
                                env: Default::default(),
                                cols: 80,
                                rows: 24,
                                shell_integration: false,
                                use_project_sdks: false,
                            },
                            ops::Channel::new(|_| {}),
                        )
                        .await
                        .unwrap();
                        let vars = seen(&root, "the terminal").await;
                        let _ = host.terminals.kill(terminal.id);
                        vars
                    };
                    check("terminal", terminal().await);
                    if gradle {
                        let progress = ops::Channel::new(|_: ide_build::SyncProgress| {});
                        let tool = ide_build::BuildTool::Gradle;
                        ops::build::build_sync(
                            &host,
                            "main",
                            tool,
                            ide_core::RequestId(1),
                            false,
                            vec![],
                            None,
                            progress,
                            false,
                            false,
                        )
                        .await
                        .unwrap();
                        check("Gradle sync", seen(&root, "gradlew").await);
                        check("terminal after the sync", terminal().await);
                    }
                    // A server's `PATH` is put together by its launch: compare with one outside any project.
                    let plain = base.join("plain");
                    std::fs::create_dir_all(&plain).unwrap();
                    let outside = language_server(&dump, &plain).await;
                    let path = |vars: &[String]| vars.iter().find(|v| v.starts_with("PATH=")).cloned();
                    let vars = language_server(&dump, &root).await;
                    assert_eq!(path(&vars) == path(&outside), same, "language server PATH: {name}");
                    let sdk = |vars: &[String]| -> Vec<String> {
                        vars.iter().filter(|v| v.starts_with("ANDROID_")).cloned().collect()
                    };
                    assert_eq!(sdk(&vars) == sdk(&expected), same, "language server: {name}");
                    let worktrees: PathBuf = project.agents.worktrees_dir().to_path_buf();
                    let touched = !ide_core::project_env::for_dir(&worktrees).is_empty();
                    assert_eq!(touched, kind == "android", "agent worktrees: {name}");
                    host.close_project("main");
                }
            }
        }
        ide_core::process::set_env_overlay(Vec::new());
        // A plain child of this process, to show the dump sees what a child gets.
        let out = ide_core::process::prepare(Command::new(&dump).current_dir(&base)).status().unwrap();
        assert!(out.success() && base.join("seen").is_file());
        host.shutdown().await;
    });
}
