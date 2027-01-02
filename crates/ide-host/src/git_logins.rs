//! Git logins, name and email in a dev container. The container keeps no login: each time its Git
//! needs one, this computer is asked over the window's connection.
//!
//! In the container, `GIT_ASKPASS` is a link to `openidea-server` ([`run_askpass`]) unless the
//! container or the project sets its own. Git runs it after the container's credential helpers. It
//! asks the server on a private socket, and the server ([`serve`]) asks the window of the project.
//! The desktop ([`Logins`]) decides and asks its own Git, from a folder outside the project, so only
//! this computer's own settings count.

use ide_core::{CancellationToken, IdeResult};
use ide_workspace::SettingsStore;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::{Instant, timeout, timeout_at};

/// Server → client request ([`LoginRequest`] → [`LoginReply`]).
pub const GIT_LOGIN_REQUEST: &str = "git_login";
/// Server → client notification: nobody waits for the request with this ID any more.
pub const GIT_LOGIN_DROPPED: &str = "git_login_dropped";
/// Client → server request ([`ide_vcs::user_identity`] → `null`), sent when a dev container is opened.
pub const GIT_IDENTITY: &str = "git_identity";
/// The user's answers, by project folder.
pub const ANSWERS: &str = "vcs.git.containerLogins";
/// How long a login waits for the user's answer, and how long the credential helper may take.
const QUESTION_LIMIT: Duration = Duration::from_secs(120);
const HELPER_LIMIT: Duration = Duration::from_secs(30);
const HELPER_HANGS: &str = "The Git credential helper on your computer did not answer in 30 seconds.";
const NOBODY: &str = "Nobody answered OpenIDEA's question whether this dev container may use your Git logins.";
const TURNED_OFF: &str = "Git logins for dev containers are turned off in Settings › Version Control › Git.";
const NOT_ALLOWED: &str = "This dev container is not allowed to use your Git logins. You can change that in Settings › Version Control › Git.";

/// From the askpass program to the server, which gives it its ID, and on to the desktop.
#[derive(Default, Serialize, Deserialize)]
pub struct LoginRequest {
    pub id: u64,
    /// What Git asks its askpass program: a user name, or that user's password.
    pub prompt: String,
    /// Git's folder, which tells the project.
    pub folder: PathBuf,
    /// A background check: never show a question.
    pub quiet: bool,
}

/// The answer, or why there is none, for the terminal or the output of the push.
pub type LoginReply = Result<String, String>;

/// The address in Git's `Username for 'https://host': ` / `Password for 'https://user@host': `.
fn asked(prompt: &str) -> Option<(bool, String)> {
    let (password, rest) = match prompt.strip_prefix("Username for '") {
        Some(rest) => (false, rest),
        None => (true, prompt.strip_prefix("Password for '")?),
    };
    let url = rest.trim_end().strip_suffix("':")?;
    // The host is shown in the question.
    let plain = url.len() < 2000 && url.chars().all(|c| c.is_ascii_graphic() && !matches!(c, '\'' | '?' | '#'));
    let (scheme, rest) = url.split_once("://").filter(|(scheme, _)| plain && matches!(*scheme, "https" | "http"))?;
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    // Git before 2.48 writes an `@` of the user name as it is.
    let url = match authority.rsplit_once('@') {
        Some((user, host)) => format!("{scheme}://{}@{host}{path}", user.replace('@', "%40")),
        None => url.to_owned(),
    };
    Some((password, url))
}

/// The host of `url`, with its port.
fn host(url: &str) -> Option<&str> {
    url.split_once("://")?.1.split('/').next()?.rsplit('@').next()
}

/// By project: held by the request that may show its question, `true` once that is over.
pub type Turns = Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<bool>>>>>;

/// The desktop's end: what one connection is asked for, until it is `closed`.
#[derive(Default)]
pub struct Logins {
    pub closed: CancellationToken,
    turns: Turns,
    /// By request ID, from whichever comes first: the request, or that nobody waits for it.
    waited: Mutex<HashMap<u64, CancellationToken>>,
}

impl Logins {
    /// `turns` is shared by all connections.
    pub fn new(turns: Turns) -> Self {
        Self { turns, ..Self::default() }
    }

    fn waited(&self, id: u64) -> CancellationToken {
        self.waited.lock().entry(id).or_insert_with(|| self.closed.child_token()).clone()
    }

    pub fn dropped(&self, id: u64) {
        self.waited(id).cancel();
    }

    /// Answers the container of `project`. `outside` is a folder in no repository; `ask` shows the
    /// question while it is polled, and saves what the user says.
    pub async fn answer(
        &self,
        request: &LoginRequest,
        project: &str,
        settings: &SettingsStore,
        outside: &Path,
        ask: impl AsyncFnOnce(String) -> IdeResult<()>,
    ) -> LoginReply {
        let Some((password, url)) = asked(&request.prompt) else { return Err(String::new()) };
        let server = host(&url).unwrap_or_default();
        let decision = || {
            settings.read_effective(|s| match s.vcs.git.container_logins.get(project) {
                _ if !s.vcs.git.share_with_containers => Err(TURNED_OFF),
                Some(true) => Ok(()),
                Some(false) => Err(NOT_ALLOWED),
                None => Err(NOBODY),
            })
        };
        let settle = async {
            if !request.quiet {
                // One question at a time, in the order they came, so that it names a server that is waited for.
                let limit = Instant::now() + QUESTION_LIMIT;
                let turn = self.turns.lock().entry(project.to_owned()).or_default().clone();
                let mut over = turn.lock().await;
                if !*over && decision() == Err(NOBODY) {
                    let name = Path::new(project).file_name().unwrap_or(project.as_ref()).to_string_lossy();
                    let text =
                        format!("Allow the dev container of {name} to use your Git logins? It asks for {server} now.");
                    let said = timeout_at(limit, ask(text)).await;
                    // Answered or not, that goes for all who waited meanwhile.
                    *over = true;
                    self.turns.lock().remove(project);
                    said.unwrap_or(Ok(())).map_err(|e| e.message)?;
                }
            }
            decision()?;
            let (stop, outside, url) = (CancellationToken::new(), outside.to_owned(), url.clone());
            let _stop = stop.clone().drop_guard();
            let lookup = tokio::task::spawn_blocking(move || ide_vcs::saved_login(&outside, &url, &stop));
            let login = timeout(HELPER_LIMIT, lookup).await.map_err(|_| HELPER_HANGS)?.map_err(|e| e.to_string())?;
            // As it is now: the user may have changed it during the lookup.
            decision()?;
            let login = login.map_err(|e| e.message)?;
            let (user, secret) = login.ok_or_else(|| format!("Your computer has no saved Git login for {server}."))?;
            Ok(if password { secret } else { user })
        };
        // A login nobody waits for any more is thrown away, and so is its question.
        let reply = self.waited(request.id).run_until_cancelled(settle).await;
        self.waited.lock().remove(&request.id);
        reply.unwrap_or(Err(String::new()))
    }
}

// ---- in the container -------------------------------------------------------

#[cfg(unix)]
pub use container::{add_identity, run_askpass, serve, set_up};

#[cfg(unix)]
mod container {
    use super::*;
    use crate::Host;
    use crate::rpc::PeerHandle;
    use ide_jsonrpc::Peer;
    use ide_vcs::LOGIN_PROGRAM;
    use std::collections::BTreeMap;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

    static NEXT: AtomicU64 = AtomicU64::new(0);
    const SOCKET: &str = "git-login.sock";
    const MAX_REQUEST: u64 = 16 << 10;
    /// Longer than the desktop's own limits: for one that hangs.
    const LIMIT: Duration = Duration::from_secs(300);
    const NOT_CONNECTED: &str =
        "OpenIDEA is not connected to this container, so your computer's Git logins are not available.";

    /// The server's private folder. Only in a dev container the desktop started.
    fn folder(base: &Path) -> Option<PathBuf> {
        std::env::var_os(crate::environment::LIFECYCLE_DONE_ENV)?;
        Some(crate::daemon::host_paths(base).ok()?.socket.parent()?.to_owned())
    }

    /// Gives everything this process starts Git's way to the desktop, unless it gets another askpass
    /// program from its container or project. Call at startup, before any other thread reads the
    /// environment.
    pub fn set_up(base: &Path) {
        let Some(program) = folder(base).map(|dir| dir.join(LOGIN_PROGRAM)) else { return };
        if std::env::var_os("GIT_ASKPASS").is_some_and(|own| !own.is_empty() && own != *program) {
            return;
        }
        let _ = std::fs::remove_file(&program);
        if let Err(e) = std::env::current_exe().and_then(|exe| std::os::unix::fs::symlink(exe, &program)) {
            return tracing::warn!("Git logins: {e}");
        }
        // SAFETY: documented to run at startup before any other thread reads the environment.
        unsafe { std::env::set_var("GIT_ASKPASS", &program) };
    }

    /// Gives the container the desktop's name and email where it has none: at the top of the first
    /// global file Git reads, so that what the container says itself, always or for some folders, counts.
    pub fn add_identity(identity: &BTreeMap<String, String>) -> IdeResult<()> {
        static ONE: Mutex<()> = Mutex::new(());
        let _one = ONE.lock();
        let home = dirs::home_dir().unwrap_or_default();
        let has = |args: &[&str]| config(&home, args).0 != Some(1);
        let mut top = String::new();
        for (key, value) in identity.iter().filter(|(key, _)| !has(&["--get", key])) {
            let value = value.replace('\\', r"\\").replace('"', "\\\"").replace('\n', r"\n");
            top += &format!("[user]\n\t{} = \"{value}\"\n", key.trim_start_matches("user."));
        }
        // The system's file is read before ours: what it says for some folders would not count. And with
        // GIT_CONFIG_GLOBAL, Git doesn't read ours.
        if top.is_empty()
            || std::env::var_os("GIT_CONFIG_GLOBAL").is_some()
            || has(&["--system", "--includes", "--get-regexp", r"^includeif\."])
        {
            return Ok(());
        }
        let xdg = std::env::var_os("XDG_CONFIG_HOME").filter(|dir| !dir.is_empty());
        let xdg = xdg.map_or_else(|| home.join(".config"), PathBuf::from).join("git/config");
        let file = if xdg.exists() { xdg } else { home.join(".gitconfig") };
        let own = if file.exists() { std::fs::read(&file)? } else { Vec::new() };
        let own = own.strip_prefix("\u{feff}".as_bytes()).unwrap_or(&own);
        ide_vfs::write_atomic(&file, &[top.as_bytes(), own].concat()).map(drop)
    }

    /// The connected desktop window whose project holds `folder` most closely, else one of them.
    fn window_of(host: &Host, peers: &dyn PeerHandle, folder: &Path) -> Option<Peer> {
        let desktop = |w: &String| ide_pair::scope_of(w).is_none() && Host::is_project_window(w);
        let windows = host.windows().into_iter().filter(desktop).filter_map(|window| {
            let peer = peers.desktop_of(&window).filter(|peer| !peer.is_closed())?;
            let root = host.project(&window).ok()?.root.clone();
            Some((folder.starts_with(&root).then(|| root.components().count()), window, peer))
        });
        windows.max_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1))).map(|(_, _, peer)| peer)
    }

    /// Answers this container's Git on the private socket.
    pub fn serve(base: &Path, host: Arc<Host>, peers: Arc<dyn PeerHandle>) {
        let Some(path) = folder(base).map(|dir| dir.join(SOCKET)) else { return };
        let _ = std::fs::remove_file(&path);
        let listener = match tokio::net::UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(e) => return tracing::warn!("Git logins: {}: {e}", path.display()),
        };
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue;
                };
                let (host, peers) = (host.clone(), peers.clone());
                tokio::spawn(async move {
                    let (read, mut write) = stream.into_split();
                    let mut read = tokio::io::BufReader::new(read.take(MAX_REQUEST));
                    let mut line = String::new();
                    let got = timeout(Duration::from_secs(10), read.read_line(&mut line)).await;
                    let request = got.ok().and_then(|_| serde_json::from_str::<LoginRequest>(&line).ok());
                    let Some(mut request) = request else { return };
                    request.id = NEXT.fetch_add(1, Ordering::Relaxed);
                    let reply: LoginReply = match window_of(&host, peers.as_ref(), &request.folder) {
                        None => Err(NOT_CONNECTED.into()),
                        Some(peer) => tokio::select! {
                            reply = peer.request(GIT_LOGIN_REQUEST, &request, None) => reply.unwrap_or_else(|e| {
                                Err(if peer.is_closed() { NOT_CONNECTED.into() } else { e.to_string() })
                            }),
                            // Git is gone, or the desktop hangs.
                            _ = timeout(LIMIT, read.read_u8()) => {
                                let _ = peer.notify(GIT_LOGIN_DROPPED, request.id);
                                Err("OpenIDEA did not answer.".into())
                            }
                        },
                    };
                    let reply = serde_json::to_string(&reply).unwrap_or_default();
                    let _ = write.write_all(format!("{reply}\n").as_bytes()).await;
                });
            }
        });
    }

    /// `git config` in `folder`: its exit code and output.
    fn config(folder: &Path, args: &[&str]) -> (Option<i32>, String) {
        let out = Command::new("git").arg("config").args(args).current_dir(folder).stderr(Stdio::null()).output();
        out.map_or((None, String::new()), |out| (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned()))
    }

    /// Whether a credential helper of the container's may apply to `url`. Git gives a login that
    /// worked to all of those, to keep it.
    fn has_helper(url: &str) -> bool {
        let name = |url: &str| host(url).map(|host| host.split(':').next().unwrap_or_default().to_ascii_lowercase());
        let (code, helpers) = config(Path::new("."), &["-z", "--get-regexp", r"^credential\.(.*\.)?helper$"]);
        // 1: there is none.
        code != Some(1)
            && (code != Some(0)
                || helpers.split('\0').filter_map(|entry| entry.split_once('\n')).any(|(key, helper)| {
                    let server = key.strip_prefix("credential.").and_then(|key| key.strip_suffix(".helper"));
                    let other = server.and_then(name).is_some_and(|n| !n.contains('*') && Some(n) != name(url));
                    !helper.is_empty() && !other
                }))
    }

    /// Git's askpass program, when this process was started as one: prints the answer, or says why
    /// there is none, and Git goes on as if there were no such program.
    pub fn run_askpass() -> Option<i32> {
        let mut args = std::env::args_os();
        let program = PathBuf::from(args.next()?);
        if program.file_name()? != LOGIN_PROGRAM {
            return None;
        }
        let prompt = args.next().unwrap_or_default();
        let quiet = std::env::var(ide_core::process::ASKPASS_SILENT_ENV).is_ok_and(|v| v == "1");
        // The container's own way to be asked, which GIT_ASKPASS stands before.
        let own = match config(Path::new("."), &["--type=path", "--get", "core.askPass"]) {
            (Some(0), own) => Some(own.trim_end().into()),
            _ => std::env::var_os("SSH_ASKPASS"),
        };
        if let Some(own) = own.filter(|own| !quiet && !own.is_empty())
            && let Ok(status) = Command::new(own).arg(&prompt).status()
        {
            return Some(status.code().unwrap_or(1));
        }
        let prompt = prompt.to_string_lossy().into_owned();
        if asked(&prompt).is_none_or(|(_, url)| has_helper(&url)) {
            return Some(1);
        }
        let folder = std::env::current_dir().unwrap_or_default();
        let reply = client(&program.with_file_name(SOCKET), &LoginRequest { id: 0, prompt, folder, quiet });
        match reply.unwrap_or_else(|_| Err(NOT_CONNECTED.into())) {
            Ok(answer) => println!("{answer}"),
            Err(reason) => {
                if !quiet && !reason.is_empty() {
                    eprintln!("{reason}");
                }
                return Some(1);
            }
        }
        Some(0)
    }

    /// Waits as long as the server does: each turn there has its limit.
    fn client(socket: &Path, request: &LoginRequest) -> std::io::Result<LoginReply> {
        let mut stream = std::os::unix::net::UnixStream::connect(socket)?;
        writeln!(stream, "{}", serde_json::to_string(request)?)?;
        let mut line = String::new();
        BufReader::new(stream.take(1 << 20)).read_line(&mut line)?;
        Ok(serde_json::from_str(&line)?)
    }
}
