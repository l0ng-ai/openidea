//! Errors of Android builds in Problems, from Gradle run configurations and from the Build window.
//! The project's `gradlew` is a script that prints what the real one did
//! (`ide-build/testdata/android`).

use crate::common;
use ide_build::compile::BuildKind;
use ide_core::{IdeEvent, RequestId};
use ide_host::{Host, HostConfig, ops};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const WINDOW: &str = "main";

struct Project {
    host: Arc<Host>,
    root: PathBuf,
    /// What Problems shows: the messages of the `build` source by project-relative file.
    problems: Arc<Mutex<BTreeMap<String, Vec<String>>>>,
    exits: Arc<Mutex<usize>>,
    _tmp: tempfile::TempDir,
}

impl Project {
    async fn open(model: &str) -> Self {
        Self::open_with(model, false).await
    }

    /// With `workspace`, the window is a workspace of the project and an empty Gradle build, `plain`.
    async fn open_with(model: &str, workspace: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("ws/notes");
        for dir in ["app", "core"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("build.gradle.kts"), "").unwrap();
        }
        std::fs::write(root.join("settings.gradle.kts"), "include(\":app\", \":core\")\n").unwrap();
        std::fs::write(root.join("build.gradle.kts"), "").unwrap();
        std::fs::write(root.join("model.txt"), model.replace("\"/p", &format!("\"{}", root.display()))).unwrap();
        let script = "#!/bin/sh\ncd \"$(dirname \"$0\")\"\ncase \"$*\" in *--init-script*) cat model.txt; exit 0;; esac\n\
                      cat output.txt >&2\nif [ -f stdout.txt ]; then sleep 1; cat stdout.txt; fi\n\
                      grep -q 'BUILD SUCCESSFUL' output.txt\n";
        let gradlew = root.join("gradlew");
        std::fs::write(&gradlew, script).unwrap();
        std::fs::set_permissions(&gradlew, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();

        let mut window = root.clone();
        if workspace {
            window = base.join("ws");
            let plain = window.join("plain");
            std::fs::create_dir_all(&plain).unwrap();
            std::fs::write(plain.join("settings.gradle.kts"), "").unwrap();
            std::fs::write(plain.join("build.gradle.kts"), "").unwrap();
            std::fs::write(plain.join("model.txt"), PLAIN.replace("\"/p", &format!("\"{}", plain.display()))).unwrap();
            std::fs::write(plain.join("output.txt"), OK).unwrap();
            std::fs::copy(&gradlew, plain.join("gradlew")).unwrap();
            ide_workspace::workspace::Workspace::save(&window, "ws", vec![root.clone(), plain], true).unwrap();
        }

        let problems: Arc<Mutex<BTreeMap<String, Vec<String>>>> = Arc::default();
        let exits: Arc<Mutex<usize>> = Arc::default();
        let (shown, ended, project) = (problems.clone(), exits.clone(), root.clone());
        let sink = Arc::new(move |event: IdeEvent| match event {
            IdeEvent::Diagnostics { path, source, items } if source == "build" => {
                let path = path.to_path_buf();
                let file = path.strip_prefix(&project).unwrap_or(&path).to_string_lossy().into_owned();
                let items: Vec<String> = items
                    .iter()
                    .map(|d| format!("{}: {}", d.range.start.line + 1, d.message.lines().next().unwrap_or_default()))
                    .collect();
                let mut shown = shown.lock().unwrap();
                if items.is_empty() {
                    shown.remove(&file);
                } else {
                    shown.insert(file, items);
                }
            }
            IdeEvent::RunExited { .. } => *ended.lock().unwrap() += 1,
            _ => {}
        });
        let host = Host::new(HostConfig {
            sink_for: Box::new(move |_| sink.clone()),
            ..common::host_config(&base.join("ide"))
        });
        let host = Arc::new(host);
        host.trust.decide(&window, true, false).unwrap();
        ops::project::open(&host, WINDOW, &window).await.unwrap();
        let project = Project { host, root, problems, exits, _tmp: tmp };
        project.sync().await;
        project
    }

    async fn sync(&self) {
        let (request, channel) = (RequestId(1), ops::Channel::new(|_| {}));
        let tool = ide_build::BuildTool::Gradle;
        let model =
            ops::build::build_sync(&self.host, WINDOW, tool, request, false, vec![], None, channel, false, false)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(model.gradle[0].sync_error, None);
    }

    fn prints(&self, log: &str) {
        std::fs::write(self.root.join("output.txt"), log.replace("/p/", &format!("{}/", self.root.display()))).unwrap();
    }

    fn problems(&self) -> Vec<(String, Vec<String>)> {
        self.problems.lock().unwrap().clone().into_iter().collect()
    }

    /// ▶ on a Gradle configuration.
    async fn run(&self, id: &str) {
        let before = *self.exits.lock().unwrap();
        let config = ide_run::RunConfig {
            id: id.into(),
            name: id.into(),
            kind: "gradle".into(),
            command: self.root.join("gradlew").to_string_lossy().into_owned(),
            args: vec!["assembleDebug".into()],
            cwd: Some(self.root.clone().into()),
            env: Default::default(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        };
        ops::run::run_start(&self.host, WINDOW, config, ops::Channel::new(|_| {}), None).await.unwrap();
        for _ in 0..200 {
            if *self.exits.lock().unwrap() > before {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the run did not end");
    }

    /// Build › Build Artifacts (`assemble`).
    async fn build(&self) -> ide_build::compile::BuildResult {
        let (request, channel) = (RequestId(2), ops::Channel::new(|_| {}));
        ops::build::build_run(&self.host, WINDOW, BuildKind::Artifacts, None, None, false, request, vec![], channel)
            .await
            .unwrap()
    }
}

const ANDROID: &str = include_str!("../../../ide-build/testdata/android/agp-8.13.txt");
const MANIFEST: &str = include_str!("../../../ide-build/testdata/android/build-output/manifest-attr.txt");
const R8: &str = include_str!("../../../ide-build/testdata/android/build-output/r8-missing2.txt");
const JAVA: &str = include_str!("../../../ide-build/testdata/android/build-output/agp9-java.txt");
const PLAIN: &str = r#"@openidea-model	{"path":":","dir":"/p","buildDir":"/p/build"}"#;
const OK: &str = "BUILD SUCCESSFUL in 4s\n";

fn manifest_problems() -> Vec<(String, Vec<String>)> {
    let text =
        |line: u32, what: &str, at: &str| format!("{line}: Attribute application@{what} from AndroidManifest.xml:{at}");
    vec![(
        "app/src/main/AndroidManifest.xml".into(),
        vec![text(5, "allowBackup value=(true)", "5:9-35"), text(6, "label value=(@string/app_name)", "6:9-41")],
    )]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_gradle_run_reports_android_errors_and_the_next_build_replaces_them() {
    let p = Project::open(ANDROID).await;
    p.prints(MANIFEST);
    p.run("gradle:a").await;
    assert_eq!(p.problems(), manifest_problems());
    // Another configuration of the same build: what the first one reported is gone.
    p.prints(R8);
    p.run("gradle:b").await;
    let missing = "1: Missing class com.gone.Gone (referenced from: int com.uses.Uses.n())";
    assert_eq!(p.problems(), [("app/build.gradle.kts".to_owned(), vec![missing.to_owned()])]);
    p.prints(OK);
    p.run("gradle:a").await;
    assert_eq!(p.problems(), []);
    p.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runs_and_the_build_window_replace_each_others_android_problems() {
    let p = Project::open(ANDROID).await;
    p.prints(R8);
    let result = p.build().await;
    assert!(!result.success);
    // The Build window names the script; it doesn't claim a line.
    assert!(result.errors == 1 && result.messages[0].range.is_none(), "{:?}", result.messages);
    assert_eq!(p.problems().len(), 1);
    p.prints(MANIFEST);
    p.run("gradle:a").await;
    assert_eq!(p.problems(), manifest_problems());
    p.prints(OK);
    assert!(p.build().await.success);
    assert_eq!(p.problems(), []);
    p.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_gradle_run_without_android_modules_reports_nothing_as_before() {
    let p = Project::open(PLAIN).await;
    p.prints(JAVA);
    p.run("gradle:a").await;
    assert_eq!(p.problems(), []);
    p.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn problems_go_when_the_project_is_no_longer_android() {
    for build_window in [false, true] {
        let p = Project::open(ANDROID).await;
        p.prints(MANIFEST);
        p.run("gradle:a").await;
        assert_eq!(p.problems(), manifest_problems());
        std::fs::write(p.root.join("model.txt"), PLAIN.replace("\"/p", &format!("\"{}", p.root.display()))).unwrap();
        p.sync().await;
        p.prints(OK);
        if build_window {
            p.build().await;
        } else {
            p.run("gradle:a").await;
        }
        assert_eq!(p.problems(), []);
        p.host.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn building_another_workspace_member_keeps_the_android_problems() {
    let p = Project::open_with(ANDROID, true).await;
    p.prints(MANIFEST);
    p.run("gradle:a").await;
    assert_eq!(p.problems(), manifest_problems());
    let (request, channel) = (RequestId(3), ops::Channel::new(|_| {}));
    let plain = p.root.with_file_name("plain");
    let built = ops::build::build_run(
        &p.host,
        WINDOW,
        BuildKind::Artifacts,
        Some(plain),
        None,
        false,
        request,
        vec![],
        channel,
    )
    .await;
    assert!(built.unwrap().success);
    assert_eq!(p.problems(), manifest_problems());
    p.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn errors_on_stdout_after_build_failed_on_stderr_are_reported() {
    let p = Project::open(ANDROID).await;
    p.prints(include_str!("../../../ide-build/testdata/android/build-output/streams-failed.err.txt"));
    let stdout = include_str!("../../../ide-build/testdata/android/build-output/streams-failed.out.txt");
    std::fs::write(p.root.join("stdout.txt"), stdout.replace("/p/", &format!("{}/", p.root.display()))).unwrap();
    p.run("gradle:a").await;
    let files = || p.problems().into_iter().map(|(file, items)| (file, items.len())).collect::<Vec<_>>();
    let expected = [
        ("app/src/main/kotlin/com/example/notes/Db.kt".to_owned(), 2),
        ("core/src/test/java/com/example/core/Legacy.java".to_owned(), 1),
    ];
    assert_eq!(files(), expected);
    p.build().await;
    assert_eq!(files(), expected);
    p.host.shutdown().await;
}
