//! Resident javac processes (`java/java-build`, `ai.openidea.javac.Server`): one JVM per JDK
//! and JVM options, kept warm between builds, compiling independent source sets concurrently.
use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};

const DEFAULT_MAX_HEAP: &str = "-Xmx2G";
const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(180);

fn sets_heap_limit(arg: &str) -> bool {
    if arg.starts_with("-Xmx") {
        return true;
    }
    let Some(name) = arg.strip_prefix("-XX:") else { return false };
    let name = name.split_once('=').map_or(name, |(n, _)| n).trim_start_matches(['+', '-']);
    matches!(name, "MaxHeapSize" | "MaxRAM" | "MaxRAMPercentage" | "MaxRAMFraction")
}

fn picks_collector(arg: &str) -> bool {
    arg.strip_prefix("-XX:+Use").is_some_and(|name| name.ends_with("GC"))
}

/// Adds the IDE's own options to the project's before they become part of the server pool key.
/// The JVM takes the last of most options given twice, but refuses two collectors, and the
/// limits of [`sets_heap_limit`] don't replace each other.
pub(crate) fn with_ide_options(mut args: Vec<String>, options: &[String], heap_mb: Option<u32>) -> Vec<String> {
    for replaces in [sets_heap_limit, picks_collector] {
        if options.iter().any(|arg| replaces(arg)) {
            args.retain(|arg| !replaces(arg));
        }
    }
    args.extend(options.iter().cloned());
    if let Some(mb) = heap_mb.filter(|&n| n > 0) {
        args.retain(|arg| !sets_heap_limit(arg));
        args.push(format!("-Xmx{mb}m"));
    }
    args
}

/// The JVM options that can change what annotation processors do, not only how fast.
pub(super) fn semantic_jvm_args(args: &[String]) -> Vec<String> {
    args.iter().filter(|a| !sets_heap_limit(a) && !picks_collector(a) && !a.starts_with("-Xm")).cloned().collect()
}

/// Bounds the resident compiler's heap while keeping the JVM's default tiered JIT and
/// multi-threaded collector for build throughput; explicit options in `user` (from
/// `.mvn/jvm.config` and the settings) win, and the idle reaper reclaims memory after inactivity.
fn effective_jvm_args(user: &[String]) -> Vec<String> {
    let mut args = Vec::with_capacity(user.len() + 2);
    if !user.iter().any(|a| sets_heap_limit(a)) {
        args.push(DEFAULT_MAX_HEAP.to_owned());
    }
    if !user.iter().any(|a| a.starts_with("-Dfile.encoding=")) {
        args.push("-Dfile.encoding=UTF-8".to_owned());
    }
    args.extend(user.iter().cloned());
    args
}

const EXITED_STARTING: &str = "The javac process exited while starting";

/// The status of a process whose output ended, within a second.
fn exit_status(child: &mut Child) -> Option<std::process::ExitStatus> {
    for _ in 0..20 {
        if let Some(status) = child.try_wait().ok()? {
            return Some(status);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

/// Reads the server's stderr all along, so it never blocks on a full pipe, and keeps its start:
/// why the JVM didn't come up.
struct Stderr {
    text: Arc<Mutex<Vec<u8>>>,
    ended: mpsc::Receiver<()>,
}

impl Stderr {
    const KEPT: usize = 2048;

    fn follow(mut pipe: impl Read + Send + 'static) -> IdeResult<Self> {
        let text = Arc::new(Mutex::new(Vec::new()));
        let (done, ended) = mpsc::channel();
        let kept = text.clone();
        std::thread::Builder::new()
            .name("javac-stderr".into())
            .spawn(move || {
                let mut buffer = [0; 1024];
                while let Ok(n) = pipe.read(&mut buffer) {
                    if n == 0 {
                        break;
                    }
                    let mut kept = kept.lock().unwrap();
                    let room = Self::KEPT.saturating_sub(kept.len()).min(n);
                    kept.extend_from_slice(&buffer[..room]);
                }
                let _ = done.send(());
            })
            .map_err(|e| IdeError::internal(e.to_string()))?;
        Ok(Self { text, ended })
    }

    /// What a server that failed to start wrote.
    fn text(&self) -> String {
        let _ = self.ended.recv_timeout(Duration::from_secs(1));
        String::from_utf8_lossy(&self.text.lock().unwrap()).trim().to_owned()
    }
}

/// A message of the server about one request.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum Reply {
    Diagnostic {
        severity: String,
        path: Option<PathBuf>,
        /// 1-based.
        line: Option<u32>,
        /// 0-based UTF-16.
        column: Option<u32>,
        end_line: Option<u32>,
        end_column: Option<u32>,
        code: Option<String>,
        message: String,
    },
    /// A class (or resource) file javac wrote, and the source it came from.
    Output {
        path: PathBuf,
        source: Option<PathBuf>,
    },
    /// A source file an annotation processor wrote.
    Generated {
        path: PathBuf,
        source: Option<PathBuf>,
    },
    /// The classes and packages a source imports from (`a.B` for `import static a.B.c`).
    Imports {
        path: PathBuf,
        names: Vec<String>,
    },
    /// The packages javac listed on the class path; `opaque` when something also read it otherwise.
    Lookups {
        packages: Vec<String>,
        opaque: bool,
    },
    /// The answer to [`JavacServer::inspect`].
    Libraries {
        packages: BTreeMap<String, String>,
    },
    OutputText {
        text: String,
    },
    Done {
        success: bool,
        cancelled: bool,
    },
}

#[derive(Debug, Serialize)]
struct Request<'a> {
    id: u64,
    op: &'static str,
    options: &'a [String],
    sources: &'a [PathBuf],
    encoding: Option<&'a str>,
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    packages: &'a [String],
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    libraries: &'a [PathBuf],
}

impl<'a> Request<'a> {
    fn new(op: &'static str, options: &'a [String]) -> Self {
        Request { id: 0, op, options, sources: &[], encoding: None, packages: &[], libraries: &[] }
    }
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub struct ServerKey {
    pub java_home: PathBuf,
    /// Options of the compiler's JVM (`.mvn/jvm.config`: `--add-opens` for processors).
    pub jvm_args: Vec<String>,
}

type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Reply>>>>;

struct Activity {
    in_flight: usize,
    last_used: Instant,
}

pub struct JavacServer {
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    pending: Pending,
    alive: Arc<AtomicBool>,
    activity: Mutex<Activity>,
    next: AtomicU64,
    pub version: String,
}

impl JavacServer {
    fn start(jar: &Path, key: &ServerKey) -> IdeResult<Self> {
        let java = key.java_home.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" });
        let mut cmd = Command::new(&java);
        cmd.args(effective_jvm_args(&key.jvm_args))
            .arg("-cp")
            .arg(jar)
            .arg("ai.openidea.javac.Server")
            .env("JAVA_HOME", &key.java_home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        ide_core::process::prepare(&mut cmd);
        ide_core::process::own_group(&mut cmd);
        let mut child =
            cmd.spawn().map_err(|e| IdeError::unavailable(format!("Cannot start javac ({}): {e}", java.display())))?;
        let stdin = child.stdin.take().expect("piped");
        let stdout = child.stdout.take().expect("piped");
        let stderr = Stderr::follow(child.stderr.take().expect("piped"))?;
        let pending: Pending = Arc::default();
        let alive = Arc::new(AtomicBool::new(true));
        let (ready_tx, ready_rx) = mpsc::channel::<Result<String, String>>();
        {
            let (pending, alive) = (pending.clone(), alive.clone());
            std::thread::Builder::new()
                .name("javac-server".into())
                .spawn(move || {
                    let mut ready = Some(ready_tx);
                    for line in BufReader::new(stdout).lines() {
                        let Ok(line) = line else { break };
                        let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
                        match value.get("kind").and_then(|k| k.as_str()) {
                            Some("ready") => {
                                let version = value.get("version").and_then(|v| v.as_str()).unwrap_or("").to_owned();
                                if let Some(ready) = ready.take() {
                                    let _ = ready.send(Ok(version));
                                }
                                continue;
                            }
                            Some("fatal") => {
                                let message = value.get("message").and_then(|v| v.as_str()).unwrap_or("").to_owned();
                                if let Some(ready) = ready.take() {
                                    let _ = ready.send(Err(message));
                                }
                                continue;
                            }
                            _ => {}
                        }
                        let Some(id) = value.get("id").and_then(|v| v.as_u64()) else { continue };
                        let Ok(reply) = serde_json::from_value::<Reply>(value) else { continue };
                        let done = matches!(reply, Reply::Done { .. });
                        let mut pending = pending.lock().unwrap();
                        if let Some(tx) = pending.get(&id) {
                            let _ = tx.send(reply);
                        }
                        if done {
                            pending.remove(&id);
                        }
                    }
                    alive.store(false, Ordering::SeqCst);
                    // Requests still waiting learn that the server is gone.
                    for (_, tx) in pending.lock().unwrap().drain() {
                        let _ = tx.send(Reply::Diagnostic {
                            severity: "error".into(),
                            path: None,
                            line: None,
                            column: None,
                            end_line: None,
                            end_column: None,
                            code: None,
                            message: "The javac process exited".into(),
                        });
                        let _ = tx.send(Reply::Done { success: false, cancelled: false });
                    }
                    if let Some(ready) = ready.take() {
                        let _ = ready.send(Err(EXITED_STARTING.into()));
                    }
                })
                .map_err(|e| IdeError::internal(e.to_string()))?;
        }
        let version = match ready_rx.recv_timeout(Duration::from_secs(60)) {
            Ok(Ok(version)) => version,
            Ok(Err(mut message)) => {
                // Its output ended, so it is exiting: the code says more than the kill's would.
                let status = (message == EXITED_STARTING).then(|| exit_status(&mut child)).flatten();
                ide_core::process::kill_tree(&mut child);
                if let Some(status) = status {
                    message = format!("{message} ({status})");
                }
                let stderr = stderr.text();
                if !stderr.is_empty() {
                    message = format!("{message}: {stderr}");
                }
                return Err(IdeError::unavailable(format!("Cannot start javac ({}): {message}", java.display())));
            }
            Err(_) => {
                ide_core::process::kill_tree(&mut child);
                return Err(IdeError::unavailable(format!("javac ({}) did not start", java.display())));
            }
        };
        Ok(JavacServer {
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending,
            alive,
            activity: Mutex::new(Activity { in_flight: 0, last_used: Instant::now() }),
            next: AtomicU64::new(1),
            version,
        })
    }

    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn touch(&self) {
        self.activity.lock().unwrap().last_used = Instant::now();
    }

    fn idle_elapsed(&self) -> Option<Duration> {
        let activity = self.activity.lock().unwrap();
        (activity.in_flight == 0).then(|| activity.last_used.elapsed())
    }

    fn send(&self, value: &impl Serialize) -> IdeResult<()> {
        let mut line = serde_json::to_vec(value).map_err(|e| IdeError::internal(e.to_string()))?;
        line.push(b'\n');
        let mut stdin = self.stdin.lock().unwrap();
        stdin.write_all(&line).and_then(|()| stdin.flush()).map_err(|e| IdeError::internal(format!("javac: {e}")))
    }

    /// Compiles `sources` with javac `options`, passing each reply to `on_reply`, until the
    /// compilation ends. Cancelling stops javac at its next phase.
    pub fn compile(
        &self,
        options: &[String],
        sources: &[PathBuf],
        encoding: Option<&str>,
        cancel: &CancellationToken,
        on_reply: impl FnMut(&Reply),
    ) -> IdeResult<bool> {
        self.request(Request { sources, encoding, ..Request::new("compile", options) }, cancel, on_reply)
    }

    /// Fingerprints what `libraries`, the entries of the `-classpath` in `options` the IDE doesn't
    /// compile, hold of each of `packages`. A package without a certain answer is left out.
    pub fn inspect(
        &self,
        options: &[String],
        packages: &[String],
        libraries: &[PathBuf],
        cancel: &CancellationToken,
    ) -> IdeResult<BTreeMap<String, String>> {
        let mut found = BTreeMap::new();
        let request = Request { packages, libraries, ..Request::new("inspect", options) };
        self.request(request, cancel, |reply| {
            if let Reply::Libraries { packages } = reply {
                found.clone_from(packages);
            }
        })?;
        Ok(found)
    }

    fn request(
        &self,
        request: Request<'_>,
        cancel: &CancellationToken,
        mut on_reply: impl FnMut(&Reply),
    ) -> IdeResult<bool> {
        struct CompileGuard<'a>(&'a JavacServer);
        impl Drop for CompileGuard<'_> {
            fn drop(&mut self) {
                let mut activity = self.0.activity.lock().unwrap();
                activity.in_flight = activity.in_flight.saturating_sub(1);
                activity.last_used = Instant::now();
            }
        }
        {
            let mut activity = self.activity.lock().unwrap();
            activity.in_flight += 1;
            activity.last_used = Instant::now();
        }
        let _guard = CompileGuard(self);
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(e) = self.send(&Request { id, ..request }) {
            self.pending.lock().unwrap().remove(&id);
            return Err(e);
        }
        let mut cancelled = false;
        loop {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(reply) => {
                    if let Reply::Done { success, cancelled: stopped } = reply {
                        if stopped || cancelled {
                            return Err(IdeError::cancelled());
                        }
                        return Ok(success);
                    }
                    on_reply(&reply);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if cancel.is_cancelled() && !cancelled {
                        cancelled = true;
                        let _ = self.send(&serde_json::json!({ "op": "cancel", "id": id }));
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(IdeError::internal("The javac process exited"));
                }
            }
        }
    }
}

impl Drop for JavacServer {
    fn drop(&mut self) {
        let _ = self.send(&serde_json::json!({ "op": "exit" }));
        let mut child = self.child.lock().unwrap();
        for _ in 0..20 {
            if child.try_wait().ok().flatten().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        ide_core::process::kill_tree(&mut child);
    }
}

struct PoolState {
    servers: HashMap<ServerKey, Arc<JavacServer>>,
    reaper_running: bool,
    closed: bool,
}

struct PoolInner {
    state: Mutex<PoolState>,
    cv: Condvar,
    idle_timeout: Duration,
}

fn spawn_reaper(inner: &Arc<PoolInner>) {
    let weak: Weak<PoolInner> = Arc::downgrade(inner);
    let interval = (inner.idle_timeout / 2).clamp(Duration::from_millis(20), Duration::from_secs(30));
    let _ = std::thread::Builder::new().name("javac-pool-reaper".into()).spawn(move || {
        let Some(inner) = weak.upgrade() else { return };
        let mut retired = Vec::new();
        let mut state = inner.state.lock().unwrap();
        loop {
            if state.closed || state.servers.is_empty() {
                state.reaper_running = false;
                drop(state);
                drop(retired);
                return;
            }
            let evict: Vec<ServerKey> = state
                .servers
                .iter()
                .filter(|(_, s)| !s.alive() || s.idle_elapsed().is_some_and(|e| e >= inner.idle_timeout))
                .map(|(k, _)| k.clone())
                .collect();
            if !evict.is_empty() {
                for k in evict {
                    if let Some(s) = state.servers.remove(&k) {
                        retired.push(s);
                    }
                }
                drop(state);
                drop(retired);
                retired = Vec::new();
                state = inner.state.lock().unwrap();
                continue;
            }
            let (next, _) = inner.cv.wait_timeout(state, interval).unwrap();
            state = next;
        }
    });
}

/// The resident javac servers of one IDE process. Servers stay warm for fast repeated builds and
/// are retired after being idle so unused JVM heap does not stay pinned indefinitely.
pub struct JavacPool {
    inner: Arc<PoolInner>,
}

impl Default for JavacPool {
    fn default() -> Self {
        Self::with_idle_timeout(DEFAULT_IDLE_TIMEOUT)
    }
}

impl JavacPool {
    fn with_idle_timeout(idle_timeout: Duration) -> Self {
        Self {
            inner: Arc::new(PoolInner {
                state: Mutex::new(PoolState { servers: HashMap::new(), reaper_running: false, closed: false }),
                cv: Condvar::new(),
                idle_timeout,
            }),
        }
    }

    /// The running server for `key`, started on first use (or after it died or retired idle).
    pub fn server(&self, jar: &Path, key: &ServerKey) -> IdeResult<Arc<JavacServer>> {
        let mut state = self.inner.state.lock().unwrap();
        if let Some(server) = state.servers.get(key).filter(|s| s.alive()).cloned() {
            server.touch();
            return Ok(server);
        }
        let server = Arc::new(JavacServer::start(jar, key)?);
        let replaced = state.servers.insert(key.clone(), server.clone());
        if !state.reaper_running && !state.closed {
            state.reaper_running = true;
            spawn_reaper(&self.inner);
        }
        drop(state);
        drop(replaced);
        Ok(server)
    }

    /// Stops every server (the project closed or host exiting).
    pub fn shutdown(&self) {
        let retired: Vec<Arc<JavacServer>> = {
            let mut state = self.inner.state.lock().unwrap();
            state.servers.drain().map(|(_, s)| s).collect()
        };
        self.inner.cv.notify_all();
        drop(retired);
    }
}

impl Drop for JavacPool {
    fn drop(&mut self) {
        let retired: Vec<Arc<JavacServer>> = {
            let mut state = self.inner.state.lock().unwrap();
            state.closed = true;
            state.servers.drain().map(|(_, s)| s).collect()
        };
        self.inner.cv.notify_all();
        drop(retired);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn effective_jvm_args_adds_bounded_heap_and_encoding_defaults() {
        assert_eq!(effective_jvm_args(&[]), strings(&["-Xmx2G", "-Dfile.encoding=UTF-8"]));
    }

    #[test]
    fn heap_setting_overrides_project_limits_only_for_the_resident_compiler() {
        let project = strings(&["-Xms128m", "-Xmx2g", "-XX:MaxHeapSize=2g", "-XX:MaxRAMPercentage=40", "-Dfoo=bar"]);
        assert_eq!(with_ide_options(project.clone(), &[], None), project);
        assert_eq!(with_ide_options(project.clone(), &[], Some(0)), project);
        let args = with_ide_options(project, &[], Some(4096));
        assert_eq!(args, strings(&["-Xms128m", "-Dfoo=bar", "-Xmx4096m"]));
        let effective = effective_jvm_args(&args);
        assert_eq!(effective.iter().filter(|arg| sets_heap_limit(arg)).count(), 1);
        assert!(effective.contains(&"-Xmx4096m".to_owned()));
        assert_eq!(with_ide_options(Vec::new(), &[], Some(2048)), strings(&["-Xmx2048m"]));
    }

    #[test]
    fn vm_options_follow_the_projects_and_replace_its_heap_limit_and_collector() {
        let project = strings(&["-Xmx1g", "-XX:+UseParallelGC", "-Dfoo=bar"]);
        let with = |options: &[&str], heap| with_ide_options(project.clone(), &strings(options), heap);
        assert_eq!(
            with(&["-XX:ActiveProcessorCount=4"], None),
            strings(&["-Xmx1g", "-XX:+UseParallelGC", "-Dfoo=bar", "-XX:ActiveProcessorCount=4"]),
        );
        assert_eq!(
            with(&["-XX:+UseG1GC", "-XX:MaxRAMPercentage=30"], None),
            strings(&["-Dfoo=bar", "-XX:+UseG1GC", "-XX:MaxRAMPercentage=30"]),
        );
        // The heap size setting is the more specific of the two.
        assert_eq!(
            with(&["-Xmx3g", "-Xms1g"], Some(4096)),
            strings(&["-XX:+UseParallelGC", "-Dfoo=bar", "-Xms1g", "-Xmx4096m"]),
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_does_not_start_says_why() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let java = tmp.path().join("bin/java");
        std::fs::create_dir_all(java.parent().unwrap()).unwrap();
        std::fs::write(&java, "#!/bin/sh\necho 'Unsupported major.minor version 52.0' >&2\nexit 3\n").unwrap();
        std::fs::set_permissions(&java, std::fs::Permissions::from_mode(0o755)).unwrap();
        let key = ServerKey { java_home: tmp.path().to_path_buf(), jvm_args: vec![] };
        let error = JavacPool::default().server(Path::new("java-build.jar"), &key).err().unwrap();
        assert!(error.message.contains("exit status: 3"), "{}", error.message);
        assert!(error.message.ends_with(": Unsupported major.minor version 52.0"), "{}", error.message);
    }

    #[test]
    fn effective_jvm_args_preserves_user_overrides() {
        let args = effective_jvm_args(&strings(&[
            "-Xmx4g",
            "--add-opens",
            "jdk.compiler/com.sun.tools.javac.api=ALL-UNNAMED",
        ]));
        assert!(!args.iter().any(|a| a == "-Xmx2G"));
        assert!(args.iter().any(|a| a == "-Xmx4g"));
        assert!(args.iter().any(|a| a == "-Dfile.encoding=UTF-8"));

        let ram_pct = effective_jvm_args(&strings(&["-XX:MaxRAMPercentage=40"]));
        assert!(!ram_pct.iter().any(|a| a == "-Xmx2G"));

        let custom_gc =
            effective_jvm_args(&strings(&["-XX:+UseG1GC", "-XX:TieredStopAtLevel=2", "-Dfile.encoding=ISO-8859-1"]));
        assert_eq!(
            custom_gc,
            strings(&["-Xmx2G", "-XX:+UseG1GC", "-XX:TieredStopAtLevel=2", "-Dfile.encoding=ISO-8859-1"]),
        );
    }

    #[test]
    fn changing_and_clearing_the_heap_selects_the_matching_compiler() {
        let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) else {
            eprintln!("skipped: needs JAVA_HOME");
            return;
        };
        let jar = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../java/java-build/openidea-java-build.jar");
        let pool = JavacPool::default();
        let compiler = |heap| {
            let jvm_args = with_ide_options(strings(&["-Xmx256m"]), &[], heap);
            pool.server(&jar, &ServerKey { java_home: home.clone(), jvm_args }).unwrap()
        };
        let project = compiler(None);
        let configured = compiler(Some(512));
        assert!(!Arc::ptr_eq(&project, &configured));
        assert!(Arc::ptr_eq(&configured, &compiler(Some(512))));
        assert!(Arc::ptr_eq(&project, &compiler(None)));
        pool.shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn pool_retires_idle_servers_and_restarts_on_next_build() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let java_home = tmp.path().join("jdk");
        let bin = java_home.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let java_bin = bin.join("java");
        let log_file = tmp.path().join("invocations.log");
        // Fake `ai.openidea.javac.Server` printing args to log, emitting ready, and exiting on {"op":"exit"}.
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nprintf '{{\"kind\":\"ready\",\"version\":\"17.0.0\"}}\\n'\nwhile IFS= read -r line; do\n  case \"$line\" in *exit*) exit 0 ;; esac\ndone\n",
            log_file.display()
        );
        std::fs::write(&java_bin, script).unwrap();
        let mut perms = std::fs::metadata(&java_bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&java_bin, perms).unwrap();

        let jar = tmp.path().join("java-build.jar");
        std::fs::write(&jar, b"").unwrap();

        let pool = JavacPool::with_idle_timeout(Duration::from_millis(80));
        let key = ServerKey { java_home, jvm_args: vec![] };

        let first = pool.server(&jar, &key).unwrap();
        assert_eq!(first.version, "17.0.0");
        drop(first);

        // Wait past idle_timeout for reaper eviction.
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let count = pool.inner.state.lock().unwrap().servers.len();
            if count == 0 {
                break;
            }
            assert!(Instant::now() < deadline, "idle server was not retired by reaper");
            std::thread::sleep(Duration::from_millis(20));
        }

        // Next build starts a fresh server with bounded JVM options.
        let second = pool.server(&jar, &key).unwrap();
        assert_eq!(second.version, "17.0.0");
        drop(second);
        pool.shutdown();

        let invocations: Vec<String> = std::fs::read_to_string(&log_file).unwrap().lines().map(str::to_owned).collect();
        assert_eq!(invocations.len(), 2, "expected cold restart after idle retirement: {invocations:?}");
        assert!(invocations[0].contains("-Xmx2G"), "{}", invocations[0]);
        assert!(invocations[0].contains("-Dfile.encoding=UTF-8"), "{}", invocations[0]);
        assert!(!invocations[0].contains("UseSerialGC"), "{}", invocations[0]);
        assert!(!invocations[0].contains("TieredStopAtLevel=1"), "{}", invocations[0]);
    }
}
