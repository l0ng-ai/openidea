//! Copying a Java package folder asks the Java server for the edits a move would make and makes
//! the ones in the copied files in the copies. Without an answer the copy is byte for byte.
use crate::common;
use crate::java_analyzer_encoding::{Analyzer, eventually, open, open_file};

use ide_core::event::ServerStatus;
use ide_core::{FileMove, LanguageId, Pos};
use ide_host::{Host, ops};
use ide_lsp::types::GotoKind;
use ide_workspace::settings::SettingsScope;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

fn write(root: &Path, files: &[(&str, &str)]) {
    for (path, text) in files {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

/// The `.java` files below `dir`, by path.
fn sources(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        if path.is_dir() {
            found.extend(sources(&path));
        } else if path.extension().is_some_and(|e| e == "java") {
            found.insert(path.clone(), std::fs::read(&path).unwrap());
        }
    }
    found
}

fn copy_of(from: PathBuf, to: PathBuf) -> Vec<FileMove> {
    vec![FileMove { from: from.into(), to: to.into() }]
}

async fn copy_files(host: &Host, copies: Vec<FileMove>) -> ide_core::IdeResult<Vec<Option<ide_core::IdeError>>> {
    ops::refactor::refactor_copy_files(host, WINDOW, copies, ide_core::RequestId(1), ops::Channel::new(|_| {})).await
}

async fn copy(host: &Host, from: PathBuf, to: PathBuf) {
    let failed = copy_files(host, copy_of(from, to)).await.unwrap();
    assert!(failed.iter().all(Option::is_none), "{failed:?}");
}

// A BOM and mixed line endings, which the copy keeps.
const MAIN: &str = "\u{feff}package x.split;\r\n\r\nclass Main {\r\n    Left left;\r\n}\n";
const MAIN_COPY: &str =
    "\u{feff}package y.split;\r\n\r\nimport x.split.Left;\r\n\r\nclass Main {\r\n    Left left;\r\n}\n";

/// What a move of `x/split` to `y/split` changes in `Main` and in `User`, which isn't in the folder.
fn move_edit(root: &Path) -> Value {
    let uri = |path: &str| url::Url::from_file_path(root.join(path)).unwrap().to_string();
    let edit = |line: u32, from: u32, to: u32, text: &str| json!({ "range": { "start": { "line": line, "character": from }, "end": { "line": line, "character": to } }, "newText": text });
    json!({ "changes": {
        uri("x/split/Main.java"): [edit(0, 8, 15, "y.split"), edit(2, 0, 0, "import x.split.Left;\n\n")],
        uri("User.java"): [edit(0, 7, 14, "y.split")],
    } })
}

/// The first line of each file gets `package` between two columns.
#[cfg(unix)]
fn packages(root: &Path, files: &[(&str, u32, u32)], package: &str) -> Value {
    let edit = |&(file, from, to): &(&str, u32, u32)| {
        let uri = url::Url::from_file_path(root.join(file)).unwrap().to_string();
        let range = json!({ "start": { "line": 0, "character": from }, "end": { "line": 0, "character": to } });
        (uri, json!([{ "range": range, "newText": package }]))
    };
    json!({ "changes": files.iter().map(edit).collect::<serde_json::Map<_, _>>() })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn copied_java_files_take_the_edits_of_a_move() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("app");
    let user = "import x.split.Main;\nclass User {}\n";
    write(&root, &[("pom.xml", "<project/>"), ("x/split/Main.java", MAIN), ("User.java", user)]);
    let (host, server) = open(&base, &root, &[&root]).await;
    let main = root.join("x/split/Main.java");
    let read = |path: &str| std::fs::read_to_string(root.join(path)).unwrap();

    // No server runs yet: the copy doesn't wait for one.
    *server.rename_edit.lock() = move_edit(&root);
    copy(&host, root.join("x/split"), root.join("y/unserved")).await;
    assert_eq!(read("y/unserved/Main.java"), MAIN);
    assert!(server.starts.lock().is_empty());

    open_file(&host, &main).await;
    let lsp = host.project(WINDOW).unwrap().lsp.clone();
    eventually("the server", || lsp.servers().iter().any(|s| s.status == ServerStatus::Ready)).await;

    // The server withdraws its first answer.
    *server.rename_edit.lock() = json!([move_edit(&root)]);
    copy(&host, root.join("x/split"), root.join("y/split")).await;
    assert_eq!(read("y/split/Main.java"), MAIN_COPY);
    assert_eq!((read("x/split/Main.java"), read("User.java")), (MAIN.into(), user.into()));

    // An open file is copied from its editor.
    let doc = host.project(WINDOW).unwrap().documents.by_path(&main).unwrap();
    assert!(ops::doc::doc_copy_as(&host, WINDOW, doc, root.join("y/one/Main.java")).await.unwrap());
    assert_eq!(read("y/one/Main.java"), MAIN_COPY);

    // A link in the folder leads to the original, also from the copy.
    #[cfg(unix)]
    {
        std::fs::create_dir(root.join("linked")).unwrap();
        std::os::unix::fs::symlink(root.join("x/split"), root.join("linked/split")).unwrap();
        let mut edit = move_edit(&root).to_string();
        edit = edit.replace("/x/split/Main.java", "/linked/split/Main.java");
        *server.rename_edit.lock() = serde_json::from_str(&edit).unwrap();
        copy(&host, root.join("linked"), root.join("y/linked")).await;
        assert_eq!(read("x/split/Main.java"), MAIN);
    }

    assert_eq!(server.notices.lock().as_slice(), [] as [&str; 0]);

    for answer in [Value::Null, json!("error")] {
        *server.rename_edit.lock() = answer.clone();
        let to = root.join(format!("y/answer{}", answer.is_null()));
        copy(&host, root.join("x/split"), to.clone()).await;
        assert_eq!(std::fs::read(to.join("Main.java")).unwrap(), MAIN.as_bytes(), "{answer}");
    }

    // Only a failure is worth a word.
    assert_eq!(std::mem::take(&mut *server.notices.lock()).len(), 1);

    // Closed, with a byte order mark.
    write(&root, &[("x/other/Main.java", MAIN)]);
    let edit = move_edit(&root).to_string().replace("/x/split/Main.java", "/x/other/Main.java");
    *server.rename_edit.lock() = serde_json::from_str(&edit).unwrap();
    copy(&host, root.join("x/other"), root.join("y/bom")).await;
    assert_eq!(read("y/bom/Main.java"), MAIN_COPY);
    assert_eq!(server.notices.lock().as_slice(), [] as [&str; 0]);

    // One copy can't be written: none is changed.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        write(&root, &[("x/two/A.java", "package x.split;\n"), ("x/two/B.java", "package x.split;\n")]);
        let read_only = std::fs::Permissions::from_mode(0o444);
        std::fs::set_permissions(root.join("x/two/B.java"), read_only).unwrap();
        *server.rename_edit.lock() = packages(&root, &[("x/two/A.java", 8, 15), ("x/two/B.java", 8, 15)], "y.two");
        copy(&host, root.join("x/two"), root.join("y/two")).await;
        assert_eq!(read("y/two/A.java"), "package x.split;\n");
        assert_eq!(std::mem::take(&mut *server.notices.lock()).len(), 1);
    }

    // The original changes while the server answers.
    *server.rename_edit.lock() = json!([serde_json::from_str::<Value>(&edit).unwrap()]);
    let original = MAIN.trim_start_matches('\u{feff}');
    write(&root, &[("x/other/Main.java", original)]);
    let changed = format!("{original}// changed\n");
    tokio::join!(copy(&host, root.join("x/other"), root.join("y/changed")), async {
        eventually("the first answer", || server.rename_edit.lock().is_object()).await;
        std::fs::write(root.join("x/other/Main.java"), &changed).unwrap();
    });
    assert_eq!(read("y/changed/Main.java"), changed);
    assert_eq!(std::mem::take(&mut *server.notices.lock()).len(), 1);

    // An open original is typed into while the server answers, and not saved.
    *server.rename_edit.lock() = json!([move_edit(&root)]);
    let documents = host.project(WINDOW).unwrap().documents.clone();
    tokio::join!(copy(&host, root.join("x/split"), root.join("y/typed")), async {
        eventually("the first answer", || server.rename_edit.lock().is_object()).await;
        documents.replace_all(doc, "// typed\npackage x.split;\n").unwrap();
    });
    assert_eq!(read("y/typed/Main.java"), MAIN);
    assert_eq!(std::mem::take(&mut *server.notices.lock()).len(), 1);

    // The edits are for the unsaved text, and the folder is copied from disk.
    *server.rename_edit.lock() = move_edit(&root);
    documents.replace_all(doc, "// unsaved\npackage x.split;\n").unwrap();
    copy(&host, root.join("x/split"), root.join("y/unsaved")).await;
    assert_eq!(read("y/unsaved/Main.java"), MAIN);
    let notices = std::mem::take(&mut *server.notices.lock());
    assert!(matches!(notices.as_slice(), [n] if n.contains("unsaved changes")), "{notices:?}");
    assert_eq!(read("x/split/Main.java"), MAIN);
    host.close_project(WINDOW);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_copy_keeps_the_encoding_of_the_project() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("app");
    write(&root, &[("pom.xml", "<project/>")]);
    let (host, server) = open(&base, &root, &[&root]).await;
    ops::project::set_settings(&host, WINDOW, SettingsScope::Project, "editor.encodings.project", r#""gbk""#).unwrap();
    // "中文" in GBK
    let text = |head: &str| [head.as_bytes(), b"class Main {\n    // \xd6\xd0\xce\xc4\n}\n"].concat();
    std::fs::create_dir_all(root.join("x/split")).unwrap();
    std::fs::write(root.join("x/split/Main.java"), text("package x.split;\n\n")).unwrap();
    ops::doc::doc_open(&host, WINDOW, root.join("x/split/Main.java")).await.unwrap();
    let documents = host.project(WINDOW).unwrap().documents.clone();
    let doc = documents.by_path(&root.join("x/split/Main.java")).unwrap();
    let lsp = host.project(WINDOW).unwrap().lsp.clone();
    lsp.did_open(
        doc,
        &root.join("x/split/Main.java"),
        &LanguageId::new("java"),
        0,
        &documents.snapshot(doc).unwrap().text,
    );
    eventually("the server", || lsp.servers().iter().any(|s| s.status == ServerStatus::Ready)).await;
    *server.rename_edit.lock() = move_edit(&root);
    copy(&host, root.join("x/split"), root.join("y/split")).await;
    let copied = std::fs::read(root.join("y/split/Main.java")).unwrap();
    assert_eq!(copied, text("package y.split;\n\nimport x.split.Left;\n\n"));
    host.close_project(WINDOW);
}

/// A project with `files` whose server runs, for the file `Open.java`.
async fn served(base: &Path, files: &[(&str, &str)]) -> (Arc<Host>, Arc<Analyzer>, PathBuf) {
    let root = base.join("app");
    write(&root, &[("pom.xml", "<project/>"), ("Open.java", "class Open {}\n")]);
    write(&root, files);
    let (host, server) = open(base, &root, &[&root]).await;
    open_file(&host, &root.join("Open.java")).await;
    let lsp = host.project(WINDOW).unwrap().lsp.clone();
    eventually("the server", || lsp.servers().iter().any(|s| s.status == ServerStatus::Ready)).await;
    (host, server, root)
}

fn notices(server: &Analyzer) -> Vec<String> {
    std::mem::take(&mut *server.notices.lock())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_server_has_the_text_the_copies_get() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let files = [
        ("x/a/Utf8.java", "/* 中文 */ package x.a;\n"),
        ("x/a/Bom.java", "\u{feff}package x.a;\r\nclass Bom {}\n"),
        ("x/a/Plain.java", "package x.a;\n"),
    ];
    let (host, server, root) = served(&base, &files).await;
    let read = |path: &str| std::fs::read(root.join(path)).unwrap();
    let gbk = |package: &str| [b"/* \xd6\xd0\xce\xc4 */ package ", package.as_bytes(), b";\n"].concat();
    std::fs::write(root.join("x/a/Gbk.java"), gbk("x.a")).unwrap();
    let mappings = r#"{ "x/a/Gbk.java": "gbk" }"#;
    ops::project::set_settings(&host, WINDOW, SettingsScope::Project, "editor.encodings.mappings", mappings).unwrap();

    // The server on its own reads closed files in another encoding.
    *server.rename_edit.lock() = json!({ "package": "y.a" });
    copy(&host, root.join("x/a"), root.join("y/a")).await;
    for (path, text) in files {
        let copied = String::from_utf8(read(&path.replace("x/a", "y/a"))).unwrap();
        assert_eq!(copied, text.replace("x.a;", "y.a;"), "{path}");
        assert_eq!(read(path), text.as_bytes(), "{path}");
    }
    assert_eq!(read("y/a/Gbk.java"), gbk("y.a"));
    assert_eq!(notices(&server), Vec::<String>::new());

    // Under another file name the type is renamed too: the package stays, as without a server.
    let asked = *server.renames.lock();
    copy(&host, root.join("x/a/Plain.java"), root.join("y/PlainCopy.java")).await;
    assert_eq!(read("y/PlainCopy.java"), b"package x.a;\n");
    assert_eq!((notices(&server), *server.renames.lock()), (Vec::new(), asked));

    // Too many files to send.
    for i in 0..201 {
        write(&root, &[(&format!("x/many/C{i}.java"), "package x.many;\n")]);
    }
    copy(&host, root.join("x/many"), root.join("y/many")).await;
    assert_eq!(read("y/many/C7.java"), b"package x.many;\n");
    let shown = notices(&server);
    assert!(matches!(shown.as_slice(), [n] if n.contains("were copied, but their packages")), "{shown:?}");
    assert_eq!(*server.renames.lock(), asked);

    // Only the file of the editor stays open.
    let uri = url::Url::from_file_path(root.join("Open.java")).unwrap().to_string();
    eventually("the files to close", || server.texts.lock().keys().eq([&uri])).await;

    // With no editor open, the server is given a sample file: the copied text comes before it.
    let project = host.project(WINDOW).unwrap();
    project.lsp.did_close(project.documents.by_path(&root.join("Open.java")).unwrap());
    write(&root, &[("x/bom/Bom.java", files[1].1)]);
    *server.rename_edit.lock() = json!({ "package": "y.bom" });
    copy(&host, root.join("x/bom"), root.join("y/bom")).await;
    assert_eq!(read("y/bom/Bom.java"), files[1].1.replace("x.a;", "y.bom;").as_bytes());
    assert_eq!(notices(&server), Vec::<String>::new());
    eventually("the sample to close", || server.texts.lock().is_empty()).await;
    host.close_project(WINDOW);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_open_with_another_text_keeps_every_copy_as_it_is() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let files = [
        ("x/Groovy.java", "package x;\n"),
        ("x/b/B.java", "package x.b;\n"),
        ("x/Single.java", "package x;\n"),
        ("x/l/Linked.java", "package x.l;\n"),
    ];
    let (host, server, root) = served(&base, &files).await;
    let project = host.project(WINDOW).unwrap();
    let read = |path: &str| std::fs::read_to_string(root.join(path)).unwrap();
    *server.rename_edit.lock() = json!({ "package": "y" });

    // Open as another language: the Java server only knows the file on disk.
    let doc = ops::doc::doc_open(&host, WINDOW, root.join("x/Groovy.java")).await.unwrap().id;
    let text = "/*draft*/ package x;\n";
    project.documents.replace_all(doc, text).unwrap();
    project.lsp.did_open(doc, &root.join("x/Groovy.java"), &LanguageId::new("groovy"), 9, text);
    assert!(ops::doc::doc_copy_as(&host, WINDOW, doc, root.join("y/Groovy.java")).await.unwrap());
    assert_eq!(read("y/Groovy.java"), text);
    assert_eq!((notices(&server).len(), *server.renames.lock()), (1, 0));

    // A folder is copied from disk; the unsaved text of a file in it is the server's.
    open_file(&host, &root.join("x/b/B.java")).await;
    let b = project.documents.by_path(&root.join("x/b/B.java")).unwrap();
    project.documents.replace_all(b, "// unsaved\npackage x.b;\n").unwrap();
    let together = |to: &str| {
        let mut copies = copy_of(root.join("x/b"), root.join(to).join("b"));
        copies.extend(copy_of(root.join("x/Single.java"), root.join(to).join("Single.java")));
        copies
    };
    *server.rename_edit.lock() = json!({ "package": "y", "skip": "B.java" });
    copy_files(&host, together("y")).await.unwrap();
    assert_eq!((read("y/b/B.java"), read("y/Single.java")), ("package x.b;\n".into(), "package x;\n".into()));
    assert_eq!((notices(&server).len(), *server.renames.lock()), (1, 0));

    // The same file, saved, changes on disk while the server answers and has nothing for it.
    project.documents.replace_all(b, "package x.b;\n").unwrap();
    *server.rename_edit.lock() = json!([{ "package": "z", "skip": "B.java" }]);
    let copying = async { copy_files(&host, together("z")).await.unwrap() };
    tokio::join!(copying, async {
        eventually("the first answer", || server.rename_edit.lock().is_object()).await;
        std::fs::write(root.join("x/b/B.java"), "package x.b; // new\n").unwrap();
    });
    assert_eq!((read("z/b/B.java"), read("z/Single.java")), ("package x.b; // new\n".into(), "package x;\n".into()));
    assert_eq!((notices(&server).len(), *server.renames.lock()), (1, 2));

    // Open under the name of a link, with unsaved text.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("x/l"), root.join("alias")).unwrap();
        open_file(&host, &root.join("alias/Linked.java")).await;
        let doc = project.documents.by_path(&root.join("alias/Linked.java")).unwrap();
        project.documents.replace_all(doc, "/* unsaved */\npackage x.l;\n").unwrap();
        *server.rename_edit.lock() = json!({ "package": "y" });
        assert!(ops::doc::doc_copy_as(&host, WINDOW, doc, root.join("y/Linked.java")).await.unwrap());
        assert_eq!(read("y/Linked.java"), "/* unsaved */\npackage x.l;\n");
        assert_eq!((notices(&server).len(), *server.renames.lock()), (1, 2));
    }
    host.close_project(WINDOW);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_that_does_not_answer_leaves_the_copy_as_it_is() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("app");
    write(&root, &[("pom.xml", "<project/>"), ("x/split/Main.java", MAIN)]);
    let (host, server) = open(&base, &root, &[&root]).await;
    open_file(&host, &root.join("x/split/Main.java")).await;
    let lsp = host.project(WINDOW).unwrap().lsp.clone();
    eventually("the server", || lsp.servers().iter().any(|s| s.status == ServerStatus::Ready)).await;
    *server.rename_edit.lock() = json!("late");
    let start = Instant::now();
    copy(&host, root.join("x/split"), root.join("y/split")).await;
    assert!(start.elapsed() < Duration::from_secs(12), "{:?}", start.elapsed());
    assert_eq!(std::fs::read(root.join("y/split/Main.java")).unwrap(), MAIN.as_bytes());
    assert_eq!(server.notices.lock().len(), 1);
    host.close_project(WINDOW);
}

fn pom(artifact: &str, dependency: Option<&str>) -> String {
    let dependency = dependency.map_or(String::new(), |d| {
        format!("<dependencies><dependency><groupId>demo</groupId><artifactId>{d}</artifactId><version>1</version></dependency></dependencies>")
    });
    format!(
        "<project><modelVersion>4.0.0</modelVersion><parent><groupId>demo</groupId><artifactId>parent</artifactId>\
         <version>1</version></parent><artifactId>{artifact}</artifactId>{dependency}</project>"
    )
}

/// Copies the test package `x.split` of module `a` to each folder of `to` with a real server. Its
/// `Left` is in `src/main/java` and stays there; `y.User` keeps using the original.
async fn copy_with_real_server(server: &str, command: Option<String>, to: &[(&str, &str)]) {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("app");
    let parent = "<project><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>parent</artifactId>\
         <version>1</version><packaging>pom</packaging><modules><module>a</module><module>b</module></modules>\
         <properties><maven.compiler.release>17</maven.compiler.release></properties></project>";
    let main = "package x.split;\n\nimport x.split.sub.Deep;\n\npublic class Main {\n    Helper helper;\n    Left left;\n    Deep deep;\n}\n";
    write(
        &root,
        &[
            ("pom.xml", parent),
            ("a/pom.xml", &pom("a", None)),
            ("b/pom.xml", &pom("b", Some("a"))),
            ("a/src/main/java/x/split/Left.java", "package x.split;\n\npublic class Left {\n}\n"),
            ("a/src/test/java/x/split/Main.java", main),
            ("a/src/test/java/x/split/Helper.java", "package x.split;\n\npublic class Helper {\n}\n"),
            (
                "a/src/test/java/x/split/sub/Deep.java",
                "package x.split.sub;\n\nimport x.split.Helper;\n\npublic class Deep {\n    Helper helper;\n}\n",
            ),
            ("a/src/test/java/y/User.java", "package y;\n\nimport x.split.Main;\n\nclass User {\n    Main main;\n}\n"),
            (
                "b/src/test/java/z/Other.java",
                "package z;\n\nimport x.split.Left;\n\nclass Other {\n    Left left;\n}\n",
            ),
        ],
    );
    let host = Arc::new(Host::new(common::host_config(&base.join("config"))));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project(WINDOW, &root).unwrap();
    for other in ["java-analyzer", "jdtls"].iter().filter(|s| **s != server) {
        let key = format!("languageServers.{other}.enabled");
        ops::project::set_settings(&host, WINDOW, SettingsScope::Project, &key, "false").unwrap();
    }
    let lsp = host.project(WINDOW).unwrap().lsp.clone();
    if let Some(command) = command {
        let java = ide_language::LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
        let mut config = java.language_servers.into_iter().find(|s| s.name == server).unwrap();
        config.command = command;
        lsp.set_servers_hook(Box::new(move |_, _| vec![config.clone()]));
    }

    let user = root.join("a/src/test/java/y/User.java");
    open_file(&host, &user).await;
    let file = root.join("a/src/test/java/x/split/Main.java");
    open_file(&host, &file).await;
    let documents = host.project(WINDOW).unwrap().documents.clone();
    let (user, doc) = (documents.by_path(&user).unwrap(), documents.by_path(&file).unwrap());
    let targets = async || {
        let left = ops::lsp::lsp_goto(&host, WINDOW, doc, Pos::new(6, 5), GotoKind::Definition, Some(true)).await;
        let main = ops::lsp::lsp_goto(&host, WINDOW, user, Pos::new(5, 5), GotoKind::Definition, Some(true)).await;
        let paths = |found: ide_core::IdeResult<Vec<_>>| -> Vec<PathBuf> {
            let found: Vec<ide_core::Location> = found.unwrap_or_default();
            found.iter().map(|l| l.path.to_path_buf()).collect()
        };
        (paths(left), paths(main))
    };
    let expected = (vec![root.join("a/src/main/java/x/split/Left.java")], vec![file.clone()]);
    let deadline = Instant::now() + Duration::from_secs(420);
    while targets().await != expected {
        assert!(Instant::now() < deadline, "{server} did not import the project: {:?}", targets().await);
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    for (folder, package) in to {
        let before = sources(&root);
        let folder = root.join(folder);
        let start = Instant::now();
        copy(&host, root.join("a/src/test/java/x/split"), folder.clone()).await;
        println!("{server}: copied to {package} in {:?}", start.elapsed());
        let copied = |path: &str| std::fs::read_to_string(folder.join(path)).unwrap();
        let main = copied("Main.java");
        assert!(main.starts_with(&format!("package {package};\n")), "{main}");
        assert!(main.contains("import x.split.Left;\n"), "the class that stays is imported: {main}");
        assert!(main.contains(&format!("import {package}.sub.Deep;\n")) && !main.contains("Helper;"), "{main}");
        assert!(copied("Helper.java").starts_with(&format!("package {package};\n")));
        let deep = copied("sub/Deep.java");
        assert!(deep.starts_with(&format!("package {package}.sub;\n")), "{deep}");
        assert!(deep.contains(&format!("import {package}.Helper;\n")), "{deep}");

        let mut after = sources(&root);
        after.retain(|path, _| !path.starts_with(&folder));
        assert_eq!(after, before, "only the copies differ");
        assert_eq!(targets().await, expected, "the server still has the originals");
        let classes = base.join("classes");
        let output =
            std::process::Command::new("javac").arg("-d").arg(&classes).args(sources(&root).keys()).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OPENIDEA_TEST_JAVA_ANALYZER and a JDK 17+"]
async fn java_analyzer_updates_a_copied_package() {
    let command = std::env::var("OPENIDEA_TEST_JAVA_ANALYZER").expect("set OPENIDEA_TEST_JAVA_ANALYZER");
    copy_with_real_server("java-analyzer", Some(command), &[("a/src/test/java/y/split", "y.split")]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs jdtls on PATH and a JDK 21+"]
async fn jdtls_updates_a_copied_package() {
    let to = [("a/src/test/java/y/split", "y.split"), ("b/src/test/java/z/split", "z.split")];
    copy_with_real_server("jdtls", None, &to).await;
}

/// Eclipse can give one file an encoding, which jdtls then reads it in and the IDE doesn't know.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs jdtls on PATH and a JDK 21+"]
async fn jdtls_has_the_text_of_a_file_it_would_read_differently() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("app");
    let nature = "org.eclipse.jdt.core.java";
    write(
        &root,
        &[
            (
                ".project",
                &format!(
                    "<projectDescription><name>app</name><buildSpec><buildCommand><name>{nature}builder</name></buildCommand>\
                     </buildSpec><natures><nature>{nature}nature</nature></natures></projectDescription>"
                ),
            ),
            (
                ".classpath",
                "<classpath><classpathentry kind=\"src\" path=\"src\"/><classpathentry kind=\"con\" \
                 path=\"org.eclipse.jdt.launching.JRE_CONTAINER\"/><classpathentry kind=\"output\" path=\"bin\"/></classpath>",
            ),
            (
                ".settings/org.eclipse.core.resources.prefs",
                "eclipse.preferences.version=1\nencoding//src/x/a/A.java=windows-1252\n",
            ),
            ("src/x/a/A.java", "/* é */ package x.a;\n\npublic class A {\n}\n"),
            ("src/u/User.java", "package u;\n\nimport x.a.A;\n\nclass User {\n    A a;\n}\n"),
        ],
    );
    let host = Arc::new(Host::new(common::host_config(&base.join("config"))));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project(WINDOW, &root).unwrap();
    ops::project::set_settings(&host, WINDOW, SettingsScope::Project, "languageServers.java-analyzer.enabled", "false")
        .unwrap();
    let user = root.join("src/u/User.java");
    open_file(&host, &user).await;
    let doc = host.project(WINDOW).unwrap().documents.by_path(&user).unwrap();
    let deadline = Instant::now() + Duration::from_secs(240);
    while ops::lsp::lsp_goto(&host, WINDOW, doc, Pos::new(5, 4), GotoKind::Definition, Some(true))
        .await
        .is_ok_and(|found| found.is_empty())
    {
        assert!(Instant::now() < deadline, "jdtls did not import the project");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    copy(&host, root.join("src/x/a"), root.join("src/y/a")).await;
    let copied = std::fs::read_to_string(root.join("src/y/a/A.java")).unwrap();
    assert_eq!(copied, "/* é */ package y.a;\n\npublic class A {\n}\n");
    let mut javac = std::process::Command::new("javac");
    javac.args(["-encoding", "UTF-8", "-d"]).arg(base.join("classes")).args(sources(&root).keys());
    let output = javac.output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    host.shutdown().await;
}
