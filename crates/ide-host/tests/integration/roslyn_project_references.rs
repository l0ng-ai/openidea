//! A project referencing a sibling project folder, without a solution file, under the Roslyn
//! language server installed as Settings does. The server is rooted at the project's own folder
//! and loads only the projects below it; the referenced one is opened for it (`project/open`).
//! It downloads the server, so it runs only on request:
//! `cargo test -p ide-host --test integration roslyn_project_references -- --ignored`; skipped
//! without a .NET SDK.

use crate::common;

use ide_core::{Pos, RequestId};
use ide_host::{Host, HostConfig, ops};
use ide_lsp::types::GotoKind;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const WINDOW: &str = "main";
/// `Shape` is on line 0 at column 12.
const PROGRAM: &str = "var sides = new Lib.Shape().Sides;\nSystem.Console.WriteLine(sides);\n";

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "installs roslyn-language-server and needs the .NET SDK"]
async fn roslyn_loads_a_referenced_sibling_project() {
    if Command::new("dotnet").arg("--version").output().is_err() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let root = base.join("app");
    write(
        &root.join("Lib/Lib.csproj"),
        "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework>\
         </PropertyGroup></Project>\n",
    );
    write(&root.join("Lib/Shape.cs"), "namespace Lib;\n\npublic class Shape { public int Sides { get; set; } }\n");
    write(
        &root.join("App/App.csproj"),
        "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><OutputType>Exe</OutputType>\
         <TargetFramework>net10.0</TargetFramework></PropertyGroup>\
         <ItemGroup><ProjectReference Include=\"..\\Lib\\Lib.csproj\" /></ItemGroup></Project>\n",
    );
    write(&root.join("App/Program.cs"), PROGRAM);
    let restore = Command::new("dotnet").arg("restore").current_dir(root.join("App")).output().unwrap();
    assert!(restore.status.success(), "{}", String::from_utf8_lossy(&restore.stdout));

    let data = base.join("tools");
    let languages = ide_language::LanguageRegistry::load(None).unwrap().all();
    ide_tools::Tools::new(&data).install("roslyn-language-server", &languages, &Default::default(), &|_| {}).unwrap();
    ide_tools::extend_process_path(&data);

    let host = Arc::new(Host::new(HostConfig { ..common::host_config(&base.join("host")) }));
    host.set_project_trust(&root, true, false).await.unwrap();
    host.open_project(WINDOW, &root).unwrap();
    let doc = ops::doc::doc_open(&host, WINDOW, root.join("App/Program.cs")).await.unwrap().id;

    let shape = Pos::new(0, 21);
    let start = Instant::now();
    let found = loop {
        let found = ops::lsp::lsp_goto(&host, WINDOW, doc, shape, GotoKind::Definition, None).await.unwrap();
        if !found.is_empty() || start.elapsed() > Duration::from_secs(240) {
            break found;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    let [location] = found.as_slice() else { panic!("Shape: {found:#?}") };
    assert_eq!(location.path.to_path_buf(), root.join("Lib/Shape.cs"));
    assert_eq!(location.range.start, Pos::new(2, 13));

    // Find Usages from the referencing project lists the declaration in the other folder.
    let references = ops::lsp::lsp_references(
        &host,
        WINDOW,
        RequestId::next(),
        doc,
        shape,
        true,
        true,
        false,
        false,
        ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    let files: Vec<_> = references.locations.iter().map(|l| l.path.to_path_buf()).collect();
    assert!(files.contains(&root.join("Lib/Shape.cs")) && files.contains(&root.join("App/Program.cs")), "{files:#?}");

    host.shutdown().await;
}
