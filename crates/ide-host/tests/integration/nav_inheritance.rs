//! The native `nav_inheritance` command: it must return every Python class definition
//! in the project — attached dependency roots included — together with the base names
//! written in its source, so the UI can compute inheritance gutter markers without a
//! language server's type-hierarchy provider.

use crate::common;

use ide_host::{Host, ops};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

struct Opened {
    host: Arc<Host>,
    root: PathBuf,
    _tmp: tempfile::TempDir,
}

/// Opens a synthetic project whose Python files carry known class / base shapes, then
/// waits for the index to settle (it walks content roots, so dependency roots are covered).
async fn open() -> Opened {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("proj");
    let src = root.join("src");
    let dep = root.join("vendor");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::create_dir_all(&dep).unwrap();

    // Own root: a plain class, a class with two bases + a keyword arg, a qualified base,
    // and a subscripted generic base. A comment / docstring that mentions `class X(Y)`
    // must not be reported.
    std::fs::write(
        src.join("app.py"),
        concat!(
            "class Base:\n",
            "    pass\n",
            "\n",
            "class Mixin:\n",
            "    pass\n",
            "\n",
            "class Child(Base, Mixin, metaclass=Meta):\n",
            "    # class Ghost(Spook): must be ignored\n",
            "    \"\"\"class Phantom(Apparition): must be ignored\"\"\"\n",
            "    pass\n",
            "\n",
            "class Qualified(pkg.mod.Base):\n",
            "    pass\n",
            "\n",
            "class Generic(Generic[T]):\n",
            "    pass\n",
        ),
    )
    .unwrap();
    // A second own-root file to prove the command scans more than one file.
    std::fs::write(src.join("extra.pyi"), "class Stub(Base):\n    ...\n").unwrap();
    // An attached dependency root (content root) — must be covered by the index.
    std::fs::write(dep.join("dep.py"), "class DepBase:\n    pass\n").unwrap();

    let app = tmp.path().join("app");
    let host = Arc::new(Host::new(common::host_config(&app)));
    host.trust.decide(&root, true, false).unwrap();
    ops::project::open(&host, WINDOW, &root).await.unwrap();

    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let s = ops::nav::index_status(&host, WINDOW).unwrap();
        if !s.indexing && s.files > 0 {
            break;
        }
        assert!(Instant::now() < deadline, "indexing timed out; status: {s:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Opened { host, root, _tmp: tmp }
}

fn find<'a>(all: &'a [ide_host::ops::nav::ClassInheritance], name: &str) -> &'a ide_host::ops::nav::ClassInheritance {
    all.iter().find(|c| c.name == name).unwrap_or_else(|| panic!("no class {name:?} in {all:#?}"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn returns_all_python_classes_and_bases() {
    let p = open().await;
    let all = ops::nav::nav_inheritance(&p.host, WINDOW).await.unwrap();

    // Both own-root Python files are scanned (src/app.py + src/extra.pyi).
    let base = find(&all, "Base");
    assert!(base.path.0.ends_with("src/app.py"), "Base path: {:?}", base.path);
    // The location is the class name identifier (selection-range start), i.e. after `class `.
    assert_eq!(base.line, 0);
    assert_eq!(base.col, 6);
    assert!(base.bases.is_empty(), "a bare class has no bases: {:?}", base.bases);

    let child = find(&all, "Child");
    assert_eq!(child.line, 6);
    assert_eq!(child.col, 6);
    // The `metaclass=Meta` keyword argument is not a base.
    assert!(child.bases.contains(&"Base".to_string()), "Child bases: {:?}", child.bases);
    assert!(child.bases.contains(&"Mixin".to_string()), "Child bases: {:?}", child.bases);
    assert!(!child.bases.iter().any(|b| b == "Meta"), "metaclass must be skipped: {:?}", child.bases);

    // A qualified base keeps only its last segment.
    let qualified = find(&all, "Qualified");
    assert_eq!(qualified.bases, vec!["Base".to_string()], "qualified base: {:?}", qualified.bases);

    // A subscripted generic base keeps the identifier.
    let generic = find(&all, "Generic");
    assert_eq!(generic.bases, vec!["Generic".to_string()], "generic base: {:?}", generic.bases);

    // Comments / docstrings are not mistaken for class definitions.
    assert!(!all.iter().any(|c| c.name == "Ghost" || c.name == "Phantom"), "parsed a comment: {all:#?}");

    // The .pyi stub in the second own-root file is included.
    let stub = find(&all, "Stub");
    assert!(stub.path.0.ends_with("src/extra.pyi"), "Stub path: {:?}", stub.path);
    assert_eq!(stub.bases, vec!["Base".to_string()]);

    // The attached dependency root is covered by the project index.
    let dep = find(&all, "DepBase");
    assert!(dep.path.0.starts_with(&p.root), "DepBase path: {:?}", dep.path);

    // Every returned entry is a Python file.
    assert!(all.iter().all(|c| { matches!(c.path.0.extension().and_then(|e| e.to_str()), Some("py" | "pyi")) }));

    // A file changed on disk is picked up once the index re-reads it. The index is the
    // single source of truth for on-disk classes now; edits go through its update path
    // (the IDE's file watcher calls this in production).
    let extra = p.root.join("src/extra.pyi");
    std::fs::write(&extra, "class Stub(Child): ...\nclass Added(Base): ...\n").unwrap();
    p.host.project(WINDOW).unwrap().index.update(std::slice::from_ref(&extra), &[]);
    assert!(p.host.project(WINDOW).unwrap().index.wait_idle(Duration::from_secs(5)));
    let again = ops::nav::nav_inheritance(&p.host, WINDOW).await.unwrap();
    assert_eq!(find(&again, "Stub").bases, vec!["Child".to_string()]);
    assert_eq!(find(&again, "Added").bases, vec!["Base".to_string()]);
    assert_eq!(find(&again, "Child").bases, child.bases);

    // One file's classes alone, as a save patches them into a cached graph: nothing of other
    // files, and a path that isn't Python is ignored.
    let of =
        ops::nav::nav_inheritance_of(&p.host, WINDOW, vec![extra.clone(), p.root.join("README.md")]).await.unwrap();
    let mut names: Vec<&str> = of.iter().map(|c| c.name.as_str()).collect();
    names.sort_unstable();
    assert_eq!(names, ["Added", "Stub"]);
    assert!(of.iter().all(|c| c.path.0 == extra), "only extra.pyi: {of:#?}");
}

/// An open Python buffer's classes replace the index's view of its file, matched by the
/// canonical path even when the buffer was opened under another spelling; unopened
/// indexed files still answer from the index.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn open_python_buffer_replaces_indexed_classes() {
    let p = open().await;
    let project = p.host.project(WINDOW).unwrap();
    // Open through a non-canonical spelling so matching the index's canonical path has to
    // canonicalize the open path rather than every indexed path.
    let opened = p.root.join("src").join("..").join("src").join("app.py");
    let doc = project.documents.open(&opened).unwrap().id;
    project
        .documents
        .replace_all(
            doc,
            concat!(
                "class Base:\n",
                "    pass\n",
                "\n",
                "class Mixin:\n",
                "    pass\n",
                "\n",
                "class Child(Base):\n",
                "    pass\n",
                "\n",
                "class OpenOnly(Mixin):\n",
                "    pass\n",
            ),
        )
        .unwrap();

    let all = ops::nav::nav_inheritance(&p.host, WINDOW).await.unwrap();

    // The live text wins: `Child` lost the disk file's `Mixin` base, and the classes only
    // the disk file had are gone.
    assert_eq!(find(&all, "Child").bases, vec!["Base".to_string()]);
    assert_eq!(find(&all, "OpenOnly").bases, vec!["Mixin".to_string()]);
    assert!(all.iter().all(|c| c.name != "Qualified" && c.name != "Generic"), "stale indexed classes: {all:#?}");
    // The open file's classes appear once, under the index's canonical path.
    let app = p.root.join("src/app.py");
    let mut live: Vec<&str> = all.iter().filter(|c| c.path.0 == app).map(|c| c.name.as_str()).collect();
    live.sort_unstable();
    assert_eq!(live, ["Base", "Child", "Mixin", "OpenOnly"]);
    // Unopened indexed files still answer from the index.
    assert_eq!(find(&all, "Stub").bases, vec!["Base".to_string()]);
    assert!(find(&all, "DepBase").bases.is_empty());
}

/// A class of an installed package is not indexed: its file and the packages beside it answer.
#[tokio::test(flavor = "multi_thread")]
async fn classes_of_installed_packages_are_found_on_request() {
    let opened = open().await;
    let lib = opened.root.join(".venv/lib/python3.13");
    let packages = lib.join("site-packages");
    let write = |rel: &str, text: &str| {
        let path = lib.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    let core = write("site-packages/core/models.py", "from abc import ABC\n\nclass Chat(ABC):\n    pass\n");
    let vendor =
        write("site-packages/vendor/chat.py", "from core.models import Chat\n\nclass Vendor(Chat):\n    pass\n");
    let abc = write("abc.py", "class ABC:\n    pass\n");
    let (host, path) = (&opened.host, |p: &std::path::Path| ide_core::IpcPath::from(p.to_path_buf()));

    let at = |line| ide_core::Pos::new(line, 6);
    let found =
        ops::nav::nav_python_library_classes(host, WINDOW, path(&core), at(2), ide_core::RequestId(1)).await.unwrap();
    let names: Vec<_> = found.iter().map(|c| (c.name.as_str(), c.path.0.as_path(), c.line)).collect();
    assert_eq!(names, [("Chat", core.as_path(), 2), ("Vendor", vendor.as_path(), 2)]);
    let none = ops::nav::nav_python_library_classes(host, WINDOW, path(&core), at(0), ide_core::RequestId(2)).await;
    assert!(none.unwrap().is_empty(), "no class on that line");

    let classes = ops::nav::nav_python_file_classes(host, WINDOW, path(&vendor)).await.unwrap();
    assert_eq!(classes[0].bases, ["Chat"]);

    let module = async |name: &str, from: &std::path::Path| {
        ops::nav::nav_python_library_module(host, WINDOW, name.into(), path(from)).await.unwrap().map(|p| p.0)
    };
    assert_eq!(module("core.models", &vendor).await, Some(core.clone()));
    assert_eq!(module(".models", &packages.join("core/other.py")).await, Some(core.clone()));
    assert_eq!(module("abc", &core).await, Some(abc), "the standard library");
    assert_eq!(module("missing", &core).await, None);
    let project_only = ops::nav::nav_resolve_module(host, WINDOW, "core.models".into(), path(&vendor)).await.unwrap();
    assert!(project_only.is_none());
}
