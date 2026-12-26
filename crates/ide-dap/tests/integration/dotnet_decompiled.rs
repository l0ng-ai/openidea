//! Debugging into a .NET assembly that has no symbols (C8 of the Rider roadmap), against the
//! real netcoredbg, ilspycmd and dotnet: with Just My Code off, ILSpy's PDB is placed beside the
//! library before launch, Step Into enters its decompiled C#, and a breakpoint set in the
//! decompiled file binds and is hit.
//!
//! Ignored by default (needs the tools). Run with
//! `NETCOREDBG=<netcoredbg> ILSPYCMD=<ilspycmd> cargo test -p ide-dap --test integration dotnet_decompiled -- --ignored --nocapture`
//! (`dotnet` from `PATH`).

use ide_core::event::DebugEvent;
use ide_core::{IdeEvent, SharedSink};
use ide_dap::*;
use ide_language::LanguageRegistry;
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const LIBRARY: &str = "namespace Ext;\npublic static class Calc\n{\n    public static int Twice(int x)\n    {\n        var y = x * 2;\n        if (y > 10)\n        {\n            y -= 1;\n        }\n        return y;\n    }\n}\n";
const PROGRAM: &str = "var a = Ext.Calc.Twice(7);\nSystem.Console.WriteLine(a);\n";

fn tool(var: &str) -> Option<PathBuf> {
    std::env::var_os(var).map(PathBuf::from).filter(|p| p.is_file())
}

fn dotnet(args: &[&str], dir: &Path) {
    let out = Command::new("dotnet").args(args).current_dir(dir).output().expect("dotnet");
    assert!(out.status.success(), "dotnet {args:?}: {}", String::from_utf8_lossy(&out.stdout));
}

/// `Lib.dll` (built with a portable PDB, then shipped without it) and an app calling it; `None`
/// when the SDK lays the output out differently.
fn build(dir: &Path) -> Option<PathBuf> {
    let (lib, app) = (dir.join("Lib"), dir.join("App"));
    std::fs::create_dir_all(&lib).unwrap();
    std::fs::create_dir_all(&app).unwrap();
    std::fs::write(
        lib.join("Lib.csproj"),
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><Optimize>false</Optimize></PropertyGroup></Project>"#,
    )
    .unwrap();
    std::fs::write(lib.join("Calc.cs"), LIBRARY).unwrap();
    std::fs::write(
        app.join("App.csproj"),
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework></PropertyGroup>
<ItemGroup><Reference Include="Lib"><HintPath>../Lib/bin/Debug/net10.0/Lib.dll</HintPath></Reference></ItemGroup></Project>"#,
    )
    .unwrap();
    std::fs::write(app.join("Program.cs"), PROGRAM).unwrap();
    dotnet(&["build", "-v", "q", "-nologo"], &lib);
    dotnet(&["build", "-v", "q", "-nologo"], &app);
    let out = app.join("bin/Debug/net10.0");
    std::fs::remove_file(out.join("Lib.pdb")).ok()?;
    Some(out.join("App.dll")).filter(|p| p.is_file())
}

async fn wait_for(events: &Mutex<Vec<IdeEvent>>, pred: impl Fn(&DebugEvent) -> bool) -> DebugEvent {
    let start = Instant::now();
    loop {
        if let Some(e) = events.lock().iter().find_map(|e| match e {
            IdeEvent::Debug { event, .. } if pred(event) => Some(event.clone()),
            _ => None,
        }) {
            return e;
        }
        assert!(start.elapsed() < Duration::from_secs(120), "timed out; events: {:#?}", events.lock());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The thread of the first stop after the first `n` events.
async fn stop_after(events: &Mutex<Vec<IdeEvent>>, n: usize) -> i64 {
    let start = Instant::now();
    loop {
        if let Some(t) = events.lock()[n..].iter().find_map(|e| match e {
            IdeEvent::Debug { event: DebugEvent::Stopped { thread_id, .. }, .. } => Some(*thread_id),
            _ => None,
        }) {
            return t;
        }
        assert!(start.elapsed() < Duration::from_secs(120), "no stop; events: {:#?}", events.lock());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn breakpoint(line: u32) -> Vec<Breakpoint> {
    vec![Breakpoint {
        line,
        condition: None,
        hit_condition: None,
        log_message: None,
        suspend_thread: false,
        enabled: true,
    }]
}

fn console(events: &Mutex<Vec<IdeEvent>>) -> String {
    events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Debug { event: DebugEvent::Output { output, .. }, .. } => Some(output.clone()),
            _ => None,
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn steps_into_and_breaks_in_decompiled_code() {
    let (Some(netcoredbg), Some(ilspycmd)) = (tool("NETCOREDBG"), tool("ILSPYCMD")) else {
        eprintln!("NETCOREDBG / ILSPYCMD not set; skipping");
        return;
    };
    if Command::new("dotnet").arg("--version").output().is_err() {
        eprintln!("dotnet not on PATH; skipping");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let Some(program) = build(&root) else {
        eprintln!("no net10.0 build output with Lib.pdb beside it; skipping");
        return;
    };
    let cache = root.join("cache");
    set_cache_root(cache.clone());
    set_decompiler(Box::new(move || Some(ilspycmd.clone())));

    let manager = DebugManager::new(Arc::new(LanguageRegistry::load(None).unwrap()));
    let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
    let sink: SharedSink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let source = root.join("App/Program.cs");
    manager.set_breakpoints("main", source.clone(), breakpoint(0)).await.unwrap();
    let config = LaunchConfig {
        name: "App".into(),
        adapter: "netcoredbg".into(),
        request: "launch".into(),
        program: Some(program.display().to_string()),
        args: vec![],
        cwd: Some(program.parent().unwrap().into()),
        env: BTreeMap::new(),
        extra_json: Some(r#"{"justMyCode": false}"#.into()),
        elevated: false,
    };
    let id = manager
        .start_with(config, SessionOwner::new("main", sink), |_| Some(netcoredbg.display().to_string()))
        .await
        .unwrap_or_else(|e| panic!("start: {e:?}"));

    let thread = wait_for(&events, |e| matches!(e, DebugEvent::Stopped { .. })).await;
    let DebugEvent::Stopped { thread_id, .. } = thread else { unreachable!() };
    let output = console(&events);
    assert!(output.contains("Decompiled Lib.dll with ILSpy"), "{output}");

    // Step Into the library: its decompiled C#, read-only in the cache.
    let n = events.lock().len();
    manager.step(id, thread_id, StepKind::Into).await.unwrap();
    let thread_id = stop_after(&events, n).await;
    let frames = manager.stack_trace(id, thread_id).await.unwrap();
    let top = &frames[0];
    assert!(top.decompiled, "{top:?}");
    assert_eq!(top.module.as_deref(), Some("Lib.dll"));
    let file = PathBuf::from(top.path.clone().unwrap());
    assert!(file.starts_with(cache.join("dotnet-decompiled")) && file.ends_with("Ext/Calc.cs"), "{file:?}");
    let text = std::fs::read_to_string(&file).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert!(lines[..top.line as usize].iter().any(|l| l.contains("public static int Twice(int x)")), "{text}");

    // A breakpoint in the decompiled file binds and stops there.
    let decrement = lines.iter().position(|l| l.trim() == "num--;").expect("num--") as u32;
    manager.set_breakpoints("main", file.clone(), breakpoint(decrement)).await.unwrap();
    let n = events.lock().len();
    manager.resume(id, thread_id).await.unwrap();
    let thread_id = stop_after(&events, n).await;
    let frames = manager.stack_trace(id, thread_id).await.unwrap();
    assert_eq!((frames[0].path.clone().map(PathBuf::from), frames[0].line), (Some(file), decrement));

    manager.stop(id).await.unwrap();
}
