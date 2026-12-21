//! The bridge against an in-memory jdtls that is still importing, refuses a snapshot or goes
//! away (#7726). Maven is a fake `mvnw` that reports a build without modules.

use super::*;
use ide_jsonrpc::{Handler, Peer};
use ide_language::{LanguageRegistry, LanguageServerConfig};
use ide_lsp::{LaunchError, Launcher};
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::AtomicUsize;
use std::time::Instant;

/// Longer than the time a command may take once it was sent.
const LONG_IMPORT: Duration = Duration::from_secs(300);
const PAST_RETRY: Duration = Duration::from_secs(60);

#[derive(Default)]
struct Jdtls {
    launches: AtomicUsize,
    /// Whether each snapshot arrived after the running instance's `ServiceReady`.
    replaces: Mutex<Vec<bool>>,
    /// The snapshots refused from now on, by their position among all.
    refused: Mutex<Vec<usize>>,
    /// Requests are not answered while set.
    stuck: AtomicBool,
    importing: AtomicBool,
    ready: AtomicBool,
    peer: Mutex<Option<Peer>>,
}

impl Jdtls {
    fn finish_import(&self) {
        self.ready.store(true, Ordering::SeqCst);
        let peer = self.peer.lock().clone().unwrap();
        peer.notify("language/status", json!({ "type": "ServiceReady", "message": "ServiceReady" })).unwrap();
    }

    fn replaces(&self) -> Vec<bool> {
        self.replaces.lock().clone()
    }
}

struct Server(Arc<Jdtls>);

impl Handler for Server {
    fn on_notification(&self, method: &str, _: Value) {
        if method == "initialized" && !self.0.importing.load(Ordering::SeqCst) {
            self.0.finish_import();
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        match method {
            "initialize" => Ok(json!({ "capabilities": {} })),
            "workspace/executeCommand" if params["command"] == COMMAND => {
                let position = {
                    let mut replaces = self.0.replaces.lock();
                    replaces.push(self.0.ready.load(Ordering::SeqCst));
                    replaces.len() - 1
                };
                while self.0.stuck.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                if self.0.refused.lock().contains(&position) {
                    return Err((-32603, "Workspace is locked".into()));
                }
                Ok(json!(0))
            }
            _ => Ok(Value::Null),
        }
    }
}

struct Launch(Arc<Jdtls>);

impl Launcher for Launch {
    fn launch(
        &self,
        config: &LanguageServerConfig,
        _: &Path,
        handler: Arc<dyn Handler>,
        _: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<Peer, LaunchError> {
        if config.name != "jdtls" {
            return Err(LaunchError::Missing);
        }
        self.0.launches.fetch_add(1, Ordering::SeqCst);
        self.0.ready.store(false, Ordering::SeqCst);
        let (client, server) = tokio::io::duplex(1 << 20);
        let (r, w) = tokio::io::split(server);
        *self.0.peer.lock() = Some(Peer::connect(r, w, Arc::new(Server(self.0.clone()))));
        let (r, w) = tokio::io::split(client);
        Ok(Peer::connect(r, w, handler))
    }
}

/// A background task's message (`None` when it starts or ends) and whether it is done.
type TaskUpdate = (Option<String>, bool);

struct Fixture {
    _tmp: tempfile::TempDir,
    jdtls: Arc<Jdtls>,
    lsp: Arc<LspManager>,
    bridge: Arc<KotlinBridge>,
    tasks: Arc<Mutex<Vec<TaskUpdate>>>,
    failures: Arc<Mutex<Vec<String>>>,
    diagnostics: Arc<Mutex<Vec<(PathBuf, bool)>>>,
}

fn start(importing: bool, refused: &[usize]) -> Fixture {
    start_in(importing, refused, "")
}

/// The same workspace with the default Java order: java-analyzer serves Java (no launcher
/// implements it here), so jdtls is hidden by the `fallback` rule. Maven still answers.
fn start_without_jdtls() -> Fixture {
    let f = start_in(false, &[], "");
    f.lsp.set_servers_hook(Box::new(|language, servers| {
        servers.iter().filter(|s| language.as_str() != "java" || s.name != "jdtls").cloned().collect()
    }));
    f
}

fn start_in(importing: bool, refused: &[usize], linked: &str) -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let root = base.join("p");
    let reactor = root.join(linked);
    let kotlin = if linked.is_empty() {
        reactor.clone()
    } else {
        std::fs::create_dir_all(reactor.join("app")).unwrap();
        std::fs::write(
            reactor.join("pom.xml"),
            "<project><groupId>g</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>app</module></modules></project>",
        )
        .unwrap();
        reactor.join("app")
    };
    std::fs::create_dir_all(kotlin.join("src/main/kotlin")).unwrap();
    std::fs::write(
        kotlin.join("pom.xml"),
        "<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version></project>",
    )
    .unwrap();
    std::fs::write(kotlin.join("src/main/kotlin/K.kt"), "class K\n").unwrap();
    std::fs::write(
        reactor.join("mvnw"),
        "#!/bin/sh\nfor a; do case \"$a\" in -Dopenidea.kotlin.staging=*) echo '[]' > \"$(dirname \"${a#*=}\")/modules.json\";; esac; done\n",
    )
    .unwrap();
    std::fs::set_permissions(reactor.join("mvnw"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let jdtls = Arc::new(Jdtls::default());
    jdtls.importing.store(importing, Ordering::SeqCst);
    *jdtls.refused.lock() = refused.to_vec();
    let tasks: Arc<Mutex<Vec<_>>> = Arc::default();
    let failures: Arc<Mutex<Vec<String>>> = Arc::default();
    let diagnostics: Arc<Mutex<Vec<_>>> = Arc::default();
    let sink: SharedSink = Arc::new({
        let (tasks, failures, diagnostics) = (tasks.clone(), failures.clone(), diagnostics.clone());
        move |e: IdeEvent| match e {
            IdeEvent::Task { title, message, done, .. } if title == BuildTask::TITLE => {
                tasks.lock().push((message, done))
            }
            IdeEvent::Notify { body, .. } => failures.lock().push(body.unwrap_or_default()),
            IdeEvent::Diagnostics { path, source, items } if source == SOURCE => {
                diagnostics.lock().push((path.into(), !items.is_empty()));
            }
            _ => {}
        }
    });
    let languages = Arc::new(LanguageRegistry::load(None).unwrap());
    let lsp = LspManager::with_launcher(root.clone(), languages, sink.clone(), Arc::new(Launch(jdtls.clone())));
    // The bridge extends jdtls: Java served by jdtls, as when it is chosen over java-analyzer.
    lsp.set_servers_hook(Box::new(|language, servers| {
        servers
            .iter()
            .filter(|s| language.as_str() != "java" || s.name == "jdtls")
            .cloned()
            .map(|mut s| {
                if s.name == "jdtls" {
                    s.fallback = false;
                }
                s
            })
            .collect()
    }));
    let settings = SettingsStore::load(&base.join("config"), Some(&root));
    if !linked.is_empty() {
        settings
            .set(
                ide_workspace::settings::SettingsScope::Project,
                "languages.java.maven.linkedProjects",
                json!([format!("{linked}/pom.xml")]),
            )
            .unwrap();
    }
    let bridge = KotlinBridge::new(
        root,
        base.join("cache"),
        &base.join("data"),
        Arc::new(settings),
        lsp.clone(),
        sink,
        Arc::new(AtomicBool::new(true)),
    );
    bridge.start(&tokio::runtime::Handle::current());
    Fixture { _tmp: tmp, jdtls, lsp, bridge, tasks, failures, diagnostics }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.jdtls.stuck.store(false, Ordering::SeqCst);
    }
}

impl Fixture {
    /// The bridge asked for jdtls and it was told `initialized`.
    async fn until_running(&self) {
        until("jdtls to run", || self.lsp.servers().iter().any(|s| s.name == "jdtls" && is_up(s.status))).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    async fn until_published(&self, replaces: usize) {
        until("the libraries to be published", || self.jdtls.replaces().len() == replaces).await;
        until("the task to end", || self.tasks.lock().last().is_some_and(|(_, done)| *done)).await;
    }

    fn jdtls_id(&self) -> ide_core::ServerId {
        self.lsp.servers().iter().find(|s| s.name == "jdtls").unwrap().id
    }
}

fn is_up(status: ide_core::event::ServerStatus) -> bool {
    matches!(status, ide_core::event::ServerStatus::Ready | ide_core::event::ServerStatus::Busy)
}

async fn until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Moves every timer on by `time` and lets what it wakes run.
async fn skip(time: Duration) {
    tokio::time::pause();
    tokio::time::advance(time).await;
    tokio::time::resume();
    tokio::time::sleep(Duration::from_millis(200)).await;
}

#[tokio::test]
async fn a_snapshot_waits_for_an_import_longer_than_the_command_timeout() {
    let f = start(true, &[]);
    f.until_running().await;
    skip(LONG_IMPORT).await;
    assert_eq!((f.jdtls.replaces(), f.failures.lock().clone()), (vec![], vec![]));
    let waiting = f.tasks.lock().last().cloned().unwrap();
    assert!(waiting.0.is_some_and(|m| m.contains("import")) && !waiting.1, "the wait shows in the status bar");
    f.jdtls.finish_import();
    f.until_published(2).await;
    assert_eq!(f.jdtls.replaces(), [true, true], "only after ServiceReady");
    assert!(f.failures.lock().is_empty());
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn refused_snapshots_are_sent_again() {
    // The first snapshot clears earlier libraries, the third publishes the built ones.
    let f = start(false, &[0, 2]);
    until("the first snapshot", || f.jdtls.replaces().len() == 1).await;
    skip(PAST_RETRY).await;
    until("the built snapshot", || f.jdtls.replaces().len() == 3).await;
    skip(PAST_RETRY).await;
    f.until_published(4).await;
    assert!(f.failures.lock().is_empty());
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn a_snapshot_that_times_out_is_sent_again() {
    let f = start(false, &[]);
    f.jdtls.stuck.store(true, Ordering::SeqCst);
    until("the first snapshot", || f.jdtls.replaces().len() == 1).await;
    skip(LONG_IMPORT).await;
    f.jdtls.stuck.store(false, Ordering::SeqCst);
    skip(PAST_RETRY).await;
    f.until_published(3).await;
    assert!(f.failures.lock().is_empty());
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn a_snapshot_refused_every_time_is_reported_once_and_dropped() {
    let f = start(false, &[0, 1, 2, 3, 4, 5, 6, 7]);
    for attempt in 1..=1 + RETRY_DELAYS.len() {
        until("the next attempt", || f.jdtls.replaces().len() == attempt).await;
        skip(PAST_RETRY).await;
    }
    until("the failure", || !f.failures.lock().is_empty()).await;
    skip(LONG_IMPORT).await;
    assert_eq!(f.jdtls.replaces().len(), 1 + RETRY_DELAYS.len());
    assert!(matches!(&f.failures.lock()[..], [text] if text.contains("Workspace is locked")));
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn linked_reactor_failure_is_visible_until_the_next_success() {
    let f = start_in(false, &[0, 1, 2, 3], "JavaSource");
    for attempt in 1..=1 + RETRY_DELAYS.len() {
        until("the next attempt", || f.jdtls.replaces().len() == attempt).await;
        skip(PAST_RETRY).await;
    }
    until("the build failure", || !f.failures.lock().is_empty()).await;
    let pom = f.bridge.root.join("JavaSource/pom.xml");
    assert_eq!(*f.diagnostics.lock(), [(pom.clone(), true)]);

    f.bridge.schedule();
    f.until_published(6).await;
    until("the diagnostic to clear after publishing", || f.diagnostics.lock().len() == 2).await;
    assert_eq!(*f.diagnostics.lock(), [(pom.clone(), true), (pom, false)]);
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn a_restart_during_the_import_waits_for_the_new_instance() {
    let f = start(true, &[]);
    f.until_running().await;
    f.lsp.restart(f.jdtls_id()).await.unwrap();
    skip(LONG_IMPORT).await;
    assert_eq!(f.jdtls.launches.load(Ordering::SeqCst), 2);
    f.jdtls.finish_import();
    f.until_published(2).await;
    assert_eq!(f.jdtls.replaces(), [true, true]);
    assert!(f.failures.lock().is_empty());
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn a_server_lost_during_the_import_is_waited_for_again() {
    let f = start(true, &[]);
    f.until_running().await;
    f.jdtls.peer.lock().take().unwrap().kill();
    until("the restart after the crash", || f.jdtls.launches.load(Ordering::SeqCst) == 2).await;
    f.until_running().await;
    f.jdtls.finish_import();
    skip(PAST_RETRY).await;
    f.until_published(2).await;
    assert_eq!(f.jdtls.replaces(), [true, true]);
    assert!(f.failures.lock().is_empty());
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn stopping_jdtls_ends_the_wait_and_does_not_start_it_again() {
    let f = start(true, &[]);
    f.until_running().await;
    f.lsp.stop(f.jdtls_id()).await.unwrap();
    until("the failure", || !f.failures.lock().is_empty()).await;
    skip(LONG_IMPORT).await;
    assert_eq!(f.jdtls.launches.load(Ordering::SeqCst), 1);
    assert!(f.jdtls.replaces().is_empty());
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn closing_the_project_ends_the_wait_at_once() {
    let f = start(true, &[]);
    f.until_running().await;
    let closing = Instant::now();
    f.bridge.shutdown().await;
    assert!(closing.elapsed() < Duration::from_secs(5), "{:?}", closing.elapsed());
    assert!(f.jdtls.replaces().is_empty());
    assert!(f.failures.lock().is_empty());
    assert!(f.tasks.lock().last().is_some_and(|(_, done)| *done), "the status bar task ends");
}

#[tokio::test]
async fn a_bridge_without_jdtls_serving_java_stays_silent() {
    let f = start_without_jdtls();
    f.bridge.schedule();
    // The gate skips the build entirely, so nothing ever appears; the same assertions
    // fail on main with the "no Java language server (jdtls) is configured" failure.
    skip(Duration::from_secs(2)).await;
    assert!(f.jdtls.replaces().is_empty(), "no snapshot may reach a jdtls that serves nothing");
    assert!(f.failures.lock().is_empty(), "no failure is reported: {:?}", f.failures.lock());
    assert!(f.diagnostics.lock().is_empty(), "no diagnostic lands on the POM: {:?}", f.diagnostics.lock());
    f.bridge.shutdown().await;
}

#[tokio::test]
async fn deleting_the_linked_pom_clears_the_diagnostic_when_withdrawal_is_refused() {
    let f = start_in(false, &[1, 2, 3, 4, 5, 6, 7, 8], "JavaSource");
    let attempts = 1 + RETRY_DELAYS.len();
    for attempt in 2..=1 + attempts {
        until("the next install attempt", || f.jdtls.replaces().len() == attempt).await;
        skip(PAST_RETRY).await;
    }
    let pom = f.bridge.root.join("JavaSource/pom.xml");
    until("the diagnostic to appear", || !f.diagnostics.lock().is_empty()).await;
    assert_eq!(*f.diagnostics.lock(), [(pom.clone(), true)]);

    std::fs::remove_file(&pom).unwrap();
    std::fs::remove_file(f.bridge.root.join("JavaSource/app/pom.xml")).unwrap();
    f.bridge.files_changed(std::iter::once(&pom));
    until("the first withdrawal attempt", || f.jdtls.replaces().len() == 2 + attempts).await;
    assert_eq!(*f.diagnostics.lock(), [(pom.clone(), true), (pom.clone(), false)]);
    skip(PAST_RETRY).await;
    for attempt in 3 + attempts..=1 + 2 * attempts {
        until("the next withdrawal attempt", || f.jdtls.replaces().len() == attempt).await;
        skip(PAST_RETRY).await;
    }
    f.bridge.shutdown().await;
    assert_eq!(*f.diagnostics.lock(), [(pom.clone(), true), (pom, false)]);
}
