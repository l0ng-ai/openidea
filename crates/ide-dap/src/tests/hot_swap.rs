//! HotSwap of a java-debug session launched from the outputs of the IDE's build.

use super::*;
use ide_jvm_inspect::{ClassRedefiner, InspectFuture, RedefinedClasses, VmTarget};
use std::path::PathBuf;

#[derive(Default)]
struct FakeRedefiner {
    asked: Mutex<Vec<Vec<PathBuf>>>,
    error: Mutex<Option<String>>,
}

impl ClassRedefiner for FakeRedefiner {
    fn redefine<'a>(&'a self, _: &'a VmTarget, files: &'a [PathBuf]) -> InspectFuture<'a, RedefinedClasses> {
        let mut files = files.to_vec();
        files.sort();
        let classes = files.iter().map(|f| f.file_stem().unwrap().to_string_lossy().into_owned()).collect();
        self.asked.lock().push(files);
        let error = self.error.lock().clone();
        Box::pin(async move { Ok(RedefinedClasses { classes, error }) })
    }
}

fn names(result: &HotSwapResult) -> Vec<&str> {
    result.changed_classes.iter().map(String::as_str).collect()
}

async fn launched(h: &Harness, extra: Option<Value>, redefiner: &Arc<FakeRedefiner>) -> DebugSessionId {
    let extra_json = extra.map(|e| e.to_string());
    let id = h.start(LaunchConfig { adapter: "java-debug".into(), extra_json, ..config() }).await.unwrap();
    h.manager.set_class_redefiner(id, redefiner.clone()).unwrap();
    id
}

#[tokio::test]
async fn hot_swap_reloads_the_classes_whose_contents_changed_since_the_launch() {
    let temp = tempfile::tempdir().unwrap();
    let out = temp.path().join("classes");
    std::fs::create_dir_all(out.join("p")).unwrap();
    let write = |name: &str, text: &str| std::fs::write(out.join("p").join(name), text).unwrap();
    write("A.class", "a1");
    write("B.class", "b1");
    write("app.properties", "x");
    std::fs::write(temp.path().join("lib.jar"), "jar").unwrap();

    let h = harness(Script::default());
    let redefiner = Arc::new(FakeRedefiner::default());
    let dirs = json!([out, temp.path().join("missing"), temp.path().join("lib.jar")]);
    let id = launched(&h, Some(json!({ "classPaths": dirs, "outputDirs": dirs })), &redefiner).await;
    assert!(requests(&h, "launch")[0].get("outputDirs").is_none(), "not java-debug's argument");

    let reload = || h.manager.redefine_classes(id, None, None);
    assert_eq!(names(&reload().await.unwrap()), Vec::<&str>::new());

    // A recompiled dependent has the same contents: reloading it would only drop its frames.
    write("A.class", "a2");
    write("B.class", "b1");
    assert_eq!(names(&reload().await.unwrap()), ["A"]);
    assert_eq!(names(&reload().await.unwrap()), Vec::<&str>::new());

    // A refused class is tried again, with what changed meanwhile.
    write("A.class", "a33");
    *redefiner.error.lock() = Some("Add method not implemented".into());
    let refused = reload().await.unwrap();
    assert_eq!((names(&refused), refused.error_message.is_some()), (vec![], true));
    write("C.class", "c1");
    *redefiner.error.lock() = Some("JVM contains obsolete methods".into());
    assert_eq!(names(&reload().await.unwrap()), ["A", "C"]);
    assert_eq!(names(&reload().await.unwrap()), Vec::<&str>::new());
    assert_eq!(redefiner.asked.lock().len(), 3, "nothing changed, nothing asked");
    assert!(requests(&h, "redefineClasses").is_empty(), "java-debug only knows JDT's builds");
}

/// A delegated build's launch runs from copies of the outputs, which jdtls may rewrite meanwhile.
#[tokio::test]
async fn hot_swap_compares_the_outputs_with_the_copies_the_program_runs() {
    let temp = tempfile::tempdir().unwrap();
    let (run, out) = (temp.path().join("launch"), temp.path().join("target/classes"));
    for (dir, text) in [(&run, "maven"), (&out, "jdt")] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("A.class"), text).unwrap();
        std::fs::write(dir.join("B.class"), text).unwrap();
    }
    let h = harness(Script::default());
    let redefiner = Arc::new(FakeRedefiner::default());
    let id = launched(&h, Some(json!({ "classPaths": [run], "outputDirs": [out] })), &redefiner).await;
    std::fs::write(out.join("A.class"), "maven, edited").unwrap();
    std::fs::write(out.join("B.class"), "maven").unwrap();
    assert_eq!(names(&h.manager.redefine_classes(id, None, None).await.unwrap()), ["A"]);
}

#[tokio::test]
async fn hot_swap_of_an_attached_session_reloads_what_the_build_wrote() {
    let temp = tempfile::tempdir().unwrap();
    let file = |name: &str| temp.path().join(name).to_string_lossy().into_owned();
    std::fs::write(file("A.class"), "a").unwrap();
    std::fs::write(file("B.class"), "b").unwrap();
    let h = harness(Script::default());
    let redefiner = Arc::new(FakeRedefiner::default());
    let id = launched(&h, None, &redefiner).await;
    let dirs = Some(vec![temp.path().to_string_lossy().into_owned()]);
    let result = h.manager.redefine_classes(id, dirs.clone(), Some(vec![file("A.class")])).await.unwrap();
    assert_eq!(names(&result), ["A"]);
    std::fs::write(file("B.class"), "b2").unwrap();
    assert_eq!(names(&h.manager.redefine_classes(id, dirs, None).await.unwrap()), ["B"]);
}
