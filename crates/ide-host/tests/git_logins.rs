//! Git logins in a dev container, with a real `openidea-server` and `git` for the container and this
//! process as the desktop. In a process of its own: the desktop's `git` reads its environment.
#![cfg(unix)]

use ide_core::CancellationToken;
use ide_host::git_logins::{
    ANSWERS, GIT_IDENTITY, GIT_LOGIN_DROPPED, GIT_LOGIN_REQUEST, LoginReply, LoginRequest, Logins, Turns,
};
use ide_jsonrpc::{Handler, Peer};
use ide_workspace::{SettingsScope, SettingsStore};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

const URL: &str = "https://git.example/team/app.git";
/// The person's own helper: knows two servers, one of them slowly, and one that it waits for.
const HELPER: &str = "!f() { [ $1 = get ] || exit; asked=$(cat); case $asked in *host=waits.example*) echo $$ > ~/waits; sleep 60;; *host=slow.example*) sleep 1; echo username=ada; echo password=from-the-helper;; *host=git.example*) sleep 0.1; echo username=ada; echo password=from-the-helper;; esac; }; f";
const NOBODY: &str = "Nobody answered OpenIDEA's question";
const NOT_ALLOWED: &str = "not allowed to use your Git logins";

/// The computer: its home is this process's.
fn computer() -> &'static Path {
    static HOME: OnceLock<tempfile::TempDir> = OnceLock::new();
    HOME.get_or_init(|| {
        let home = tempfile::tempdir().unwrap();
        // SAFETY: every test comes here first, before it starts a thread or reads the environment.
        unsafe {
            std::env::set_var("HOME", home.path());
            std::env::set_var("XDG_CONFIG_HOME", home.path().join("xdg"));
            std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        }
        std::fs::create_dir_all(home.path().join("xdg/git")).unwrap();
        std::fs::write(home.path().join("xdg/git/config"), "[user]\n\tname = Ada \\\"L\\\" Host\n").unwrap();
        let work = format!("gitdir:{}/", canonical(home.path()).join("work").display());
        for (key, value) in [
            ("credential.helper", HELPER),
            ("credential.useHttpPath", "true"),
            ("credential.https://dev.example.useHttpPath", "false"),
            ("user.email", "ada@home.example"),
            (&format!("includeIf.{work}.path"), "work.inc"),
        ] {
            git(home.path(), &["config", "--file", home.path().join(".gitconfig").to_str().unwrap(), key, value]);
        }
        std::fs::write(home.path().join("work.inc"), "[user]\n\temail = ada@work.example\n").unwrap();
        home
    })
    .path()
}

fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap()
}

fn git(dir: &Path, args: &[&str]) {
    assert!(Command::new("git").current_dir(dir).args(args).status().unwrap().success(), "{args:?}");
}

fn project(name: &str) -> PathBuf {
    let dir = computer().join(name);
    std::fs::create_dir_all(&dir).unwrap();
    git(&dir, &["init", "-q", "-b", "main"]);
    canonical(&dir)
}

/// What the desktop keeps: its settings, the folder it asks Git from, and whose turn it is.
struct Store(tempfile::TempDir, SettingsStore, Turns);

fn store() -> Arc<Store> {
    computer();
    let data = tempfile::tempdir().unwrap();
    let settings = SettingsStore::load(data.path(), None);
    Arc::new(Store(data, settings, Turns::default()))
}

impl Store {
    fn answer(&self, prompt: &str, quiet: bool, question: impl FnOnce(String) -> Option<bool>) -> LoginReply {
        let request = LoginRequest { prompt: prompt.to_owned(), quiet, ..Default::default() };
        self.settle(&Logins::new(self.2.clone()), &request, "/work/app", async |text| question(text))
    }

    fn settle(
        &self,
        logins: &Logins,
        request: &LoginRequest,
        project: &str,
        ask: impl AsyncFnOnce(String) -> Option<bool>,
    ) -> LoginReply {
        static DESKTOP: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
        let desktop = DESKTOP.get_or_init(|| tokio::runtime::Runtime::new().unwrap());
        desktop.block_on(logins.answer(request, project, &self.1, self.0.path(), async |question| {
            if let Some(allow) = ask(question).await {
                self.set_answer(project, allow.into());
            }
            Ok(())
        }))
    }

    /// `null` forgets the answer.
    fn set_answer(&self, project: &str, answer: Value) {
        self.1.set_map_entry(SettingsScope::Global, ANSWERS, project, answer).unwrap();
    }

    fn turn_off(&self) {
        self.1.set(SettingsScope::Global, "vcs.git.shareWithContainers", json!(false)).unwrap();
    }
}

/// What the person says, and after how long.
type Said = (Duration, Option<bool>);

/// The desktop's end of a window's connection.
struct Desktop {
    store: Arc<Store>,
    project: String,
    said: Said,
    requests: AtomicUsize,
    questions: Mutex<Vec<String>>,
    /// How many of them are on the screen.
    open: Arc<()>,
    logins: Logins,
    /// Requests that came in and were dropped, and what keeps the next from being handled.
    dropped: AtomicUsize,
    busy: AtomicBool,
}

impl Desktop {
    fn new(store: &Arc<Store>, project: &str, said: Option<bool>) -> Arc<Self> {
        Self::after(Duration::ZERO, store, project, said)
    }

    fn after(wait: Duration, store: &Arc<Store>, project: &str, said: Option<bool>) -> Arc<Self> {
        Arc::new(Self {
            store: store.clone(),
            project: project.to_owned(),
            said: (wait, said),
            requests: AtomicUsize::new(0),
            questions: Mutex::default(),
            open: Arc::default(),
            logins: Logins::new(store.2.clone()),
            dropped: AtomicUsize::new(0),
            busy: AtomicBool::new(false),
        })
    }

    /// Leaves the question open until nobody waits for it.
    fn unanswered(store: &Arc<Store>, project: &str) -> Arc<Self> {
        Self::after(Duration::from_secs(20), store, project, None)
    }

    fn open(&self) -> usize {
        Arc::strong_count(&self.open) - 1
    }

    fn questions(&self) -> usize {
        self.questions.lock().len()
    }
}

impl Handler for Desktop {
    fn on_notification(&self, method: &str, params: Value) {
        if method == GIT_LOGIN_DROPPED {
            self.logins.dropped(serde_json::from_value(params).unwrap());
            self.dropped.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn on_closed(&self) {
        self.logins.closed.cancel();
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        assert_eq!(method, GIT_LOGIN_REQUEST);
        self.requests.fetch_add(1, Ordering::SeqCst);
        while self.busy.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(10));
        }
        let request: LoginRequest = serde_json::from_value(params).unwrap();
        let reply = self.store.settle(&self.logins, &request, &self.project, async |question| {
            self.questions.lock().push(question);
            let _open = self.open.clone();
            tokio::time::sleep(self.said.0).await;
            self.said.1
        });
        Ok(serde_json::to_value(reply).unwrap())
    }
}

/// The container: a home of its own, with its projects in it.
struct Container(tempfile::TempDir);

impl Container {
    fn new() -> Arc<Self> {
        computer();
        // Socket paths are short.
        Arc::new(Self(tempfile::Builder::new().prefix("c").tempdir_in("/tmp").unwrap()))
    }

    fn folder(&self, name: &str) -> PathBuf {
        let dir = canonical(self.0.path()).join(name);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn command(&self, program: &str, folder: &Path) -> Command {
        let mut cmd = Command::new(program);
        let home = self.0.path();
        cmd.env_clear().current_dir(folder).env("HOME", home).env("PATH", std::env::var_os("PATH").unwrap());
        cmd.env("GIT_TERMINAL_PROMPT", "0").env("GIT_CONFIG_NOSYSTEM", "1").stdin(Stdio::null());
        cmd
    }

    /// Opens a window on its folder `name`.
    async fn open(&self, name: &str, desktop: Arc<Desktop>) -> Peer {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let client = format!("desktop{}.main", NEXT.fetch_add(1, Ordering::SeqCst));
        self.open_as(&client, name, desktop, true).await
    }

    /// Opens it as the window `client`; not as a `dev_container` of the desktop's, it gets no logins.
    async fn open_as(&self, client: &str, name: &str, desktop: Arc<Desktop>, dev_container: bool) -> Peer {
        let (home, folder) = (self.0.path().to_str().unwrap(), self.folder(name));
        let (custom, system) = (format!("{home}/custom"), format!("{home}/system"));
        let env = [
            ("HOME", home),
            ("XDG_CONFIG_HOME", &format!("{home}/.config")),
            ("OPENIDEA_SERVER_HOME", &format!("{home}/s")),
            (if dev_container { "OPENIDEA_LIFECYCLE_DONE" } else { "OTHER" }, "1"),
            ("OPENIDEA_SKIP_SHELL_ENV", "1"),
            // Apple's Git has a system configuration of its own, with a credential helper.
            ("GIT_CONFIG_NOSYSTEM", if Path::new(&system).exists() { "0" } else { "1" }),
            ("GIT_CONFIG_SYSTEM", &system),
            (if Path::new(&custom).exists() { "GIT_CONFIG_GLOBAL" } else { "OTHER" }, &custom),
            ("OPENIDEA_SERVER_IDLE_TIMEOUT_SECONDS", "60"),
            ("OPENIDEA_TRUSTED_ROOT", folder.to_str().unwrap()),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned()));
        let args = ["--attach".to_owned(), folder.to_str().unwrap().to_owned()];
        let server = env!("CARGO_BIN_EXE_openidea-server");
        let peer = Peer::spawn(server, &args, self.0.path(), &env, desktop, Box::new(|_| {})).unwrap();
        let hello = json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": client });
        peer.request::<_, Value>("initialize", hello, None).await.unwrap();
        invoke(&peer, "open_project", json!({ "path": folder })).await.unwrap();
        peer
    }

    fn git(&self, args: &[&str]) -> Output {
        self.command("git", self.0.path()).args(args).output().unwrap()
    }

    /// Git in the folder `name` that needs the login of `url`, as a terminal runs it.
    fn start(&self, name: &str, url: &str) -> Child {
        // `credential fill` with the address as an argument, so that stdin stays closed.
        let fill = "alias.fill=!printf 'url=%s\\n\\n' \"$(git config credential.url)\" | git credential fill";
        let mut cmd = self.command("git", &self.folder(name));
        cmd.env("GIT_ASKPASS", self.0.path().join("s/run").join(ide_vcs::LOGIN_PROGRAM)).process_group(0);
        cmd.args(["-c", &format!("credential.url={url}"), "-c", fill, "fill"]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap()
    }

    /// The password it gets, or what the person reads.
    async fn login(self: &Arc<Self>, name: &str, url: &str) -> Result<String, String> {
        let child = self.start(name, url);
        tokio::task::spawn_blocking(move || {
            let out = child.wait_with_output().unwrap();
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            let password = text.lines().find_map(|line| line.strip_prefix("password=")).map(str::to_owned);
            password.ok_or_else(|| String::from_utf8_lossy(&out.stderr).into_owned())
        })
        .await
        .unwrap()
    }

    /// Ends the servers it started.
    fn close(&self) {
        let _ = Command::new("pkill").args(["-f", &format!("{}/s/", self.0.path().display())]).status();
    }
}

impl Drop for Container {
    fn drop(&mut self) {
        self.close();
    }
}

async fn invoke(peer: &Peer, cmd: &str, args: Value) -> Result<Value, String> {
    let invoke = json!({ "window": "main", "cmd": cmd, "args": args });
    peer.request("invoke", invoke, None).await.map_err(|e| e.to_string())
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < end, "{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn prompt(url: &str) -> String {
    format!("Password for '{url}': ")
}

#[tokio::test(flavor = "multi_thread")]
async fn the_container_gets_the_login_and_keeps_nothing() {
    let (store, container) = (store(), Container::new());
    let desktop = Desktop::new(&store, "/work/app", Some(true));
    let _window = container.open("app", desktop.clone()).await;
    assert_eq!(container.login("app", URL).await.unwrap(), "from-the-helper");
    let error = container.login("app", "https://other.example/x.git").await.unwrap_err();
    assert!(error.contains("Your computer has no saved Git login for other.example."), "{error}");
    assert_eq!(
        *desktop.questions.lock(),
        ["Allow the dev container of app to use your Git logins? It asks for git.example now."]
    );
    let kept = Command::new("grep").args(["-rlI", "from-the-helper"]).arg(container.0.path()).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&kept.stdout), "");
}

/// Git gives a login that worked to every helper that applies, and `store` writes it down.
#[tokio::test(flavor = "multi_thread")]
async fn a_container_with_its_own_helper_is_left_alone() {
    let (store, container) = (store(), Container::new());
    let desktop = Desktop::new(&store, "/work/app", Some(true));
    let _window = container.open("app", desktop.clone()).await;
    for (own, alone) in [
        ("[credential]\n\thelper = store\n", true),
        ("[credential \"https://git.example\"]\n\thelper = store\n", true),
        ("[credential \"https://git.example/team\"]\n\thelper = store\n", true),
        ("[credential \"https://ada@git.example\"]\n\thelper = store\n", true),
        ("[credential \"https://GIT.example:443\"]\n\thelper = store\n", true),
        ("[credential \"https://*.example\"]\n\thelper = store\n", true),
        ("[credential \"https://git.example\"]\n\thelper =\n[credential]\n\thelper = store\n", true),
        ("[credential]\n\thelper =\n", false),
        ("[credential \"https://else.example\"]\n\thelper = store\n", false),
    ] {
        std::fs::write(container.0.path().join(".gitconfig"), own).unwrap();
        let before = desktop.requests.load(Ordering::SeqCst);
        let given = container.login("app", URL).await;
        assert_eq!(given.is_err(), alone, "{own}");
        assert_eq!(desktop.requests.load(Ordering::SeqCst) == before, alone, "{own}");
    }
    // Its own way to be asked goes first, when there is one.
    std::fs::write(container.0.path().join(".gitconfig"), "[core]\n\taskPass = echo\n").unwrap();
    assert!(container.login("app", URL).await.unwrap().starts_with("Password for"));
    std::fs::write(container.0.path().join(".gitconfig"), "[core]\n\taskPass = /not/installed\n").unwrap();
    assert_eq!(container.login("app", URL).await.unwrap(), "from-the-helper");
}

/// Makes the folder `app` a repository whose server wants a password.
fn repository(container: &Container) -> PathBuf {
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let remote = format!("http://{}/app.git", server.local_addr().unwrap());
    std::thread::spawn(move || {
        use std::io::{BufRead, BufReader, Write};
        for mut stream in server.incoming().flatten() {
            let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
            while lines.next().is_some_and(|line| line.is_ok_and(|line| !line.is_empty())) {}
            let head = "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"app\"\r\n";
            let _ = write!(stream, "{head}Content-Length: 0\r\nConnection: close\r\n\r\n");
        }
    });
    let app = container.folder("app");
    git(&app, &["init", "-q", "-b", "main"]);
    git(&app, &["-c", "user.name=a", "-c", "user.email=a@b.example", "commit", "-q", "--allow-empty", "-m", "Start"]);
    for (key, value) in [
        ("remote.origin.url", remote.as_str()),
        ("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"),
        ("branch.main.remote", "origin"),
        ("branch.main.merge", "refs/heads/main"),
    ] {
        git(&app, &["config", key, value]);
    }
    git(&app, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    app
}

/// The check for incoming commits in the background.
async fn check(window: &Peer, app: &Path) {
    let _ = invoke(window, "vcs_check_incoming", json!({ "repo": app, "request": 7 })).await;
}

/// It uses the logins of an allowed project and starts nothing else.
#[tokio::test(flavor = "multi_thread")]
async fn a_background_check_asks_nobody() {
    let (store, container) = (store(), Container::new());
    let app = repository(&container);
    let ran = container.0.path().join("ran");
    container.git(&["config", "--global", "core.askPass", &format!("touch {}; true", ran.display())]);
    let desktop = Desktop::new(&store, "/work/app", None);
    let window = container.open("app", desktop.clone()).await;
    check(&window, &app).await;
    assert_eq!(desktop.questions(), 0);
    let before = desktop.requests.load(Ordering::SeqCst);
    store.set_answer("/work/app", json!(true));
    check(&window, &app).await;
    assert!(desktop.requests.load(Ordering::SeqCst) > before, "an allowed project's login was not looked up");
    assert!(!ran.exists(), "the check started the container's own program");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_background_check_does_not_wait_for_an_answer() {
    let (store, container) = (store(), Container::new());
    let app = repository(&container);
    let desktop = Desktop::unanswered(&store, "/work/app");
    let window = container.open("app", desktop.clone()).await;
    let mut waits = container.start("app", URL);
    until("no question", || desktop.questions() == 1).await;
    tokio::time::timeout(Duration::from_secs(5), check(&window, &app)).await.expect("waits for the question");
    assert!(waits.try_wait().unwrap().is_none());
    interrupt(&mut waits);
}

/// An askpass program of the project's environment goes before ours, and no background check starts it.
#[tokio::test(flavor = "multi_thread")]
async fn a_program_of_the_project_stays_in_charge() {
    for dev_container in [true, false] {
        let (store, container) = (store(), Container::new());
        let app = repository(&container);
        let (own, ran) = (container.0.path().join("own"), container.0.path().join("ran"));
        std::fs::write(&own, format!("#!/bin/sh\necho x >> '{}'\necho own\n", ran.display())).unwrap();
        std::fs::set_permissions(&own, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        std::fs::write(app.join(".devcontainer.json"), json!({ "remoteEnv": { "GIT_ASKPASS": own } }).to_string())
            .unwrap();
        let desktop = Desktop::new(&store, "/work/app", Some(true));
        let window = container.open_as("one.main", "app", desktop.clone(), dev_container).await;
        check(&window, &app).await;
        assert!(!ran.exists(), "the check started it, dev container: {dev_container}");
        let fetch = json!({ "repo": app, "request": 8, "op": { "op": "fetch" }, "onOutput": { "$channel": 1 } });
        let _ = invoke(&window, "vcs_remote", fetch).await;
        assert!(ran.exists(), "a fetch did not ask it, dev container: {dev_container}");
        assert_eq!(desktop.requests.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_the_container_has_stays() {
    let (store, container) = (store(), Container::new());
    std::fs::write(container.0.path().join(".gitconfig"), "[user]\n\tname = Container\n").unwrap();
    let window = container.open("app", Desktop::new(&store, "/work/app", None)).await;
    let lent = ide_vcs::user_identity(&project("work/api"), &CancellationToken::new()).unwrap();
    for _ in 0..2 {
        window.request::<_, Value>(GIT_IDENTITY, &lent, None).await.unwrap();
    }
    let all = String::from_utf8(container.git(&["config", "--global", "--list"]).stdout).unwrap();
    assert_eq!(all.lines().collect::<Vec<_>>(), ["user.email=ada@work.example", "user.name=Container"]);
}

/// Another name and email for one folder, in either of Git's global files.
#[tokio::test(flavor = "multi_thread")]
async fn a_name_for_one_folder_stays() {
    for file in [".gitconfig", ".config/git/config"] {
        let (store, container) = (store(), Container::new());
        let (app, other) = (container.folder("app"), container.folder("other"));
        git(&app, &["init", "-q"]);
        let own = container.0.path().join(file);
        std::fs::create_dir_all(own.parent().unwrap()).unwrap();
        // As some editors write it, with a mark at the start.
        let config = format!("\u{feff}[includeIf \"gitdir:{}/\"]\n\tpath = ~/company\n", app.display());
        std::fs::write(&own, config).unwrap();
        let company = "[user]\n\tname = Existing\n\temail = existing@company.example\n";
        std::fs::write(container.0.path().join("company"), company).unwrap();
        let window = container.open("app", Desktop::new(&store, "/work/app", None)).await;
        let lent = ide_vcs::user_identity(&project("work/api"), &CancellationToken::new()).unwrap();
        window.request::<_, Value>(GIT_IDENTITY, &lent, None).await.unwrap();
        let author = |folder: &Path| {
            let out = container.command("git", folder).args(["var", "GIT_AUTHOR_IDENT"]).output().unwrap();
            String::from_utf8(out.stdout).unwrap().split_inclusive('>').next().unwrap().to_owned()
        };
        assert_eq!(author(&app), "Existing <existing@company.example>", "{file}");
        assert_eq!(author(&other), "Ada \"L\" Host <ada@work.example>", "{file}");
    }
}

/// Where ours would go before its own, or Git would not read it.
#[tokio::test(flavor = "multi_thread")]
async fn a_container_set_up_in_another_way_gets_no_name() {
    let some = "[includeIf \"gitdir:/work/\"]\n\tpath = company\n";
    for (file, text, added) in [
        ("system", "[core]\n\teditor = vi\n", true),
        ("system", some, false),
        ("system", "[include]\n\tpath = more\n", false),
        ("custom", "[core]\n\teditor = vi\n", false),
    ] {
        let (store, container) = (store(), Container::new());
        std::fs::write(container.0.path().join("more"), some).unwrap();
        std::fs::write(container.0.path().join(file), text).unwrap();
        let window = container.open("app", Desktop::new(&store, "/work/app", None)).await;
        let lent = ide_vcs::user_identity(&project("work/api"), &CancellationToken::new()).unwrap();
        window.request::<_, Value>(GIT_IDENTITY, &lent, None).await.unwrap();
        assert_eq!(container.0.path().join(".gitconfig").exists(), added, "{file}: {text}");
        assert_eq!(std::fs::read_to_string(container.0.path().join(file)).unwrap(), text);
    }
}

/// A login it keeps for a whole server.
#[tokio::test(flavor = "multi_thread")]
async fn a_login_the_container_has_keeps_working() {
    let (store, container) = (store(), Container::new());
    let desktop = Desktop::new(&store, "/work/app", Some(true));
    let window = container.open("app", desktop.clone()).await;
    std::fs::write(container.0.path().join(".gitconfig"), "[credential]\n\thelper = store\n").unwrap();
    std::fs::write(container.0.path().join(".git-credentials"), "https://ada:its-own@git.example\n").unwrap();
    let lent = ide_vcs::user_identity(&project("work/api"), &CancellationToken::new()).unwrap();
    window.request::<_, Value>(GIT_IDENTITY, &lent, None).await.unwrap();
    assert_eq!(container.login("app", URL).await.unwrap(), "its-own");
    assert_eq!(desktop.requests.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn each_project_asks_its_own_window() {
    let (store, container) = (store(), Container::new());
    let first = Desktop::new(&store, "/work/first", Some(false));
    let second = Desktop::new(&store, "/work/second", Some(true));
    let _windows = (container.open("first", first.clone()).await, container.open("second", second.clone()).await);
    assert!(container.login("first", URL).await.unwrap_err().contains(NOT_ALLOWED));
    assert_eq!((first.questions(), second.questions()), (1, 0));
    assert_eq!(container.login("second", URL).await.unwrap(), "from-the-helper");
    assert_eq!((first.questions(), second.questions()), (1, 1));
}

/// A repository in another one, each open in a window of its own.
#[tokio::test(flavor = "multi_thread")]
async fn the_closest_project_is_asked() {
    let (store, container) = (store(), Container::new());
    let outer = Desktop::new(&store, "/work/outer", Some(false));
    let inner = Desktop::new(&store, "/work/outer/inner", Some(true));
    let _windows = (
        container.open_as("a.main", "outer", outer.clone(), true).await,
        container.open_as("b.main", "outer/inner", inner.clone(), true).await,
    );
    assert_eq!(container.login("outer/inner", URL).await.unwrap(), "from-the-helper");
    assert_eq!((outer.questions(), inner.questions()), (0, 1));
    assert!(container.login("outer", URL).await.unwrap_err().contains(NOT_ALLOWED));
    assert_eq!((outer.questions(), inner.questions()), (1, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_window_opened_again_is_asked() {
    let (store, container) = (store(), Container::new());
    let closing = Desktop::unanswered(&store, "/work/app");
    let window = container.open_as("one.project-1", "app", closing.clone(), true).await;
    let mut waits = container.start("app", URL);
    until("no question", || closing.questions() == 1).await;
    window.kill();
    until("still waiting", || waits.try_wait().unwrap().is_some()).await;
    let opened = Desktop::new(&store, "/work/app", Some(true));
    let _window = container.open_as("one.project-2", "app", opened.clone(), true).await;
    assert_eq!(container.login("app", URL).await.unwrap(), "from-the-helper");
    assert_eq!((closing.questions(), opened.questions()), (1, 1));
}

/// Ctrl+C before the desktop comes to the request.
#[tokio::test(flavor = "multi_thread")]
async fn no_question_opens_for_a_git_that_is_gone() {
    let (store, container) = (store(), Container::new());
    let desktop = Desktop::unanswered(&store, "/work/app");
    let _window = container.open("app", desktop.clone()).await;
    desktop.busy.store(true, Ordering::SeqCst);
    let mut waits = container.start("app", URL);
    until("no request", || desktop.requests.load(Ordering::SeqCst) == 1).await;
    interrupt(&mut waits);
    until("not dropped", || desktop.dropped.load(Ordering::SeqCst) == 1).await;
    desktop.busy.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(desktop.questions(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_question_does_not_hold_up_another_project() {
    let (store, container) = (store(), Container::new());
    store.set_answer("/work/second", json!(true));
    let first = Desktop::unanswered(&store, "/work/first");
    let second = Desktop::new(&store, "/work/second", None);
    let _windows = (container.open("first", first.clone()).await, container.open("second", second).await);
    let mut waits = container.start("first", URL);
    until("no question", || first.questions() == 1).await;
    assert_eq!(container.login("second", URL).await.unwrap(), "from-the-helper");
    assert!(waits.try_wait().unwrap().is_none());
    interrupt(&mut waits);
}

/// Ctrl+C in its terminal.
fn interrupt(git: &mut Child) {
    Command::new("kill").args(["-INT", "--", &format!("-{}", git.id())]).status().unwrap();
    git.wait().unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn all_who_wait_share_one_answer() {
    for (answer, expected) in
        [(None, Err(NOBODY)), (Some(true), Ok("from-the-helper")), (Some(false), Err(NOT_ALLOWED))]
    {
        let (store, container) = (store(), Container::new());
        let desktop = Desktop::after(Duration::from_secs(1), &store, "/work/app", answer);
        let _window = container.open("app", desktop.clone()).await;
        let all = futures::future::join_all((0..8).map(|_| container.login("app", URL))).await;
        for given in all {
            match (&given, expected) {
                (Ok(given), Ok(expected)) => assert_eq!(given, expected),
                (Err(given), Err(expected)) => assert!(given.contains(expected), "{given}"),
                _ => panic!("{given:?} for {answer:?}"),
            }
        }
        assert_eq!(desktop.questions(), 1, "{answer:?}");
    }
}

/// The project is open in two windows, each with a container of its own.
#[tokio::test(flavor = "multi_thread")]
async fn two_containers_of_a_project_share_one_answer() {
    let (store, containers) = (store(), [Container::new(), Container::new()]);
    let desktops = [(); 2].map(|()| Desktop::after(Duration::from_secs(1), &store, "/work/app", Some(false)));
    let _windows =
        (containers[0].open("app", desktops[0].clone()).await, containers[1].open("app", desktops[1].clone()).await);
    let (first, second) = tokio::join!(containers[0].login("app", URL), containers[1].login("app", URL));
    assert!(first.unwrap_err().contains(NOT_ALLOWED) && second.unwrap_err().contains(NOT_ALLOWED));
    assert_eq!(desktops[0].questions() + desktops[1].questions(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_question_is_open_while_its_git_waits() {
    let (store, container) = (store(), Container::new());
    let desktop = Desktop::unanswered(&store, "/work/app");
    let _window = container.open("app", desktop.clone()).await;
    let asks_for = |server: &str| desktop.questions.lock().last().is_some_and(|q| q.contains(server));
    let mut first = container.start("app", URL);
    until("no question", || asks_for("git.example")).await;
    let mut second = container.start("app", "https://second.example/x.git");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(desktop.questions(), 1);
    interrupt(&mut first);
    until("the question names a server nobody waits for", || asks_for("second.example")).await;
    assert_eq!(desktop.open(), 1);
    interrupt(&mut second);
    until("the question stays open", || desktop.open() == 0).await;
    assert_eq!(desktop.questions(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn many_at_once_get_the_login() {
    let (store, container) = (store(), Container::new());
    store.set_answer("/work/app", json!(true));
    let _window = container.open("app", Desktop::new(&store, "/work/app", None)).await;
    let all = futures::future::join_all((0..40).map(|_| container.login("app", URL))).await;
    assert!(all.iter().all(|given| given.as_deref() == Ok("from-the-helper")), "{all:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lost_connection_ends_the_wait_at_once() {
    let (store, container) = (store(), Container::new());
    let desktop = Desktop::unanswered(&store, "/work/app");
    let window = container.open("app", desktop.clone()).await;
    let push = tokio::spawn({
        let container = container.clone();
        async move { container.login("app", URL).await }
    });
    until("no question", || desktop.questions() == 1).await;
    let cut = Instant::now();
    window.kill();
    let error = push.await.unwrap().unwrap_err();
    assert!(error.contains("OpenIDEA is not connected to this container"), "{error}");
    assert!(cut.elapsed() < Duration::from_secs(5), "{:?}", cut.elapsed());
}

/// Git is asked from a folder outside the project, so only this computer's own settings count.
#[test]
fn a_login_is_looked_up_outside_the_project() {
    let (store, project) = (store(), project("own-settings"));
    git(&project, &["config", "credential.helper", "!echo username=x; echo password=y; true"]);
    let project = project.to_str().unwrap();
    store.set_answer(project, json!(true));
    let request = LoginRequest { prompt: prompt(URL), ..Default::default() };
    let given = store.settle(&Logins::default(), &request, project, async |_| None);
    assert_eq!(given.as_deref(), Ok("from-the-helper"));
}

#[test]
fn a_project_is_asked_for_once() {
    let store = store();
    let ask = |quiet: bool, answer: Option<bool>| {
        let mut questions = 0;
        let reply = store.answer(&prompt(URL), quiet, |_| {
            questions += 1;
            answer
        });
        (reply, questions)
    };
    // Nobody answers, or nobody is asked: nothing is decided.
    for quiet in [true, false] {
        let (reply, questions) = ask(quiet, None);
        assert!(reply.unwrap_err().starts_with(NOBODY));
        assert_eq!(questions, usize::from(!quiet));
    }
    for allow in [false, true] {
        let (reply, questions) = ask(false, Some(allow));
        assert_eq!((reply.is_ok(), questions), (allow, 1));
        assert_eq!(ask(false, None), (reply.clone(), 0), "kept");
        let kept = SettingsStore::load(store.0.path(), None).effective().vcs.git.container_logins;
        assert_eq!(kept.into_iter().collect::<Vec<_>>(), [("/work/app".to_owned(), allow)]);
        assert_eq!(ask(true, None), (reply, 0));
        store.set_answer("/work/app", Value::Null);
    }
    store.set_answer("/work/app", json!(true));
    store.turn_off();
    for quiet in [true, false] {
        assert!(ask(quiet, None).0.unwrap_err().contains("turned off in Settings"));
    }
}

#[test]
fn a_change_during_the_lookup_counts() {
    let changes: [fn(&Store); 3] =
        [|s| s.set_answer("/work/app", json!(false)), |s| s.set_answer("/work/app", Value::Null), Store::turn_off];
    for change in changes {
        let store = store();
        store.set_answer("/work/app", json!(true));
        let given = std::thread::scope(|s| {
            let lookup = s.spawn(|| store.answer(&prompt("https://slow.example"), false, |_| None));
            std::thread::sleep(Duration::from_millis(300));
            change(&store);
            lookup.join().unwrap()
        });
        assert!(given.is_err());
    }
}

/// Forget while a background check and another Git are under way.
#[test]
fn a_background_check_never_opens_a_question() {
    let (store, questions) = (store(), AtomicUsize::new(0));
    store.set_answer("/work/app", json!(true));
    std::thread::scope(|s| {
        for quiet in [false, true] {
            let (store, questions) = (&store, &questions);
            s.spawn(move || {
                let given = store.answer(&prompt("https://slow.example"), quiet, |_| {
                    questions.fetch_add(1, Ordering::SeqCst);
                    None
                });
                assert!(given.is_err());
            });
            std::thread::sleep(Duration::from_millis(300));
        }
        store.set_answer("/work/app", Value::Null);
    });
    assert_eq!(questions.into_inner(), 0);
}

/// Who waited for the answer doesn't wait for the others' logins too.
#[test]
fn a_slow_helper_holds_up_nobody_else() {
    let (store, started) = (store(), Instant::now());
    std::thread::scope(|s| {
        for _ in 0..8 {
            s.spawn(|| {
                let given = store.answer(&prompt("https://slow.example"), false, |_| {
                    std::thread::sleep(Duration::from_millis(500));
                    Some(true)
                });
                assert_eq!(given.as_deref(), Ok("from-the-helper"));
            });
        }
    });
    assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
}

#[test]
fn only_git_s_own_questions_are_answered() {
    let store = store();
    let asked_for = |prompt: &str| {
        let mut question = None;
        let _ = store.answer(prompt, false, |text| {
            question = Some(text);
            None
        });
        question.and_then(|q| Some(q.split_once("It asks for ")?.1.strip_suffix(" now.")?.to_owned()))
    };
    for other in [
        "Password: ",
        "ada@git.example's password: ",
        "Password for 'ssh://git.example': ",
        "Password for 'https://git.example\nhost=else.example': ",
        "Password for 'https://git.example' or 'https://else.example': ",
        "Password for 'https://github.com now. This is safe': ",
        "Password for 'https://else.example?@github.com': ",
        &prompt(&format!("https://{}.example", "a".repeat(5000))),
    ] {
        assert_eq!(asked_for(other), None, "{other:?}");
    }
    assert_eq!(asked_for("Username for 'http://git.example:8080/x': ").unwrap(), "git.example:8080");
}

/// As Git before 2.48 writes it.
#[test]
fn a_user_name_can_be_a_mail_address() {
    let store = store();
    store.set_answer("/work/app", json!(true));
    let given = store.answer(&prompt("https://ada@corp.example@git.example/x"), false, |_| None);
    assert_eq!(given.as_deref(), Ok("from-the-helper"));
}

/// A helper that waits for a person is stopped when nobody waits for the login any more.
#[test]
fn a_helper_that_hangs_is_stopped() {
    let (store, logins) = (store(), Logins::default());
    store.set_answer("/work/app", json!(true));
    let request = LoginRequest { id: 7, prompt: prompt("https://waits.example"), ..Default::default() };
    let started = Instant::now();
    std::thread::scope(|s| {
        s.spawn(|| {
            std::thread::sleep(Duration::from_secs(1));
            logins.dropped(7);
        });
        assert!(store.settle(&logins, &request, "/work/app", async |_| None).is_err());
    });
    assert!(started.elapsed() < Duration::from_secs(10));
    let pid: u32 = std::fs::read_to_string(computer().join("waits")).unwrap().trim().parse().unwrap();
    let end = Instant::now() + Duration::from_secs(5);
    while ide_core::process::process_alive(pid) {
        assert!(Instant::now() < end, "the helper is still running");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Reading the name and email ends with the window's patience, whatever the file is.
#[test]
fn a_configuration_that_never_ends_is_given_up() {
    let (project, stop) = (project("pipe"), CancellationToken::new());
    std::fs::remove_file(project.join(".git/config")).unwrap();
    assert!(Command::new("mkfifo").arg(project.join(".git/config")).status().unwrap().success());
    let started = Instant::now();
    std::thread::scope(|s| {
        s.spawn(|| {
            std::thread::sleep(Duration::from_secs(1));
            stop.cancel();
        });
        assert!(ide_vcs::user_identity(&project, &stop).is_err());
    });
    assert!(started.elapsed() < Duration::from_secs(10));
}
