//! Android resources through the editor's own requests: Go to Declaration, Find Usages and
//! completion on a copy of `fixtures/android-app`, synced by a `gradlew` printing a model.

use crate::common;
use ide_core::{DocId, Location, Pos, RequestId};
use ide_host::{Host, HostConfig, ops};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const WINDOW: &str = "main";
const ANDROID: &str = include_str!("../../../ide-build/testdata/android/agp-8.13.txt");
const PLAIN: &str = r#"@openidea-model	{"path":":","dir":"/p","buildDir":"/p/build"}"#;

struct Project {
    host: Arc<Host>,
    root: PathBuf,
    _tmp: tempfile::TempDir,
}

fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let (from, to) = (entry.path(), to.join(entry.file_name()));
        if from.is_dir() {
            if entry.file_name() != "build" && entry.file_name() != ".gradle" {
                copy(&from, &to);
            }
        } else {
            std::fs::copy(from, to).unwrap();
        }
    }
}

impl Project {
    async fn open(model: &str) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("notes");
        copy(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/android-app"), &root);
        std::fs::write(root.join("model.txt"), model.replace("\"/p", &format!("\"{}", root.display()))).unwrap();
        let values = base.join("sdk/platforms/android-36/data/res/values");
        std::fs::create_dir_all(&values).unwrap();
        let attrs = r#"<resources><attr name="padding" format="dimension" />
            <attr name="gravity"><flag name="center" value="1" /><flag name="top" value="2" /></attr></resources>"#;
        std::fs::write(values.join("attrs.xml"), attrs).unwrap();
        std::fs::write(root.join("local.properties"), format!("sdk.dir={}\n", base.join("sdk").display())).unwrap();
        let gradlew = root.join("gradlew");
        std::fs::write(&gradlew, "#!/bin/sh\ncd \"$(dirname \"$0\")\"\ncat model.txt\n").unwrap();
        std::fs::set_permissions(&gradlew, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let host = Arc::new(Host::new(HostConfig { ..common::host_config(&base.join("ide")) }));
        host.trust.decide(&root, true, false).unwrap();
        ops::project::open(&host, WINDOW, &root).await.unwrap();
        let (request, channel) = (RequestId(1), ops::Channel::new(|_| {}));
        let tool = ide_build::BuildTool::Gradle;
        ops::build::build_sync(&host, WINDOW, tool, request, false, vec![], None, channel, false, false).await.unwrap();
        Project { host, root, _tmp: tmp }
    }

    /// The document of `file` and the position `skip` characters into its first `needle`.
    async fn at(&self, file: &str, needle: &str, skip: u32) -> (DocId, Pos) {
        let path = self.root.join(file);
        let text = std::fs::read_to_string(&path).unwrap();
        let (line, col) =
            text.lines().enumerate().find_map(|(n, l)| l.find(needle).map(|c| (n as u32, c as u32))).unwrap();
        let doc = ops::doc::doc_open(&self.host, WINDOW, path).await.unwrap().id;
        (doc, Pos::new(line, col + skip))
    }

    async fn declaration(&self, file: &str, needle: &str, skip: u32) -> Vec<String> {
        let (doc, pos) = self.at(file, needle, skip).await;
        let found = ops::lsp::lsp_goto(&self.host, WINDOW, doc, pos, ide_lsp::types::GotoKind::Definition, None).await;
        self.short(found.unwrap_or_default())
    }

    async fn completions(&self, file: &str, needle: &str, skip: u32, trigger: &str) -> Vec<String> {
        let (doc, pos) = self.at(file, needle, skip).await;
        let trigger = (!trigger.is_empty()).then(|| trigger.to_owned());
        let list =
            ops::lsp::lsp_completion(&self.host, WINDOW, RequestId(9), doc, pos, trigger, ops::Channel::new(|_| {}))
                .await
                .unwrap();
        list.items.into_iter().map(|i| i.label).collect()
    }

    fn short(&self, found: Vec<Location>) -> Vec<String> {
        found
            .into_iter()
            .map(|l| {
                let path = l.path.to_path_buf();
                format!("{}:{}", path.strip_prefix(&self.root).unwrap().display(), l.range.start.line + 1)
            })
            .collect()
    }
}

const SOURCE: &str = "app/src/main/kotlin/com/example/notes/ResourceUse.kt";
const STRINGS: &str = "app/src/main/res/values/strings.xml";
const LAYOUT: &str = "app/src/main/res/layout/activity_main.xml";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resources_navigate_both_ways_and_complete() {
    let p = Project::open(ANDROID).await;
    let greeting = p.declaration(SOURCE, "R.string.greeting", 10).await;
    assert_eq!(greeting[0], format!("{STRINGS}:4"));
    assert!(greeting.contains(&"app/src/main/res/values-zh/strings.xml:4".to_owned()), "{greeting:?}");
    assert_eq!(p.declaration(SOURCE, "R.layout", 9).await, [format!("{LAYOUT}:1")]);
    assert_eq!(p.declaration(SOURCE, "R.id.greeting", 6).await, [format!("{LAYOUT}:3")]);
    assert_eq!(p.declaration(LAYOUT, "@string/greeting", 10).await[0], format!("{STRINGS}:4"));
    // On the declaration itself the answer is the declaration: the editor then shows usages.
    assert_eq!(p.declaration(STRINGS, "greeting", 2).await, [format!("{STRINGS}:4")]);

    let (doc, pos) = p.at(STRINGS, "greeting", 2).await;
    let channel = ops::Channel::new(|_| {});
    let found = ops::lsp::lsp_references(&p.host, WINDOW, RequestId(2), doc, pos, false, true, false, false, channel)
        .await
        .unwrap();
    let mut found = p.short(found.locations);
    found.sort();
    assert_eq!(
        found,
        [
            format!("{SOURCE}:9"),
            "app/src/main/kotlin/com/example/notes/MainActivity.kt:14".to_owned(),
            format!("{LAYOUT}:7"),
        ]
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>()
    );

    let (doc, pos) = p.at(LAYOUT, "@string/greeting", 1).await;
    let list =
        ops::lsp::lsp_completion(&p.host, WINDOW, RequestId(3), doc, pos, Some("@".into()), ops::Channel::new(|_| {}))
            .await
            .unwrap();
    let labels: Vec<_> = list.items.iter().map(|i| i.label.as_str()).collect();
    for label in ["@string/greeting", "@string/app_name", "@color/accent", "@drawable/badge", "@id/greeting"] {
        assert!(labels.contains(&label), "{label}: {labels:?}");
    }
    // Color swatches, string hints and ViewBinding.
    let colors = "app/src/main/res/values/colors.xml";
    let (doc, _) = p.at(colors, "accent", 0).await;
    let found = ops::lsp::lsp_document_colors(&p.host, WINDOW, doc).await.unwrap();
    assert_eq!(found.len(), 2);
    assert!(found.iter().all(|c| c.resource && c.blue == 1.0), "{found:?}");
    let (doc, _) = p.at(LAYOUT, "@string/greeting", 0).await;
    let all = ide_core::Range::new(Pos::new(0, 0), Pos::new(99, 0));
    let hints = ops::lsp::lsp_inlay_hints(&p.host, WINDOW, doc, all).await.unwrap();
    assert_eq!(hints.iter().map(|h| h.label.as_str()).collect::<Vec<_>>(), ["\"Hello from Notes\""]);
    assert_eq!(p.declaration(SOURCE, "ActivityMainBinding)", 2).await, [format!("{LAYOUT}:1")]);
    assert_eq!(p.declaration(SOURCE, "binding.greeting", 10).await, [format!("{LAYOUT}:3")]);

    // `android:` attributes and values come from the compile platform's `attrs.xml`.
    let attributes = p.completions(LAYOUT, "center", 0, "\"").await;
    assert_eq!(attributes, ["center", "top"]);
    let attributes = p.completions(LAYOUT, "android:gravity", 3, "").await;
    assert!(attributes.contains(&"android:padding".to_owned()), "{attributes:?}");
    p.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_project_without_android_modules_answers_nothing_of_its_own() {
    let p = Project::open(PLAIN).await;
    assert!(p.declaration(SOURCE, "R.string.greeting", 10).await.is_empty());
    assert!(p.declaration(LAYOUT, "@string/greeting", 10).await.is_empty());
    let (doc, pos) = p.at(LAYOUT, "@string/greeting", 1).await;
    let list =
        ops::lsp::lsp_completion(&p.host, WINDOW, RequestId(3), doc, pos, Some("@".into()), ops::Channel::new(|_| {}))
            .await;
    assert!(list.map(|l| l.items).unwrap_or_default().is_empty());
    let all = ide_core::Range::new(Pos::new(0, 0), Pos::new(99, 0));
    assert!(ops::lsp::lsp_inlay_hints(&p.host, WINDOW, doc, all).await.unwrap_or_default().is_empty());
    assert!(ops::lsp::lsp_document_colors(&p.host, WINDOW, doc).await.unwrap_or_default().is_empty());
    assert!(p.declaration(SOURCE, "ActivityMainBinding)", 2).await.is_empty());
    p.host.shutdown().await;
}
