use super::*;
use crate::HostConfig;
use crate::mcp::BackgroundProjects;
use crate::mcp::background::serving_root;
use crate::trust::TrustStore;
use ide_workspace::SettingsScope;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::sync::Weak;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// The app data of an OpenIDEA whose MCP server is on and serves trusted projects without a
/// window, with the trusted projects `inventory` and `billing`.
struct Computer {
    base: PathBuf,
    /// The settings and trust decisions as another process changes them.
    settings: SettingsStore,
    trust: TrustStore,
    /// Whether the server of another OpenIDEA runs.
    another: Arc<AtomicBool>,
    /// How long an app that closed has to start again.
    restart_time: Duration,
    check_every: Duration,
    /// How long the server stays once no client uses it.
    linger: Duration,
    /// Another process stops serving without a window just as a host is built.
    turned_off_during_build: bool,
    /// Processes that serve right now, and the most there were at once.
    serving: Arc<(AtomicUsize, AtomicUsize)>,
    _tmp: tempfile::TempDir,
}

/// One `openidea mcp serve`.
struct Process {
    caller: CancellationToken,
    stop: CancellationToken,
    progress: Arc<Mutex<Vec<Progress>>>,
    hosts: Arc<Mutex<Vec<Weak<Host>>>>,
    ended: tokio::task::JoinHandle<IdeResult<()>>,
}

/// Returns once `done` holds; no later than half a minute from now.
async fn wait_until(what: &str, done: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !done() {
        assert!(std::time::Instant::now() < deadline, "{what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

const CHECK_EVERY: Duration = Duration::from_millis(20);

/// Long enough for several checks.
const A_MOMENT: Duration = Duration::from_millis(300);

impl Computer {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        for dir in ["config", "data", "inventory", "billing"] {
            std::fs::create_dir_all(base.join(dir)).unwrap();
        }
        std::fs::write(base.join("inventory/stock.txt"), "forty crates\n").unwrap();
        let computer = Self {
            settings: SettingsStore::load(&base.join("config"), None),
            trust: TrustStore::load(&base.join("config"), &base.join("data")),
            another: Arc::default(),
            restart_time: Duration::ZERO,
            check_every: CHECK_EVERY,
            linger: Duration::ZERO,
            turned_off_during_build: false,
            serving: Arc::default(),
            base,
            _tmp: tmp,
        };
        computer.set("enabled", json!(true));
        computer.set("fixedPort", json!(false));
        computer.set("backgroundProjects", json!("trusted"));
        for name in ["inventory", "billing"] {
            computer.trust.decide(&computer.base.join(name), true, false).unwrap();
        }
        computer
    }

    fn set(&self, key: &str, value: Value) {
        self.settings.set(SettingsScope::Global, &format!("mcpServer.{key}"), value).unwrap();
    }

    fn discovery(&self) -> PathBuf {
        ide_mcp::discovery_path(&self.base.join("data"))
    }

    fn start(&self) -> Process {
        self.start_for(CancellationToken::new())
    }

    fn start_for(&self, caller: CancellationToken) -> Process {
        let (progress, hosts) = (Arc::<Mutex<Vec<_>>>::default(), Arc::<Mutex<Vec<_>>>::default());
        let stop = CancellationToken::new();
        let (another, reported, built) = (self.another.clone(), progress.clone(), hosts.clone());
        let turns = Turns {
            settings: SettingsStore::load(&self.base.join("config"), None),
            lock: self.base.join("data").join(LOCK_FILE),
            discovery: self.discovery(),
            another_serves: move || another.load(Ordering::Acquire),
            caller_gone: caller.clone(),
            stop: stop.clone(),
            report: move |now| reported.lock().push(now),
            check_every: self.check_every,
            restart_time: self.restart_time,
            linger: self.linger,
        };
        let turned_off = self.turned_off_during_build;
        let (base, serving) = (self.base.clone(), self.serving.clone());
        let build = move || {
            if turned_off {
                let settings = SettingsStore::load(&base.join("config"), None);
                settings.set(SettingsScope::Global, "mcpServer.backgroundProjects", json!("off")).unwrap();
            }
            let now = serving.0.fetch_add(1, Ordering::AcqRel) + 1;
            serving.1.fetch_max(now, Ordering::AcqRel);
            let ends = Ends(serving.clone());
            let config = HostConfig {
                // Lives as long as the host does.
                sink_for: Box::new(move |_| {
                    let _ = &ends;
                    Arc::new(ide_core::NullSink)
                }),
                ..HostConfig::for_test(&base)
            };
            let host = Arc::new(Host::new(config));
            built.lock().push(Arc::downgrade(&host));
            let plugins =
                Arc::new(PluginHost::new(base.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Default::default())?);
            // Its tool changes are what a client's event stream carries.
            host.set_plugin_host(&plugins);
            Ok((host, plugins))
        };
        let ended = tokio::spawn(async move { turns.serve(build).await });
        Process { caller, stop, progress, hosts, ended }
    }

    /// The text `search_text` finds in the project `name`, or the error, through the stdio bridge.
    async fn search(&self, name: &str) -> String {
        let request = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "search_text", "arguments": {"q": "crates"}}});
        let mut output = Vec::new();
        let input = format!("{request}\n");
        ide_mcp::stdio::bridge(&self.discovery(), &self.base.join(name), input.as_bytes(), &mut output).await.unwrap();
        String::from_utf8(output).unwrap()
    }
}

/// Counts a host out when it is dropped.
struct Ends(Arc<(AtomicUsize, AtomicUsize)>);

impl Drop for Ends {
    fn drop(&mut self) {
        self.0.0.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Process {
    /// Returns once it serves for the `turn`th time.
    async fn serves(&self, turn: usize) -> Arc<Host> {
        let served = || self.progress.lock().iter().filter(|now| matches!(now, Progress::Serving(_))).count();
        wait_until("it serves", || served() == turn).await;
        self.host()
    }

    fn host(&self) -> Arc<Host> {
        self.hosts.lock().last().and_then(Weak::upgrade).expect("it serves")
    }

    /// The error it ended with.
    async fn failure(self) -> String {
        let ended = tokio::time::timeout(Duration::from_secs(30), self.ended).await.expect("it ends");
        ended.unwrap().expect_err("it fails").message
    }

    /// Ends it as its caller does, and waits until nothing of it is left.
    async fn leave(self) {
        self.caller.cancel();
        self.end().await;
    }

    /// Waits until it has ended and nothing of it is left.
    async fn end(self) {
        tokio::time::timeout(Duration::from_secs(30), self.ended).await.expect("it ends").unwrap().unwrap();
        // The tasks of its connections let go of the host a moment after the server stopped.
        wait_until("every host is dropped", || self.hosts.lock().iter().all(|host| host.strong_count() == 0)).await;
    }
}

fn loaded(host: &Host) -> Vec<String> {
    let projects = host.mcp_background.snapshot(host, std::time::Instant::now());
    projects.into_iter().map(|p| p.root.0.file_name().unwrap().to_string_lossy().into_owned()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settings_that_serve_nothing_are_refused_by_name_before_a_host_is_built() {
    for (key, value, setting) in
        [("enabled", json!(false), "Enable MCP server"), ("backgroundProjects", json!("off"), "Serve without a window")]
    {
        let computer = Computer::new();
        computer.set(key, value);
        let process = computer.start();
        let hosts = process.hosts.clone();
        let failure = process.failure().await;
        assert!(failure.contains(setting), "{failure}");
        assert!(hosts.lock().is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_trusted_project_is_served_until_the_caller_goes_and_nothing_is_left_behind() {
    let computer = Computer::new();
    let process = computer.start();
    let host = process.serves(1).await;
    let port = Discovery::read(&computer.discovery()).unwrap().port;
    assert_eq!(*process.progress.lock(), [Progress::Serving(SocketAddr::from(([127, 0, 0, 1], port)))]);
    let found = computer.search("inventory").await;
    assert!(found.contains("forty crates"), "{found}");
    assert_eq!(loaded(&host), ["inventory"]);
    // What a project's direnv set for this process's children goes with it.
    let inventory = computer.base.join("inventory");
    ide_core::project_env::set(&inventory, vec![("STOCK".into(), Some("forty".into()))]);
    // An unload still under way holds nothing up either.
    host.mcp_background.open(&host, &computer.base.join("billing")).unwrap();
    assert!(host.mcp_background.detach(&host, &computer.base.join("billing"), None));
    drop(host);
    process.leave().await;
    assert!(ide_core::project_env::for_dir(&inventory).is_empty());
    assert!(!computer.discovery().exists());
    let refused = computer.search("inventory").await;
    assert!(refused.contains("not running"), "{refused}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn of_two_started_together_one_serves_and_the_other_takes_over_when_it_ends() {
    let computer = Computer::new();
    let (one, two) = (computer.start(), computer.start());
    let served = |process: &Process| !process.hosts.lock().is_empty();
    wait_until("one serves and the other waits", || {
        [&one, &two].iter().all(|process| !process.progress.lock().is_empty())
    })
    .await;
    tokio::time::sleep(A_MOMENT).await;
    assert_ne!(served(&one), served(&two));
    let (first, second) = if served(&one) { (one, two) } else { (two, one) };
    assert_eq!(*second.progress.lock(), [Progress::Waiting]);
    first.leave().await;
    second.serves(1).await;
    assert!(computer.search("inventory").await.contains("forty crates"));
    second.leave().await;
    assert_eq!(computer.serving.1.load(Ordering::Acquire), 1, "never two at once");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_server_takes_each_project_over_once_it_is_free_and_gives_them_back_when_it_ends() {
    let computer = Computer::new();
    let process = computer.start();
    let host = process.serves(1).await;
    let root = |name: &str| computer.base.join(name);
    let (_, _, call) = host.mcp_background.open(&host, &root("inventory")).unwrap();
    drop(host.mcp_background.open(&host, &root("billing")).unwrap());
    computer.another.store(true, Ordering::Release);
    wait_until("the free project is unloaded", || loaded(&host) == ["inventory"]).await;
    let refused = computer.search("billing").await;
    assert!(refused.contains("another OpenIDEA"), "{refused}");
    assert!(computer.search("inventory").await.contains("forty crates"), "the held one still answers");

    // The other server goes away first: this one opens projects again.
    computer.another.store(false, Ordering::Release);
    wait_until("it serves again", || host.mcp_background.open(&host, &root("billing")).is_ok()).await;

    computer.another.store(true, Ordering::Release);
    tokio::time::sleep(A_MOMENT).await;
    assert_eq!(loaded(&host), ["inventory"], "the call is not cut off");
    let old = Arc::downgrade(&host);
    drop((call, host));
    wait_until("it waits again", || process.progress.lock().last() == Some(&Progress::Waiting)).await;
    wait_until("its host is dropped", || old.strong_count() == 0).await;
    assert!(!computer.discovery().exists());

    computer.another.store(false, Ordering::Release);
    process.serves(2).await;
    assert!(computer.search("inventory").await.contains("forty crates"));
    process.leave().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trust_and_settings_changed_by_another_process_apply_and_a_broken_file_changes_nothing() {
    let computer = Computer::new();
    let process = computer.start();
    let host = process.serves(1).await;
    let inventory = computer.base.join("inventory");
    drop(host.mcp_background.open(&host, &inventory).unwrap());
    let file = computer.settings.file(SettingsScope::Global).unwrap().to_owned();
    // In one step, as the settings are saved: a check must not read a file half written.
    let replace = |text: &[u8]| {
        let new = file.with_extension("new");
        std::fs::write(&new, text).unwrap();
        std::fs::rename(&new, &file).unwrap();
    };
    let readable = std::fs::read(&file).unwrap();
    replace(b"[mcpServer\n");
    tokio::time::sleep(A_MOMENT).await;
    assert_eq!(loaded(&host), ["inventory"]);
    replace(&readable);

    computer.trust.decide(&inventory, false, false).unwrap();
    wait_until("the project is unloaded", || loaded(&host).is_empty()).await;
    assert!(host.project(&BackgroundProjects::key(&inventory)).is_err());

    drop(host);
    computer.set("enabled", json!(false));
    let failure = process.failure().await;
    assert!(failure.contains("Enable MCP server"), "{failure}");
    assert!(!computer.discovery().exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_waiting_process_ends_with_its_caller_and_when_the_server_is_turned_off() {
    let computer = Computer::new();
    computer.another.store(true, Ordering::Release);
    let (left, refused) = (computer.start(), computer.start());
    for process in [&left, &refused] {
        wait_until("it waits", || *process.progress.lock() == [Progress::Waiting]).await;
    }
    left.leave().await;
    computer.set("enabled", json!(false));
    assert!(refused.failure().await.contains("Enable MCP server"));
    assert_eq!(computer.serving.1.load(Ordering::Acquire), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settings_turned_off_while_it_starts_are_refused_too() {
    let mut computer = Computer::new();
    computer.turned_off_during_build = true;
    let failure = computer.start().failure().await;
    assert!(failure.contains("Serve without a window"), "{failure}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_caller_that_is_gone_at_the_start_still_hears_which_setting_is_off() {
    let gone = CancellationToken::new();
    gone.cancel();
    let computer = Computer::new();
    computer.start_for(gone.clone()).leave().await;
    assert_eq!(computer.serving.1.load(Ordering::Acquire), 0, "nothing is loaded for it");
    computer.set("enabled", json!(false));
    let failure = computer.start_for(gone).failure().await;
    assert!(failure.contains("Enable MCP server"), "{failure}");
}

/// The entry of an app's server, which goes when the app quits.
struct App(PathBuf);

impl App {
    fn start(computer: &Computer) -> Self {
        let entry = computer.discovery().with_file_name("servers").join("app.json");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, "").unwrap();
        computer.another.store(true, Ordering::Release);
        Self(entry)
    }

    fn quit(self, computer: &Computer) {
        std::fs::remove_file(self.0).unwrap();
        computer.another.store(false, Ordering::Release);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_app_that_restarts_finds_its_port_free() {
    let mut computer = Computer::new();
    computer.restart_time = Duration::from_secs(2);
    // Port 0 stands for a free one, so the test takes no port of this computer's OpenIDEA.
    computer.set("port", json!(0));
    computer.set("fixedPort", json!(true));
    let app = App::start(&computer);
    let waits = computer.start();
    wait_until("it waits", || *waits.progress.lock() == [Progress::Waiting]).await;
    app.quit(&computer);
    // One that a client starts now has never seen the app.
    let new = computer.start();
    tokio::time::sleep(A_MOMENT).await;
    let app = App::start(&computer);
    tokio::time::sleep(Duration::from_secs(2)).await;
    for process in [&waits, &new] {
        assert_eq!(*process.progress.lock(), [Progress::Waiting], "the app came back in time");
    }
    new.leave().await;
    app.quit(&computer);
    waits.serves(1).await;
    waits.leave().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_first_server_ever_waits_for_an_app_that_restarts_too() {
    let mut computer = Computer::new();
    computer.restart_time = Duration::from_secs(600);
    computer.set("port", json!(0));
    computer.set("fixedPort", json!(true));
    App::start(&computer).quit(&computer);
    let process = computer.start();
    wait_until("it waits", || !process.progress.lock().is_empty()).await;
    assert_eq!(*process.progress.lock(), [Progress::Waiting]);
    process.leave().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_is_waited_for_without_a_fixed_port_or_after_a_server_without_a_window() {
    let mut computer = Computer::new();
    computer.restart_time = Duration::from_secs(600);
    App::start(&computer).quit(&computer);
    let process = computer.start();
    process.serves(1).await;
    process.leave().await;
    computer.set("port", json!(0));
    computer.set("fixedPort", json!(true));
    let process = computer.start();
    process.serves(1).await;
    process.leave().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_server_outlives_its_last_project_so_the_last_answer_arrives() {
    let mut computer = Computer::new();
    computer.check_every = A_MOMENT;
    let process = computer.start();
    let host = process.serves(1).await;
    let inventory = computer.base.join("inventory");
    computer.another.store(true, Ordering::Release);
    // No project is loaded, so the first check that sees the other server gives up the last one.
    wait_until("it gives its projects up", || serving_root(&host, &inventory, None).is_none()).await;
    drop(host);
    let answer = computer.search("inventory").await;
    assert!(answer.contains("another OpenIDEA"), "{answer}");
    wait_until("it leaves", || process.progress.lock().last() == Some(&Progress::Waiting)).await;
    process.leave().await;
}

/// An agent's stdio bridge in the project `name`, which has said hello and calls nothing.
struct Agent {
    input: tokio::io::DuplexStream,
    output: tokio::io::Lines<tokio::io::BufReader<tokio::io::DuplexStream>>,
    bridge: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Agent {
    async fn connect(computer: &Computer, name: &str) -> Self {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        let (mut input, bridge_input) = tokio::io::duplex(1 << 16);
        let (bridge_output, output) = tokio::io::duplex(1 << 16);
        let (discovery, folder) = (computer.discovery(), computer.base.join(name));
        let bridge = tokio::spawn(async move {
            ide_mcp::stdio::bridge(&discovery, &folder, tokio::io::BufReader::new(bridge_input), bridge_output).await
        });
        let hello = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}});
        input.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
        let mut output = tokio::io::BufReader::new(output).lines();
        let answer = tokio::time::timeout(Duration::from_secs(30), output.next_line()).await.expect("an answer");
        assert!(answer.unwrap().unwrap().contains("listChanged"));
        Self { input, output, bridge }
    }

    /// Closes its input, as an agent that quits does.
    async fn quit(self) {
        drop(self.input);
        self.bridge.await.unwrap().unwrap();
        drop(self.output);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_server_outlives_its_caller_until_the_last_client_has_gone() {
    let computer = Computer::new();
    let process = computer.start();
    drop(process.serves(1).await);
    let (quits, crashes) = (Agent::connect(&computer, "inventory").await, Agent::connect(&computer, "billing").await);
    process.caller.cancel();
    quits.quit().await;
    tokio::time::sleep(A_MOMENT).await;
    assert!(!process.ended.is_finished(), "a client that calls nothing is still there");
    assert!(computer.search("inventory").await.contains("forty crates"));
    // Its connections close without a goodbye.
    crashes.bridge.abort();
    process.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_that_reconnects_soon_finds_the_projects_loaded() {
    let mut computer = Computer::new();
    computer.linger = Duration::from_secs(4);
    let process = computer.start();
    let host = process.serves(1).await;
    let agent = Agent::connect(&computer, "inventory").await;
    drop(host.mcp_background.open(&host, &computer.base.join("inventory")).unwrap());
    process.caller.cancel();
    agent.quit().await;
    tokio::time::sleep(A_MOMENT).await;
    let agent = Agent::connect(&computer, "inventory").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(loaded(&host), ["inventory"]);
    drop(host);
    agent.quit().await;
    process.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signal_ends_the_server_whoever_uses_it() {
    let computer = Computer::new();
    let process = computer.start();
    drop(process.serves(1).await);
    let agent = Agent::connect(&computer, "inventory").await;
    process.stop.cancel();
    process.end().await;
    agent.quit().await;

    computer.another.store(true, Ordering::Release);
    let waiting = computer.start();
    wait_until("it waits", || *waiting.progress.lock() == [Progress::Waiting]).await;
    waiting.stop.cancel();
    waiting.end().await;
}
