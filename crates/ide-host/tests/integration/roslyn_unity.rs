//! The C# project files Unity's editor packages write (`fixtures/unity-app`: SDK-style `.csproj`
//! files with `NoStdLib` and `Reference` + `HintPath` entries for Unity's assemblies, plus a
//! `.slnx`) under the Roslyn language server installed as Settings does. The Unity install the
//! projects reference is replaced by stub assemblies built from `UnityStubs`. The server loads the
//! solution from the project root, reports no errors, and navigates both into another assembly of
//! the project and into the Unity assembly. It downloads the server, so it runs only on request:
//! `cargo test -p ide-host --test integration roslyn_unity -- --ignored`; skipped without a .NET SDK.

use crate::common;

use ide_core::{IdeEvent, Pos, Severity};
use ide_host::{Host, HostConfig, ops};
use ide_lsp::types::GotoKind;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if matches!(name.to_str(), Some("Temp" | "Managed" | "obj")) {
            continue;
        }
        let target = to.join(&name);
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn dotnet(args: &[&str], dir: &Path) {
    let out = Command::new("dotnet").args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "dotnet {args:?}: {}", String::from_utf8_lossy(&out.stdout));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "installs roslyn-language-server and needs the .NET SDK"]
async fn roslyn_loads_unity_generated_projects() {
    if Command::new("dotnet").arg("--version").output().is_err() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("unity-app");
    copy_dir(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/unity-app"), &root);
    // The Unity install the generated projects point at.
    dotnet(&["build", "UnityStubs/UnityEngine.CoreModule", "-nologo", "-v", "q"], &root);
    dotnet(&["build", "UnityStubs/UnityEditor.CoreModule", "-nologo", "-v", "q"], &root);
    // A Unity install has no sources: left in the folder, the server would load the stub projects
    // and navigate to their files instead of the assemblies.
    for stub in ["UnityEngine.CoreModule", "UnityEditor.CoreModule"] {
        std::fs::remove_dir_all(root.join("UnityStubs").join(stub)).unwrap();
    }

    let data = base.join("tools");
    let languages = ide_language::LanguageRegistry::load(None).unwrap().all();
    ide_tools::Tools::new(&data).install("roslyn-language-server", &languages, &Default::default(), &|_| {}).unwrap();
    ide_tools::extend_process_path(&data);

    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |_| {
            let seen = seen.clone();
            Arc::new(move |event: IdeEvent| seen.lock().unwrap().push(event))
        }),
        ..common::host_config(&base.join("host"))
    }));
    host.set_project_trust(&root, true, false).await.unwrap();
    host.open_project(WINDOW, &root).unwrap();
    let player = root.join("Assets/Scripts/PlayerController.cs");
    let health = root.join("Assets/Core/Health.cs");
    let editor = root.join("Assets/Editor/PlayerControllerEditor.cs");
    let text = std::fs::read_to_string(&player).unwrap();
    let doc = ops::doc::doc_open(&host, WINDOW, player.clone()).await.unwrap().id;
    ops::doc::doc_open(&host, WINDOW, health.clone()).await.unwrap();
    ops::doc::doc_open(&host, WINDOW, editor.clone()).await.unwrap();

    let at = |needle: &str, offset: u32| {
        let (line, col) = text
            .lines()
            .enumerate()
            .find_map(|(n, l)| l.find(needle).map(|at| (n, l[..at].len())))
            .unwrap_or_else(|| panic!("{needle} not in the text"));
        Pos::new(line as u32, col as u32 + offset)
    };
    let goto = |at: Pos| {
        let host = host.clone();
        async move {
            let start = Instant::now();
            loop {
                let found = ops::lsp::lsp_goto(&host, WINDOW, doc, at, GotoKind::Definition).await.unwrap();
                if !found.is_empty() || start.elapsed() > Duration::from_secs(240) {
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    };

    // A type of the Unity assembly: its stub, decompiled by Roslyn.
    let found = goto(at("MonoBehaviour", 1)).await;
    let [location] = found.as_slice() else { panic!("MonoBehaviour: {found:#?}") };
    assert!(location.path.components().any(|c| c.as_os_str() == "MetadataAsSource"), "{location:?}");
    // A type of another assembly of the project: its source file, through the `ProjectReference`.
    let found = goto(at("Health>", 0)).await;
    let [location] = found.as_slice() else { panic!("Health: {found:#?}") };
    assert_eq!(location.path.to_path_buf(), health);

    // Only the warning the script has on purpose: no unresolved Unity or `System` types.
    let start = Instant::now();
    let reports = loop {
        let mut latest = std::collections::HashMap::new();
        for event in events.lock().unwrap().iter() {
            if let IdeEvent::Diagnostics { path, source, items } = event {
                latest.insert((path.to_path_buf(), source.clone()), items.clone());
            }
        }
        let has = |file: &Path| latest.keys().any(|(p, _)| p == file);
        if (has(&player) && has(&health) && has(&editor)) || start.elapsed() > Duration::from_secs(180) {
            break latest;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    let mut codes: Vec<(String, Option<String>)> = reports
        .iter()
        .flat_map(|((path, _), items)| {
            items.iter().map(|d| (path.file_name().unwrap().to_string_lossy().into_owned(), d.code.clone()))
        })
        .collect();
    codes.sort();
    codes.dedup();
    let errors: Vec<_> = reports.values().flatten().filter(|d| d.severity == Severity::Error).collect();
    assert!(errors.is_empty(), "{errors:#?}");
    assert!(codes.contains(&("PlayerController.cs".into(), Some("CS0219".into()))), "{codes:#?}");

    host.shutdown().await;
}
