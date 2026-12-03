//! Severity quick fixes writing `.editorconfig` (#7646), against the real `dotnet` and the Roslyn
//! language server installed as Settings does. Skipped without a .NET SDK; with `CI` set that is
//! a failure.

mod common;

use ide_core::{DocId, IdeEvent, Pos, Range, RequestId, Severity};
use ide_host::{Host, HostConfig, ops};
use ide_lsp::types::CodeAction;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WINDOW: &str = "main";
const PROGRAM: &str =
    "var c = new C();\nc.M();\n\nclass C\n{\n    public string Name { get; set; } public void M() { }\n}\n";
/// `Name` on line 5, and the whole line, which CA1822 (on `M`) shares.
const NAME: Range = Range { start: Pos { line: 5, col: 18 }, end: Pos { line: 5, col: 22 } };
const LINE: Range = Range { start: Pos { line: 5, col: 0 }, end: Pos { line: 5, col: 56 } };

fn has_dotnet() -> bool {
    let found = Command::new("dotnet").arg("--version").output().is_ok_and(|o| o.status.success());
    let ci = std::env::var_os("CI").is_some_and(|v| !v.is_empty() && v != "false");
    assert!(found || !ci, "the .NET SDK is required in CI");
    found
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// Installs the server as Settings does and puts it on `PATH` as the app does at startup. This
/// binary has one test, so nothing else reads the environment meanwhile.
fn install_roslyn() -> tempfile::TempDir {
    let data = tempfile::tempdir().unwrap();
    let languages: Vec<_> = ide_language::LanguageRegistry::load(None).unwrap().all();
    ide_tools::Tools::new(data.path())
        .install("roslyn-language-server", &languages, &Default::default(), &|_| {})
        .unwrap();
    ide_tools::extend_process_path(data.path());
    data
}

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    host: Arc<Host>,
    events: Arc<Mutex<Vec<IdeEvent>>>,
    doc: DocId,
}

impl Fixture {
    /// A console project below `app`, with a solution there or on its own.
    async fn new(solution: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("app");
        if solution {
            write(&root.join("App.slnx"), "<Solution><Project Path=\"App/App.csproj\" /></Solution>\n");
        }
        write(
            &root.join("App/App.csproj"),
            "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><OutputType>Exe</OutputType>\
             <TargetFramework>net10.0</TargetFramework><Nullable>enable</Nullable>\
             <AnalysisMode>All</AnalysisMode></PropertyGroup></Project>\n",
        );
        write(&root.join("App/Program.cs"), PROGRAM);
        let restore = Command::new("dotnet").args(["restore", "App/App.csproj"]).current_dir(&root).output().unwrap();
        assert!(restore.status.success(), "{}", String::from_utf8_lossy(&restore.stdout));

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
        let doc = ops::doc::doc_open(&host, WINDOW, root.join("App/Program.cs")).await.unwrap().id;
        Self { _tmp: tmp, root, host, events, doc }
    }

    /// Waits until the latest diagnostics give `code` the severity `want` (`None`: not reported).
    async fn severity(&self, code: &str, want: Option<Severity>) {
        let path = self.root.join("App/Program.cs");
        let start = Instant::now();
        loop {
            let mut latest = std::collections::HashMap::new();
            for event in self.events.lock().unwrap().iter() {
                if let IdeEvent::Diagnostics { path: p, source, items } = event
                    && **p == *path
                {
                    latest.insert(source.clone(), items.clone());
                }
            }
            let found = latest.values().flatten().find(|d| d.code.as_deref() == Some(code)).map(|d| d.severity);
            if !latest.is_empty() && found == want {
                return;
            }
            assert!(start.elapsed() < Duration::from_secs(180), "{code}: {found:?}, not {want:?}; {latest:?}");
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    /// The entries of "Suppress or configure issues" over `range`, as the UI builds their actions.
    async fn entries(&self, range: Range) -> Vec<(String, CodeAction)> {
        let start = Instant::now();
        loop {
            let actions = ops::lsp::lsp_code_actions(&self.host, WINDOW, self.doc, range, vec![]).await;
            let parent = actions.as_ref().ok().and_then(|a| a.iter().find(|a| a.title.starts_with("Suppress or")));
            if let Some(parent) = parent {
                let command = parent.command.as_ref().unwrap();
                assert_eq!(command.command, "roslyn.client.nestedCodeAction");
                return command.arguments[0]["NestedCodeActions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|entry| {
                        let path: Vec<&str> = entry["data"]["CodeActionPath"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .filter_map(|p| p.as_str())
                            .collect();
                        let action = CodeAction {
                            title: entry["title"].as_str().unwrap().into(),
                            data: Some(entry["data"].clone()),
                            command: None,
                            ..parent.clone()
                        };
                        (path[1..].join(" > "), action)
                    })
                    .collect();
            }
            assert!(start.elapsed() < Duration::from_secs(180), "no severity actions: {actions:?}");
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    async fn resolve(&self, entry: &str) -> ide_core::IdeResult<CodeAction> {
        let entries = self.entries(NAME).await;
        let (_, action) = entries.into_iter().find(|(path, _)| path == entry).expect(entry);
        ops::lsp::lsp_resolve_code_action(&self.host, WINDOW, self.doc, action).await
    }

    async fn apply(&self, entry: &str) -> ide_core::IdeResult<()> {
        let action = self.resolve(entry).await?;
        ops::lsp::lsp_execute_code_action(&self.host, WINDOW, RequestId(1), self.doc, action, vec![]).await?;
        Ok(())
    }

    /// Applies `entry` once the server has read the current `.editorconfig`, whose text becomes
    /// one holding every line of `expect`.
    async fn rewrites(&self, file: &str, entry: &str, expect: &[&str]) {
        let path = self.root.join(file);
        let start = Instant::now();
        loop {
            let before = std::fs::read_to_string(&path).unwrap();
            let edit = self.resolve(entry).await.ok().and_then(|a| a.edit);
            let after = edit.and_then(|edit| {
                edit.files.iter().find_map(|f| match f {
                    ide_core::FileEdit::Edit { path: p, edits, .. } if **p == *path => {
                        let mut doc = ide_text::Document::new(&before);
                        doc.apply_edits(edits).ok()?;
                        Some(doc.text())
                    }
                    _ => None,
                })
            });
            if let Some(after) = &after
                && expect.iter().all(|line| after.lines().filter(|l| l.trim() == *line).count() == 1)
            {
                return;
            }
            assert!(start.elapsed() < Duration::from_secs(60), "{file}: {after:?} from {before:?}");
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn severity_quick_fixes_write_editorconfig() {
    if !has_dotnet() {
        return;
    }
    let _tools = install_roslyn();
    let f = Fixture::new(true).await;
    let config = f.root.join(".editorconfig");
    let read = || std::fs::read_to_string(&config).unwrap();
    const KEY: &str = "dotnet_diagnostic.CS8618.severity";
    f.severity("CS8618", Some(Severity::Warning)).await;

    // Two diagnostics on one line each have their own severities.
    let paths: Vec<String> = f.entries(LINE).await.into_iter().map(|(path, _)| path).collect();
    for id in ["CS8618", "CA1822"] {
        assert!(paths.contains(&format!("Configure {id} severity > Silent")), "{paths:?}");
    }

    // No `.editorconfig`: the server creates one beside the solution, applied without a restart.
    f.apply("Configure CS8618 severity > Error").await.unwrap();
    assert!(read().contains("[*.cs]") && read().contains(&format!("{KEY} = error")), "{}", read());
    f.severity("CS8618", Some(Severity::Error)).await;

    // The edit is undoable.
    let id = f.events.lock().unwrap().iter().rev().find_map(|e| match e {
        IdeEvent::WorkspaceEditApplied { id, .. } => Some(*id),
        _ => None,
    });
    ops::lsp::undo_workspace_edit(&f.host, WINDOW, id.unwrap()).await.unwrap();
    assert!(!config.exists());
    f.severity("CS8618", Some(Severity::Warning)).await;
    ops::lsp::redo_workspace_edit(&f.host, WINDOW, id.unwrap()).await.unwrap();
    f.severity("CS8618", Some(Severity::Error)).await;

    // An existing key is replaced, not repeated.
    f.apply("Configure CS8618 severity > None").await.unwrap();
    assert_eq!(read().matches(KEY).count(), 1, "{}", read());
    assert!(read().contains(&format!("{KEY} = none")), "{}", read());
    f.severity("CS8618", None).await;
    write(&config, &format!("root = true\n[*.cs]\n{KEY} = warning\n"));
    f.severity("CS8618", Some(Severity::Warning)).await;

    // The server's edits of other existing files.
    let line = format!("{KEY} = silent");
    for (text, section) in [
        ("root = true\n", "[*.cs]"),
        ("root = true\n\n[*.md]\nindent_size = 2\n", "[*.cs]"),
        ("root = true\n\n[*.{cs,vb}]\nindent_size = 4\n", "[*.{cs,vb}]"),
    ] {
        write(&config, text);
        f.rewrites(".editorconfig", "Configure CS8618 severity > Silent", &[section, &line]).await;
    }

    // A read-only file is left alone, with an error.
    let mut permissions = std::fs::metadata(&config).unwrap().permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&config, permissions.clone()).unwrap();
    let before = read();
    let result = f.apply("Configure CS8618 severity > Error").await;
    assert!(result.is_err(), "{}", read());
    assert_eq!(read(), before);
    #[allow(clippy::permissions_set_readonly_false)]
    permissions.set_readonly(false);
    std::fs::set_permissions(&config, permissions).unwrap();

    // A nearer `.editorconfig` with `root = true` is the one edited.
    write(&f.root.join("App/.editorconfig"), "root = true\n\n[*.cs]\nindent_size = 4\n");
    f.rewrites("App/.editorconfig", "Configure CS8618 severity > Silent", &["[*.cs]", &line]).await;
    f.host.shutdown().await;

    // Without a solution it creates one beside the project.
    let f = Fixture::new(false).await;
    f.severity("CS8618", Some(Severity::Warning)).await;
    f.apply("Configure CS8618 severity > Error").await.unwrap();
    let created = std::fs::read_to_string(f.root.join("App/.editorconfig")).unwrap();
    assert!(created.contains(&format!("{KEY} = error")), "{created}");
    f.severity("CS8618", Some(Severity::Error)).await;
    f.host.shutdown().await;
}
