//! C# inlay hints and parameter info (#7678) with the bundled settings, against the real `dotnet`,
//! csharp-ls and the Roslyn language server, installed as Settings does (network). Ignored by
//! default: `cargo test -p ide-host --test roslyn_hints -- --ignored`; skipped without a .NET SDK.

use crate::common;

use ide_core::{DocId, Pos, Range};
use ide_host::{Host, HostConfig, ops};
use ide_lsp::types::{InlayHint, InlayKind, SignatureHelp};
use ide_workspace::settings::SettingsScope;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

/// Complete code: what the hints are asked for.
const HINTS: &str = r#"using System;
using System.Collections.Generic;
using System.Linq;

public record Point(int X, int Y);
public static class Ext { public static string Repeat(this string s, int count) => s; }
public class Grid { public int this[int row, int column] => row; }

public class Demo
{
    static int Add(int first, int second) => first + second;
    static void Log(string format, params object[] args) { }
    static void Opt(int width, int height = 2, bool visible = true) { }
    static T Echo<T>(T value) => value;
    static void Take(Point point) { }
    static void Enable(bool value) { }
    static void SetColor(string color) { }
    static void Pair(int item1, int item2) { }
    static void Name(string name) { }

    public void Run(string name, int total)
    {
        var sum = Add(1, 2);
        var point = new Point(3, 4);
        Take(new Point(5, 6));
        Take(new(5, 6));
        Opt(width: 1, visible: false);
        Opt(
            1,
            height: 3);
        Log("a {0}", 1, 2);
        var r = "x".Repeat(3);
        var g = Echo<int>(7);
        var cell = new Grid()[1, 2];
        var xs = new List<int> { 1 }.Select(n => n + 1);
        Add(Add(1, total), 3);
        var text = $"v={Add(total, 2)}";
        var 名前 = "日本語😀"; Add(名前.Length, 2);
        Point q = new(1, 2);
        Enable(true);
        SetColor("red");
        Pair(1, 2);
        Name("x");
        Name(name);
        Func<int, int, int> f = (a, b) => a + b;
        List<int> empty = [];
        foreach (var item in xs) { }
    }
}
"#;

/// `HINTS` from `Run` on, with Roslyn's hints written in: `‹name:›` before an argument, `«type»`
/// before a name.
const ROSLYN: &str = r#"    public void Run(string name, int total)
    {
        var «int»sum = Add(‹first:›1, ‹second:›2);
        var «Point?»point = new Point(‹X:›3, ‹Y:›4);
        Take(‹point:›new Point(‹X:›5, ‹Y:›6));
        Take(new(‹X:›5, ‹Y:›6));
        Opt(width: 1, visible: false);
        Opt(
            ‹width:›1,
            height: 3);
        Log(‹format:›"a {0}", ‹args:›1, 2);
        var «string?»r = "x".Repeat(‹count:›3);
        var «int»g = Echo<int>(‹value:›7);
        var «int»cell = new Grid()[‹row:›1, ‹column:›2];
        var «IEnumerable<int>?»xs = new List<int> { 1 }.Select(«int»n => n + 1);
        Add(Add(‹first:›1, total), ‹second:›3);
        var «string?»text = $"v={Add(total, ‹second:›2)}";
        var «string?»名前 = "日本語😀"; Add(名前.Length, ‹second:›2);
        Point q = new(‹X:›1, ‹Y:›2);
        Enable(‹value:›true);
        SetColor("red");
        Pair(1, 2);
        Name(‹name:›"x");
        Name(name);
        Func<int, int, int> f = («int»a, «int»b) => a + b;
        List<int> empty = [];
        foreach (var «int»item in xs) { }
    }
}
"#;

/// Code being typed: where parameter info is asked for.
const CALLS: &str = r#"public record Point(int X, int Y);
public static class Ext { public static string Repeat(this string s, int count) => s; }
public class Grid { public int this[int row, int column] => row; }

public class Calls
{
    static int Add(int first, int second) => first + second;
    static int Add(int first, int second, int third) => first;
    static void Take(int a, int n) { }
    static void Log(string format, params object[] args) { }
    static void Opt(int width, int height = 2, bool visible = true) { }
    static T Echo<T>(T value) => value;
    static void Origin(Point point) { }
    static void Map(System.Func<int, int> map, int e) { }

    public void Run(int total)
    {
        Add(1, );
        Add(1, 2, );
        Take(1, );
        Add(Add(1, total), 3);
        Add($"{Add(1, 2)},)".Length, 4);
        Add(
            total,
            );
        var 名前 = "日本語😀"; Add(名前.Length, 5);
        Log("f", 6, 7);
        Opt(visible: true, width: 8);
        "x".Repeat(9);
        Echo<int>(10);
        new Point(11, 12);
        Origin(new(13, 14));
        new Grid()[15, 16].ToString();
        Map(x => x, 17);
    }
}
"#;

fn has_dotnet() -> bool {
    Command::new("dotnet").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// Installs a server as Settings does and puts it on `PATH` as the app does at startup. This
/// binary has one test, so nothing else reads the environment meanwhile.
fn install(data: &Path, server: &str) {
    let languages = ide_language::LanguageRegistry::load(None).unwrap().all();
    ide_tools::Tools::new(data).install(server, &languages, &Default::default(), &|_| {}).unwrap();
    ide_tools::extend_process_path(data);
}

/// A host with the project in `root` open.
async fn open(root: &Path, base: &Path) -> Arc<Host> {
    let host = Arc::new(Host::new(HostConfig { ..common::host_config(base) }));
    host.set_project_trust(root, true, false).await.unwrap();
    host.open_project(WINDOW, root).unwrap();
    host
}

async fn document(host: &Arc<Host>, root: &Path, file: &str) -> DocId {
    ops::doc::doc_open(host, WINDOW, root.join(file)).await.unwrap().id
}

/// Asks for the hints of the whole file until `done`, while the server loads the project.
async fn hints(host: &Host, doc: DocId, done: impl Fn(&[InlayHint]) -> bool) -> Vec<InlayHint> {
    let range = Range::new(Pos::new(0, 0), Pos::new(HINTS.lines().count() as u32, 0));
    let start = Instant::now();
    loop {
        let found = ops::lsp::lsp_inlay_hints(host, WINDOW, doc, range).await;
        if let Ok(found) = &found
            && done(found)
        {
            return found.clone();
        }
        assert!(
            start.elapsed() < Duration::from_secs(180),
            "{found:#?}\n{}",
            render(found.as_deref().unwrap_or_default())
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// The byte offset of UTF-16 column `col`.
fn byte(line: &str, col: u32) -> usize {
    let mut units = 0;
    line.char_indices()
        .find(|(_, c)| {
            let here = units;
            units += c.len_utf16() as u32;
            here >= col
        })
        .map_or(line.len(), |(i, _)| i)
}

/// `HINTS` from `Run` on, with `hints` written in.
fn render(hints: &[InlayHint]) -> String {
    let first = HINTS.lines().position(|l| l.contains("void Run")).unwrap();
    let mut out = String::new();
    for (number, line) in HINTS.lines().enumerate().skip(first) {
        let mut line_hints: Vec<_> = hints.iter().filter(|h| h.position.line == number as u32).collect();
        line_hints.sort_by_key(|h| h.position.col);
        let mut end = 0;
        for hint in line_hints {
            let at = byte(line, hint.position.col);
            out.push_str(&line[end..at]);
            end = at;
            let (open, close) = if matches!(hint.kind, InlayKind::Type) { ('«', '»') } else { ('‹', '›') };
            out.push(open);
            out.push_str(hint.label.trim());
            out.push(close);
        }
        out.push_str(&line[end..]);
        out.push('\n');
    }
    out
}

/// Parameter info with the caret at the `|` of `marked`, a piece of one line of `CALLS`:
/// the number of overloads, the marked one's label and the parameter it bolds.
async fn parameter_info(host: &Host, doc: DocId, marked: &str) -> Option<(usize, String, u32, String)> {
    let (before, after) = marked.split_once('|').unwrap();
    let needle = format!("{before}{after}");
    let (number, line) = CALLS.lines().enumerate().find(|(_, l)| l.contains(&needle)).expect(marked);
    let col = line[..line.find(&needle).unwrap() + before.len()].encode_utf16().count();
    let help: Option<SignatureHelp> =
        ops::lsp::lsp_signature_help(host, WINDOW, doc, Pos::new(number as u32, col as u32)).await.unwrap();
    help.map(|help| {
        let signature = &help.signatures[help.active_signature as usize];
        let units: Vec<u16> = signature.label.encode_utf16().collect();
        let bold = signature
            .parameters
            .get(help.active_parameter as usize)
            .map_or_else(String::new, |&(a, b)| String::from_utf16(&units[a as usize..b as usize]).unwrap());
        (help.signatures.len(), signature.label.clone(), help.active_parameter, bold)
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "installs csharp-ls and roslyn-language-server and needs the .NET SDK"]
async fn csharp_inlay_hints_and_parameter_info() {
    if !has_dotnet() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let root = base.join("app");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join("App.csproj"),
        "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework>\
         <Nullable>enable</Nullable></PropertyGroup></Project>\n",
    )
    .unwrap();
    std::fs::write(root.join("Hints.cs"), HINTS).unwrap();
    let restore = Command::new("dotnet").arg("restore").current_dir(&root).output().unwrap();
    assert!(restore.status.success(), "{}", String::from_utf8_lossy(&restore.stdout));
    let tools = base.join("tools");
    let has = |hints: &[InlayHint], line: &str, label: &str| {
        let number = HINTS.lines().position(|l| l.trim() == line).expect(line) as u32;
        hints.iter().any(|h| h.position.line == number && h.label.trim() == label)
    };

    // csharp-ls, the fallback without Roslyn: its own hints, which the C# settings don't touch.
    install(&tools, "csharp-ls");
    let host = open(&root, &base.join("fallback")).await;
    let doc = document(&host, &root, "Hints.cs").await;
    hints(&host, doc, |h| has(h, "var sum = Add(1, 2);", "first:") && has(h, "var sum = Add(1, 2);", ": int")).await;
    host.shutdown().await;

    install(&tools, "roslyn-language-server");
    let host = open(&root, &base.join("roslyn")).await;
    let doc = document(&host, &root, "Hints.cs").await;
    let found = hints(&host, doc, |h| render(h) == ROSLYN).await;
    assert!(found.iter().all(|h| !matches!(h.kind, InlayKind::Other)), "Editor › Inlay Hints switches them by kind");

    // The server's own settings (Settings › Language Servers) win, without a restart.
    let set = |value: &str| {
        let value = value.to_owned();
        async {
            ops::project::settings_set(
                &host,
                WINDOW,
                SettingsScope::Global,
                "languageServers.roslyn-language-server.settings".into(),
                value,
            )
            .await
            .unwrap();
        }
    };
    set(r#"{"csharp|inlay_hints":{"dotnet_enable_inlay_hints_for_parameters":false}}"#).await;
    hints(&host, doc, |h| !h.is_empty() && h.iter().all(|h| matches!(h.kind, InlayKind::Type))).await;
    set(r#"{"csharp|inlay_hints":{"csharp_enable_inlay_hints_for_types":false}}"#).await;
    hints(&host, doc, |h| !h.is_empty() && h.iter().all(|h| matches!(h.kind, InlayKind::Parameter))).await;

    // Parameter info, with the bundled settings untouched.
    std::fs::write(root.join("Calls.cs"), CALLS).unwrap();
    std::fs::remove_file(root.join("Hints.cs")).unwrap();
    host.shutdown().await;
    let host = open(&root, &base.join("calls")).await;
    let doc = document(&host, &root, "Calls.cs").await;
    let start = Instant::now();
    while parameter_info(&host, doc, "Take(1, |)").await.is_none() {
        assert!(start.elapsed() < Duration::from_secs(180), "no parameter info");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    let two = "int Calls.Add(int first, int second)";
    let three = "int Calls.Add(int first, int second, int third)";
    let log = "void Calls.Log(string format, params object[] args)";
    let opt = "void Calls.Opt(int width, int height = 2, bool visible = true)";
    // (caret, overloads, marked signature, active parameter, bolded text)
    let cases = [
        ("Add(|1, );", 2, two, 0, "first"),
        ("Add(1, |);", 2, two, 1, "second"),
        // A third argument marks the overload that takes it.
        ("Add(1, 2, |);", 2, three, 2, "third"),
        // `n` is also a letter in front of the parameter list.
        ("Take(1, |);", 1, "void Calls.Take(int a, int n)", 1, "n"),
        ("Add(Add(1, |total), 3);", 2, two, 1, "second"),
        ("Add(Add(1, total), |3);", 2, two, 1, "second"),
        (r#"Length, |4);"#, 2, two, 1, "second"),
        ("            |);", 2, two, 1, "second"),
        ("Add(名前.Length, |5);", 2, two, 1, "second"),
        (r#"Log("f", |6, 7);"#, 1, log, 1, "args"),
        // Past the `params` array the count goes on; the popup keeps `args` bold (signature.ts).
        (r#"Log("f", 6, |7);"#, 1, log, 2, ""),
        ("visible: |true", 1, opt, 2, "visible"),
        ("width: |8", 1, opt, 0, "width"),
        (r#""x".Repeat(|9)"#, 1, "(extension) string string.Repeat(int count)", 0, "count"),
        ("Echo<int>(|10)", 1, "int Calls.Echo<int>(int value)", 0, "value"),
        ("new Point(11, |12)", 1, "Point(int X, int Y)", 1, "Y"),
        ("new(13, |14)", 1, "Point(int X, int Y)", 1, "Y"),
        ("[15, |16]", 1, "int Grid[int row, int column]", 1, "column"),
        ("Map(x => x, |17)", 1, "void Calls.Map(System.Func<int, int> map, int e)", 1, "e"),
    ];
    for (caret, overloads, label, active, bold) in cases {
        let found = parameter_info(&host, doc, caret).await;
        assert_eq!(found, Some((overloads, label.to_owned(), active, bold.to_owned())), "{caret}");
    }
    // Closed after the `)` of the outermost call.
    assert_eq!(parameter_info(&host, doc, "Add(Add(1, total), 3);|").await, None);
    host.shutdown().await;
}
