//! Saved Kotlin -> isolated Maven output -> marked JDT libraries.

use ide_build::kotlin_bridge::{self, Outcome, ProjectLibraries};
use ide_core::event::NotifyLevel;
use ide_core::{
    CancellationToken, Diagnostic, IdeError, IdeEvent, IdeResult, Pos, Range, Severity, SharedSink, TaskId,
};
use ide_lsp::LspManager;
use ide_workspace::SettingsStore;
use ide_workspace::documents::DocumentObserver;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio::sync::Notify;

const DELAY: Duration = Duration::from_millis(750);
const SOURCE: &str = "kotlin-bridge";
const COMMAND: &str = "openidea.kotlin.replace";
/// How long a snapshot waits for jdtls to import the project, before it is sent regardless.
const IMPORT_WAIT: Duration = Duration::from_secs(30 * 60);
/// The pauses before a snapshot jdtls did not take is sent again.
const RETRY_DELAYS: [Duration; 3] = [Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(45)];

#[derive(Default)]
struct Revision {
    generation: u64,
    cancel: CancellationToken,
}

impl Revision {
    fn change(&mut self) {
        self.cancel.cancel();
        self.generation += 1;
        self.cancel = CancellationToken::new();
    }
    fn current(&self, generation: u64) -> bool {
        self.generation == generation && !self.cancel.is_cancelled()
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct MavenOptions {
    offline: bool,
    profiles: Vec<String>,
}

pub(crate) struct KotlinBridge {
    root: PathBuf,
    cache: PathBuf,
    bundle: Option<PathBuf>,
    settings: Arc<SettingsStore>,
    lsp: Arc<LspManager>,
    sink: SharedSink,
    trusted: Arc<AtomicBool>,
    lifetime: CancellationToken,
    revision: Mutex<Revision>,
    changed: Notify,
    options: Mutex<MavenOptions>,
    worker: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl KotlinBridge {
    pub(crate) fn new(
        root: PathBuf,
        cache: PathBuf,
        data: &Path,
        settings: Arc<SettingsStore>,
        lsp: Arc<LspManager>,
        sink: SharedSink,
        trusted: Arc<AtomicBool>,
    ) -> Arc<Self> {
        let options = std::fs::read(cache.join("kotlin-bridge-options.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Arc::new(Self {
            root,
            cache,
            bundle: ide_sdk::java::kotlin_bridge_bundle(data),
            settings,
            lsp,
            sink,
            trusted,
            lifetime: CancellationToken::new(),
            revision: Mutex::new(Revision::default()),
            changed: Notify::new(),
            options: Mutex::new(options),
            worker: Mutex::new(None),
        })
    }

    pub(crate) fn start(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let bridge = self.clone();
        *self.worker.lock() = Some(runtime.spawn(async move { bridge.run().await }));
        self.schedule();
    }

    pub(crate) fn configure_maven(&self, offline: bool, profiles: Vec<String>) {
        let options = MavenOptions { offline, profiles };
        if let Ok(bytes) = serde_json::to_vec(&options) {
            let _ = std::fs::create_dir_all(&self.cache);
            let _ = std::fs::write(self.cache.join("kotlin-bridge-options.json"), bytes);
        }
        *self.options.lock() = options;
        self.schedule();
    }

    pub(crate) async fn shutdown(&self) {
        self.stop();
        let worker = self.worker.lock().take();
        if let Some(worker) = worker {
            let _ = worker.await;
        }
    }

    pub(crate) fn schedule(&self) {
        if self.lifetime.is_cancelled() {
            return;
        }
        self.revision.lock().change();
        self.changed.notify_one();
    }

    pub(crate) fn files_changed<'a>(&self, mut paths: impl Iterator<Item = &'a PathBuf>) {
        let settings = self.settings.effective();
        // Compiled once per batch: a checkout reports thousands of paths.
        let excludes = std::cell::OnceCell::new();
        let excluded = |relative: &Path| {
            excludes.get_or_init(|| ide_vfs::ExcludeMatcher::new(&settings.exclude_globs())).is_excluded(relative)
        };
        if paths.any(|path| relevant_change(&self.root, path, &excluded)) {
            self.schedule();
        }
    }

    pub(crate) fn stop(&self) {
        self.lifetime.cancel();
        self.revision.lock().cancel.cancel();
    }

    /// Hands `projects` to jdtls once it imported the project, again after a pause when it
    /// timed out, refused or went away. A jdtls that was stopped is not started again.
    async fn replace(&self, projects: &[ProjectLibraries], cancel: &CancellationToken) -> IdeResult<()> {
        let deadline = tokio::time::Instant::now() + IMPORT_WAIT;
        let mut delays = RETRY_DELAYS.iter();
        loop {
            let Err(error) = self.try_replace(projects, deadline, cancel).await else { return Ok(()) };
            let Some(delay) = delays.next() else { return Err(error) };
            if cancel.is_cancelled() || self.lsp.jdtls_stopped(&self.root) {
                return Err(error);
            }
            tracing::info!("Kotlin libraries: {error}; trying again in {} s", delay.as_secs());
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(IdeError::cancelled()),
                _ = tokio::time::sleep(*delay) => {}
            }
            if self.lsp.jdtls_stopped(&self.root) {
                return Err(error);
            }
        }
    }

    /// [`replace`](Self::replace), with a background task while it waits for the import.
    async fn publish(&self, projects: &[ProjectLibraries], cancel: &CancellationToken) -> IdeResult<()> {
        let _waiting = (!self.lsp.jdtls_imported(&self.root)).then(|| {
            let task = BuildTask::start(self.sink.clone(), cancel);
            task.emit(Some("Waiting for jdtls to import the project".into()), None, false);
            task
        });
        self.replace(projects, cancel).await
    }

    async fn try_replace(
        &self,
        projects: &[ProjectLibraries],
        deadline: tokio::time::Instant,
        cancel: &CancellationToken,
    ) -> IdeResult<()> {
        let snapshot = serde_json::to_value(projects).map_err(|e| IdeError::internal(e.to_string()))?;
        self.lsp.wait_jdtls_imported(&self.root, deadline, cancel).await?;
        let response = self.lsp.jdtls_command_cancellable(&self.root, COMMAND, vec![snapshot], cancel).await?;
        if response.as_u64().is_none() {
            return Err(IdeError::unavailable("Kotlin bridge command did not acknowledge its library snapshot"));
        }
        Ok(())
    }

    async fn run(self: Arc<Self>) {
        let mut diagnostics = BTreeSet::new();
        let mut last_failure = String::new();
        let mut initialized = false;
        // Also retain directories from unacknowledged replacements: JDT may have applied them.
        let mut published = Vec::new();
        loop {
            tokio::select! {
                _ = self.lifetime.cancelled() => return,
                _ = self.changed.notified() => {},
            }
            let (generation, cancel) = {
                let state = self.revision.lock();
                (state.generation, state.cancel.clone())
            };
            if !self.trusted.load(Ordering::Acquire) {
                continue;
            }
            if !debounce(&cancel, &self.lifetime).await {
                continue;
            }
            let root = self.root.clone();
            let cache = self.cache.clone();
            let scope = crate::ops::build::workspace::Scope {
                others: crate::ops::build::workspace::open_parents(&root, &cache, self.settings.reader()),
                settings: self.settings.effective(),
                root,
                cache,
            };
            let workspace = tokio::task::spawn_blocking(move || {
                let model = crate::ops::build::load(&scope);
                let poms = kotlin_bridge::reactor_poms(&scope.root, &model).collect::<Vec<_>>();
                (model, poms)
            })
            .await;
            let Ok((mut model, poms)) = workspace else { continue };
            if !self.revision.lock().current(generation) {
                continue;
            }
            // The bridge only extends jdtls (`openidea.kotlin.replace`), which as a `fallback`
            // server is absent while java-analyzer or another server owns Java: staying silent
            // keeps that default setup free of a failure on a reactor POM (#11366).
            if !self.lsp.jdtls_serves(&self.root) {
                self.clear_diagnostics(&mut diagnostics);
                last_failure.clear();
                continue;
            }
            if poms.is_empty() {
                self.clear_diagnostics(&mut diagnostics);
                last_failure.clear();
                if self.cache.join("kotlin-bridge").exists()
                    && let Err(error) = self.replace(&[], &cancel).await
                {
                    if !cancel.is_cancelled() {
                        tracing::warn!("Kotlin library withdrawal: {error}");
                    }
                    continue;
                }
                for old in published.drain(..) {
                    remove_directory(old).await;
                }
                continue;
            }
            let fallback_pom = || poms.iter().find(|pom| pom.is_file()).map(PathBuf::as_path);
            if let Some(maven) = &mut model.maven {
                let options = self.options.lock();
                for module in &mut maven.projects {
                    if options.offline {
                        module.options.push("-o".into());
                    }
                    if !options.profiles.is_empty() {
                        module.options.push(format!("-P{}", options.profiles.join(",")));
                    }
                }
            }
            let Some(bundle) = self.bundle.clone() else {
                self.failure(
                    "Kotlin bridge bundle is unavailable".into(),
                    fallback_pom(),
                    &mut diagnostics,
                    &mut last_failure,
                );
                continue;
            };
            // Clear entries persisted by an earlier incarnation only before our first build.
            if !initialized {
                if let Err(error) = self.publish(&[], &cancel).await {
                    if !cancel.is_cancelled() {
                        self.failure(error.message, fallback_pom(), &mut diagnostics, &mut last_failure);
                    }
                    continue;
                }
                initialized = true;
            }
            let directory = self.cache.join(format!("kotlin-bridge/{}", uuid::Uuid::new_v4()));
            let staging = directory.clone();
            let root = self.root.clone();
            let token = cancel.clone();
            // The build runs Maven over the Kotlin modules, which can take a minute: it shows in
            // the status bar and can be stopped there (the next saved change builds again).
            let task = BuildTask::start(self.sink.clone(), &cancel);
            let progress = task.reporter();
            let result = tokio::task::spawn_blocking(move || {
                kotlin_bridge::build(&root, &model, &bundle, &staging, &token, &progress)
            })
            .await;
            drop(task);
            if !self.revision.lock().current(generation) || self.lifetime.is_cancelled() {
                remove_directory(directory).await;
                continue;
            }
            match result {
                Ok(Ok(Outcome { success: true, projects, .. })) => {
                    match self.publish(&projects, &cancel).await {
                        Ok(()) => {
                            for old in published.drain(..) {
                                remove_directory(old).await;
                            }
                            published.push(directory);
                            self.clear_diagnostics(&mut diagnostics);
                            last_failure.clear();
                        }
                        Err(error) => {
                            // Keep both snapshots until an acknowledged replacement.
                            published.push(directory);
                            if !cancel.is_cancelled() {
                                self.failure(error.message, fallback_pom(), &mut diagnostics, &mut last_failure);
                            }
                        }
                    }
                }
                other => {
                    let (text, notify, failed_pom) = match other {
                        Ok(Ok(outcome)) => {
                            let (text, notify) = failed_build(&outcome);
                            (text, notify, outcome.failed_pom)
                        }
                        Ok(Err(error)) => (error.message, true, None),
                        Err(error) => (error.to_string(), true, None),
                    };
                    let pom = failed_pom.as_deref().filter(|path| path.is_file()).or_else(fallback_pom);
                    self.report(text, notify, pom, &mut diagnostics, &mut last_failure);
                    remove_directory(directory).await;
                }
            }
        }
    }

    fn clear_diagnostics(&self, paths: &mut BTreeSet<PathBuf>) {
        for path in std::mem::take(paths) {
            self.sink.emit(IdeEvent::Diagnostics { path: path.into(), source: SOURCE.into(), items: Vec::new() });
        }
    }

    fn failure(&self, text: String, pom: Option<&Path>, paths: &mut BTreeSet<PathBuf>, previous: &mut String) {
        self.report(text, true, pom, paths, previous);
    }

    /// Publishes a failed build on its reactor POM when it exists. Without a POM,
    /// the deduplicated notification is the only place to report the failure.
    fn report(
        &self,
        text: String,
        notify: bool,
        pom: Option<&Path>,
        paths: &mut BTreeSet<PathBuf>,
        previous: &mut String,
    ) {
        let text = if text.is_empty() { "Kotlin compilation failed".to_owned() } else { text };
        let text = format!("{text}\nJava temporarily uses the last successfully compiled Kotlin API.");
        self.clear_diagnostics(paths);
        let pom = pom.filter(|path| path.is_file());
        if let Some(path) = pom {
            paths.insert(path.to_path_buf());
            self.sink.emit(IdeEvent::Diagnostics {
                path: path.into(),
                source: SOURCE.into(),
                items: vec![Diagnostic {
                    range: Range { start: Pos { line: 0, col: 0 }, end: Pos { line: 0, col: 0 } },
                    severity: Severity::Error,
                    message: text.clone(),
                    source: Some(SOURCE.into()),
                    server: Some(SOURCE.into()),
                    code: None,
                    unnecessary: false,
                    deprecated: false,
                }],
            });
        }
        if (notify || pom.is_none()) && previous != &text {
            self.sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Error,
                title: "Kotlin editor compilation failed".into(),
                body: Some(text.clone()),
            });
            *previous = text;
        }
    }
}

/// The status bar's background task for one bridge build; ends when dropped.
struct BuildTask {
    id: TaskId,
    sink: SharedSink,
    _cancel: ide_core::task::CancelHandle,
}

impl BuildTask {
    const TITLE: &str = "Compiling Kotlin for Java";

    fn start(sink: SharedSink, cancel: &CancellationToken) -> Self {
        let id = TaskId::next();
        let cancel = cancel.clone();
        let handle = ide_core::task::on_cancel(id, move || cancel.cancel());
        let task = Self { id, sink, _cancel: handle };
        task.emit(None, None, false);
        task
    }

    fn emit(&self, message: Option<String>, fraction: Option<f32>, done: bool) {
        self.sink.emit(IdeEvent::Task {
            id: self.id,
            title: Self::TITLE.into(),
            message,
            fraction,
            done,
            cancellable: !done,
        });
    }

    /// Forwards Maven's progress to the task.
    fn reporter(&self) -> impl Fn(&str, Option<f32>) + Send + Sync + 'static {
        let (id, sink) = (self.id, self.sink.clone());
        move |message: &str, fraction| {
            sink.emit(IdeEvent::Task {
                id,
                title: Self::TITLE.into(),
                message: Some(message.to_owned()),
                fraction,
                done: false,
                cancellable: true,
            })
        }
    }
}

impl Drop for BuildTask {
    fn drop(&mut self) {
        self.emit(None, None, true);
    }
}

/// The error text of a failed bridge build, and whether to notify about it. Compiler errors
/// in the user's own Kotlin already show in its editor and stay in Problems; only a build
/// that failed without one (Maven itself, a missing plugin) is worth a notification.
fn failed_build(outcome: &Outcome) -> (String, bool) {
    let errors: Vec<_> = outcome.messages.iter().filter(|m| m.severity == Severity::Error).collect();
    let text = errors.iter().map(|m| m.text.as_str()).collect::<Vec<_>>().join("\n");
    (text, !errors.iter().any(|m| m.path.is_some()))
}

fn relevant_change(root: &Path, path: &Path, excluded: &dyn Fn(&Path) -> bool) -> bool {
    let input = path.extension().is_some_and(|e| e == "kt")
        || path.file_name().is_some_and(|n| n == "pom.xml" || n == "mvnw" || n == "mvnw.cmd")
        || path.components().any(|c| c.as_os_str() == ".mvn");
    let Ok(relative) = path.strip_prefix(root) else {
        // Content roots outside the project only contribute Kotlin sources.
        return path.extension().is_some_and(|e| e == "kt");
    };
    // Build outputs and generated sources (e.g. KSP's `.kt` under target/) never trigger,
    // so a build cannot schedule itself.
    if relative.components().any(|c| {
        matches!(
            c.as_os_str().to_str(),
            Some("target" | "build" | "out" | "bin" | ".git" | "node_modules" | ".openidea")
        )
    }) || excluded(relative)
    {
        return false;
    }
    if input {
        return true;
    }
    if path.extension().is_some() {
        return false;
    }
    // Works for deleted directories too; the module POM remains on disk.
    path.ancestors().take_while(|ancestor| ancestor.starts_with(root)).any(|ancestor| {
        ancestor.file_name().is_some_and(|name| name == "src")
            && ancestor.parent().is_some_and(|module| module.join("pom.xml").is_file())
    })
}

async fn debounce(cancel: &CancellationToken, lifetime: &CancellationToken) -> bool {
    tokio::select! {
        _ = lifetime.cancelled() => false,
        _ = cancel.cancelled() => false,
        _ = tokio::time::sleep(DELAY) => true,
    }
}

async fn remove_directory(path: PathBuf) {
    let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(path)).await;
}

impl DocumentObserver for KotlinBridge {
    fn saved(&self, _doc: ide_core::DocId, path: &Path, _text: &str, _bytes: &[u8]) {
        self.files_changed(std::iter::once(&path.to_path_buf()));
    }
}

#[cfg(all(test, unix))]
mod replace_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_shows_as_a_cancellable_background_task() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink: SharedSink = Arc::new({
            let events = events.clone();
            move |e: IdeEvent| events.lock().push(e)
        });
        let cancel = CancellationToken::new();
        let task = BuildTask::start(sink, &cancel);
        let progress = task.reporter();
        progress("Building app 1.0 [2/3]", Some(0.5));
        assert!(ide_core::task::cancel(task.id), "the status bar can stop it");
        assert!(cancel.is_cancelled());
        drop(task);
        let seen: Vec<_> = events
            .lock()
            .iter()
            .map(|e| match e {
                IdeEvent::Task { title, message, fraction, done, cancellable, .. } => {
                    assert_eq!(title, "Compiling Kotlin for Java");
                    (message.clone(), *fraction, *done, *cancellable)
                }
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            seen,
            [
                (None, None, false, true),
                (Some("Building app 1.0 [2/3]".into()), Some(0.5), false, true),
                (None, None, true, false),
            ]
        );
    }

    fn relevant_change(root: &Path, path: &Path, settings: &ide_core::settings::Settings) -> bool {
        let excludes = ide_vfs::ExcludeMatcher::new(&settings.exclude_globs());
        super::relevant_change(root, path, &|relative| excludes.is_excluded(relative))
    }

    #[test]
    fn inputs_trigger_unless_excluded() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("module")).unwrap();
        std::fs::write(root.join("module/pom.xml"), "").unwrap();
        let mut settings = ide_core::settings::Settings::default();
        settings.project_structure.excluded.push("module/src/gen".into());
        let cases = [
            ("module/src/main/kotlin/A.kt", true),
            ("module/src/main/kotlin/A.KT", false),
            ("module/src/main/java/A.java", false),
            ("module/pom.xml", true),
            ("mvnw", true),
            (".mvn/wrapper/maven-wrapper.properties", true),
            ("module/src/main/kotlin/pkg", true),
            ("module/src/gen/B.kt", false),
            ("module/src/gen/pom.xml", false),
            ("module/src/gen/pkg", false),
            ("node_modules/lib/A.kt", false),
        ];
        for (path, expected) in cases {
            assert_eq!(relevant_change(root, &root.join(path), &settings), expected, "{path}");
        }
        let elsewhere = root.parent().unwrap().join("elsewhere");
        assert!(relevant_change(root, &elsewhere.join("A.kt"), &settings));
        assert!(!relevant_change(root, &elsewhere.join("pom.xml"), &settings));
    }

    #[test]
    fn target_package_directory_does_not_trigger() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pom.xml"), "").unwrap();
        assert!(!relevant_change(dir.path(), &dir.path().join("target/classes/probe"), &Default::default()));
        let generated = dir.path().join("target/generated-sources/ksp/main/kotlin/Gen.kt");
        assert!(!relevant_change(dir.path(), &generated, &Default::default()));
        assert!(relevant_change(dir.path(), &dir.path().join("src/main/kotlin/A.kt"), &Default::default()));
    }

    #[test]
    fn deleted_source_package_triggers_unless_excluded() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("module")).unwrap();
        std::fs::write(dir.path().join("module/pom.xml"), "").unwrap();
        let path = dir.path().join("module/src/main/kotlin/pkg");
        let mut settings = ide_core::settings::Settings::default();
        assert!(relevant_change(dir.path(), &path, &settings));
        settings.project_structure.excluded.push("module/src/main/kotlin".into());
        assert!(!relevant_change(dir.path(), &path, &settings));
        assert!(!relevant_change(dir.path(), &dir.path().join("module/src/build/pkg"), &Default::default()));
    }

    #[test]
    fn source_errors_stay_out_of_notifications() {
        let message = |text: &str, path: Option<&str>| ide_build::compile::BuildMessage {
            severity: Severity::Error,
            text: text.into(),
            path: path.map(|p| PathBuf::from(p).into()),
            range: None,
            code: None,
        };
        let outcome = |messages| Outcome { projects: Vec::new(), messages, success: false, failed_pom: None };
        let (text, notify) = failed_build(&outcome(vec![message("No value passed", Some("/p/src/A.kt"))]));
        assert_eq!((text.as_str(), notify), ("No value passed", false));
        let (text, notify) = failed_build(&outcome(vec![message("Plugin not found", None)]));
        assert_eq!((text.as_str(), notify), ("Plugin not found", true));
        assert!(failed_build(&outcome(Vec::new())).1);
    }

    #[test]
    fn bridge_failures_do_not_publish_diagnostics_on_a_missing_root_pom() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let pom = root.join("pom.xml");
        std::fs::create_dir_all(root.join("JavaSource")).unwrap();
        std::fs::write(root.join("JavaSource/pom.xml"), "<project/>").unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink: SharedSink = Arc::new({
            let events = events.clone();
            move |e: IdeEvent| events.lock().push(e)
        });
        let lsp =
            LspManager::new(root.clone(), Arc::new(ide_language::LanguageRegistry::load(None).unwrap()), sink.clone());
        let bridge = KotlinBridge::new(
            root,
            dir.path().join("cache"),
            &dir.path().join("data"),
            Arc::new(SettingsStore::load(&dir.path().join("config"), None)),
            lsp,
            sink,
            Arc::new(AtomicBool::new(true)),
        );
        let mut paths = BTreeSet::new();
        let mut previous = String::new();
        for _ in 0..2 {
            bridge.failure("jdtls is unavailable".into(), None, &mut paths, &mut previous);
        }
        assert!(paths.is_empty());
        let shown = std::mem::take(&mut *events.lock());
        assert!(matches!(
            shown.as_slice(),
            [IdeEvent::Notify { level: NotifyLevel::Error, body: Some(body), .. }]
                if body.starts_with("jdtls is unavailable")
        ));

        std::fs::write(&pom, "<project/>").unwrap();
        bridge.report("Source error".into(), false, Some(&pom), &mut paths, &mut previous);
        assert_eq!(paths, BTreeSet::from([pom.clone()]));
        let shown = std::mem::take(&mut *events.lock());
        assert!(matches!(
            shown.as_slice(),
            [IdeEvent::Diagnostics { source, items, .. }] if source == SOURCE && items.len() == 1
        ));

        std::fs::remove_file(&pom).unwrap();
        bridge.report("Source error".into(), false, Some(&pom), &mut paths, &mut previous);
        assert!(paths.is_empty());
        let shown = std::mem::take(&mut *events.lock());
        assert!(matches!(
            shown.as_slice(),
            [IdeEvent::Diagnostics { source, items, .. }, IdeEvent::Notify { body: Some(body), .. }]
                if source == SOURCE && items.is_empty() && body.starts_with("Source error")
        ));
    }

    #[test]
    fn extensionless_root_file_does_not_trigger() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pom.xml"), "").unwrap();
        assert!(!relevant_change(dir.path(), &dir.path().join("LICENSE"), &Default::default()));
    }

    #[tokio::test(start_paused = true)]
    async fn burst_saves_cancel_the_pending_debounce() {
        let mut state = Revision::default();
        state.change();
        let token = state.cancel.clone();
        let lifetime = CancellationToken::new();
        let pending_lifetime = lifetime.clone();
        let waiting = tokio::spawn(async move { debounce(&token, &pending_lifetime).await });
        tokio::task::yield_now().await;
        tokio::time::advance(DELAY - Duration::from_millis(1)).await;
        assert!(!waiting.is_finished());
        for _ in 0..20 {
            state.change();
        }
        assert!(!waiting.await.unwrap());
        let current = state.generation;
        assert!(debounce(&state.cancel, &lifetime).await);
        assert!(state.current(current));
        lifetime.cancel();
        assert!(!debounce(&state.cancel, &lifetime).await);
    }

    #[test]
    fn superseded_and_cancelled_builds_cannot_publish() {
        let mut state = Revision::default();
        state.change();
        let first = state.generation;
        let token = state.cancel.clone();
        state.change();
        assert!(token.is_cancelled());
        assert!(!state.current(first));
        assert!(state.current(state.generation));
        state.cancel.cancel();
        assert!(!state.current(state.generation));
    }
}
