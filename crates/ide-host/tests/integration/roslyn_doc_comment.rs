//! The XML documentation comment stub of a typed `///` (#8723), against the real `dotnet`,
//! csharp-ls and the Roslyn language server, installed as Settings does (network). Ignored by
//! default: `cargo test -p ide-host --test integration roslyn_doc_comment -- --ignored`; skipped
//! without a .NET SDK. Enter inside a doc comment is the editor's (`docLineComment.test.ts`).

use crate::common;

use ide_core::{DocId, Pos, TextEdit};
use ide_host::{Host, HostConfig, ops};
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

/// Declarations with the caret (`|`) after a typed `///`, and the tags of the stub, in order.
const CASES: &[(&str, &str)] = &[
    // Methods: `returns` unless `void`; parameters by name, in order.
    ("///|\npublic string GetUserName(int id) => \"\";", "summary param:id returns"),
    ("///|\npublic void Run(int a, int b) { }", "summary param:a param:b"),
    ("///|\npublic void Nothing() { }", "summary"),
    ("///|\npublic C(int id, string name) { }", "summary param:id param:name"),
    (
        "///|\npublic TOut Map<TIn, TOut>(TIn value) => default!;",
        "summary typeparam:TIn typeparam:TOut param:value returns",
    ),
    ("///|\npublic async Task SaveAsync(int id) { await Task.Yield(); }", "summary param:id returns"),
    ("///|\npublic async Task<int> CountAsync() => 0;", "summary returns"),
    // Overloads: the one below the comment.
    ("///|\npublic void Over(int a) { }\npublic void Over(string b, int c) { }", "summary param:a"),
    ("public void Over2(int a) { }\n///|\npublic void Over2(string b, int c) { }", "summary param:b param:c"),
    // Multi-line signature: nested generics, tuples, nullable, optional, ref / out / in / params.
    (
        "///|\npublic Dictionary<string, List<(int Id, string? Name)>>? Load(\n    (int, string) key,\n    int? count = null,\n    string fallback = \"),\")\n    => null;",
        "summary param:key param:count param:fallback returns",
    ),
    (
        "///|\npublic void Pass(ref int a, out int b, in int c, params string[] rest) => b = 0;",
        "summary param:a param:b param:c param:rest",
    ),
    (
        "///|\n[Obsolete(\"old\")]\npublic int Marked([CallerMemberName] string caller = \"\", int @event = 0) => 0;",
        "summary param:caller param:event returns",
    ),
    ("///|\npublic static C operator +(C a, C b) => a;", "summary param:a param:b returns"),
    ("///|\npublic void 名前(int 値) { }", "summary param:値"),
    // Roslyn lists what the body throws, as Visual Studio does.
    (
        "///|\npublic int Fail() => throw new InvalidOperationException();",
        "summary returns exception:InvalidOperationException",
    ),
    // Properties: `value`, which Roslyn leaves to us. Indexers take parameters instead.
    ("///|\npublic int Count { get; set; }", "summary value"),
    ("///|\npublic Dictionary<string, int?> Totals => new();", "summary value"),
    ("///|\n[Obsolete]\npublic required string Title { get; init; }", "summary value"),
    ("///|\npublic int this[int row, int column] => row;", "summary param:row param:column returns"),
    ("///|\npublic event EventHandler? Changed;", "summary"),
    ("///|\npublic event EventHandler Moved { add { } remove { } }", "summary"),
    ("///|\nprivate int field;", "summary"),
    // Types; a property inside one doesn't make it a property.
    (
        "///|\npublic delegate TResult Handler<T, TResult>(T arg);",
        "summary typeparam:T typeparam:TResult param:arg returns",
    ),
    ("///|\npublic class Box<T> { public T? Item { get; set; } }", "summary typeparam:T"),
    ("///|\npublic interface IRepo<in TKey, out TValue> { }", "summary typeparam:TKey typeparam:TValue"),
    ("///|\npublic class Holder { public int Size { get; } }", "summary"),
    ("///|\npublic record Point(int X, int Y);", "summary param:X param:Y"),
    ("public enum Color {\n    ///|\n    Red }", "summary"),
];

/// Nothing is added: the declaration is documented already, or there is none.
const NONE: &[&str] = &[
    "/// <summary>Kept.</summary>\n///|\npublic void Documented(int a) { }",
    "///|\n/// <summary>Kept.</summary>\npublic void DocumentedBelow(int a) { }",
    "[Obsolete]\n///|\npublic void AfterAttribute(int a) { }",
    "public void Body()\n{\n    ///|\n    var x = 1;\n}",
    "////|\npublic void FourSlashes() { }",
];

fn has_dotnet() -> bool {
    Command::new("dotnet").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// Installs a server as Settings does and puts it on `PATH` as the app does at startup.
fn install(data: &Path, server: &str) {
    let languages = ide_language::LanguageRegistry::load(None).unwrap().all();
    ide_tools::Tools::new(data).install(server, &languages, &Default::default(), &|_| {}).unwrap();
    ide_tools::extend_process_path(data);
}

async fn open(root: &Path, base: &Path, file: &str) -> (Arc<Host>, DocId) {
    let host = Arc::new(Host::new(HostConfig { ..common::host_config(base) }));
    host.set_project_trust(root, true, false).await.unwrap();
    host.open_project(WINDOW, root).unwrap();
    let doc = ops::doc::doc_open(&host, WINDOW, root.join(file)).await.unwrap().id;
    // Until the server has the file's symbols, it is still starting.
    let lsp = host.project(WINDOW).unwrap().lsp.clone();
    let start = Instant::now();
    while !lsp.document_symbols(doc).await.is_ok_and(|s| s.is_some_and(|s| !s.is_empty())) {
        assert!(start.elapsed() < Duration::from_secs(180), "the C# server did not start");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    (host, doc)
}

/// One class per case, so that no case sees another's declarations. Returns the file and, per
/// case, the caret.
fn file(cases: &[&str]) -> (String, Vec<Pos>) {
    let mut text = String::from(
        "using System;\nusing System.Collections.Generic;\nusing System.Runtime.CompilerServices;\nusing System.Threading.Tasks;\n",
    );
    let mut carets = Vec::new();
    for case in cases {
        text.push_str("\npartial class C\n{\n");
        for line in case.lines() {
            if let Some(before) = line.strip_suffix('|') {
                let row = text.matches('\n').count() as u32;
                carets.push(Pos::new(row, 4 + before.encode_utf16().count() as u32));
                text.push_str(&format!("    {before}\n"));
            } else {
                text.push_str(&format!("    {line}\n"));
            }
        }
        text.push_str("}\n");
    }
    assert_eq!(carets.len(), cases.len());
    (text, carets)
}

/// `summary param:id returns`
fn tags(stub: &str) -> String {
    let tag = |t: &str| {
        let head = t.split('>').next().unwrap();
        match head.split_once(' ') {
            Some((name, attribute)) => format!("{name}:{}", attribute.split('"').nth(1).unwrap()),
            None => head.to_owned(),
        }
    };
    stub.split('<').skip(1).filter(|t| !t.starts_with('/')).map(tag).collect::<Vec<_>>().join(" ")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "installs csharp-ls and roslyn-language-server and needs the .NET SDK"]
async fn csharp_documentation_comment_stub() {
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
    let sources: Vec<&str> = CASES.iter().map(|(code, _)| *code).chain(NONE.iter().copied()).collect();
    let (text, carets) = file(&sources);
    std::fs::write(root.join("Docs.cs"), &text).unwrap();
    let restore = Command::new("dotnet").arg("restore").current_dir(&root).output().unwrap();
    assert!(restore.status.success(), "{}", String::from_utf8_lossy(&restore.stdout));
    let tools = base.join("tools");

    // csharp-ls, the fallback without Roslyn, has no such request.
    install(&tools, "csharp-ls");
    let (host, doc) = open(&root, &base.join("fallback"), "Docs.cs").await;
    assert!(ops::lsp::lsp_doc_comment_stub(&host, WINDOW, doc, carets[0], 4, true).await.is_err());
    host.shutdown().await;

    install(&tools, "roslyn-language-server");
    let (host, doc) = open(&root, &base.join("roslyn"), "Docs.cs").await;
    let stub = async |caret: Pos, spaces: bool| -> Option<TextEdit> {
        ops::lsp::lsp_doc_comment_stub(&host, WINDOW, doc, caret, 4, spaces).await.unwrap()
    };

    // The whole edit once: inserted at the caret, `$0` on the summary line, the line's indent.
    let first = stub(carets[0], true).await.unwrap();
    assert_eq!((first.range.start, first.range.end), (carets[0], carets[0]));
    assert_eq!(
        first.new_text.replace("\r\n", "\n"),
        " <summary>\n    /// $0\n    /// </summary>\n    /// <param name=\"id\"></param>\n    /// <returns></returns>"
    );

    let mut wrong = Vec::new();
    for (i, caret) in carets.iter().enumerate() {
        let found = stub(*caret, true).await.map(|e| tags(&e.new_text));
        let expected = CASES.get(i).map(|(_, t)| (*t).to_owned());
        if found != expected {
            wrong.push(format!("{}\n  expected {expected:?}\n  found    {found:?}", sources[i]));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    host.shutdown().await;
}
