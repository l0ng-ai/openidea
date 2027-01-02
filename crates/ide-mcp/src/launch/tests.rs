use super::*;
use std::net::{Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const LEFT: &str = "OPENIDEA_TEST_LEFT";

/// Not a test of its own: a server's process, which stays while its caller holds its stdin.
#[test]
#[ignore = "started by the tests below"]
fn process_that_stays_while_its_stdin_is_open() {
    let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
    if let Some(left) = std::env::var_os(LEFT) {
        std::fs::write(left, "").unwrap();
    }
}

fn this_test_binary(args: &[&str]) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(args);
    command
}

fn staying() -> Command {
    this_test_binary(&["--ignored", "--exact", "launch::tests::process_that_stays_while_its_stdin_is_open"])
}

struct Computer {
    tmp: tempfile::TempDir,
    /// How often a process was started.
    starts: Arc<AtomicUsize>,
    /// The socket of the server that runs.
    server: Arc<Mutex<Option<TcpListener>>>,
}

impl Computer {
    fn new() -> Self {
        Self { tmp: tempfile::tempdir().unwrap(), starts: Arc::default(), server: Arc::default() }
    }

    fn discovery(&self) -> PathBuf {
        crate::discovery_path(self.tmp.path())
    }

    fn launcher(&self, command: impl Fn() -> Command + Send + Sync + 'static) -> Launcher {
        let starts = self.starts.clone();
        let command = move || {
            starts.fetch_add(1, Ordering::AcqRel);
            Ok(command())
        };
        Launcher { retry_after: Duration::ZERO, ..Launcher::new(Box::new(command)) }
    }

    fn started(&self) -> usize {
        self.starts.load(Ordering::Acquire)
    }

    /// A server that listens, as far as its discovery file and its port tell.
    fn serve(&self) {
        *self.server.lock().unwrap() = Some(serve(&self.discovery()));
    }
}

fn serve(discovery: &Path) -> TcpListener {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let server = Discovery {
        address: Ipv4Addr::LOCALHOST.into(),
        port: listener.local_addr().unwrap().port(),
        token: "t".into(),
        pid: std::process::id(),
        version: String::new(),
    };
    server.write(discovery).unwrap();
    listener
}

/// Starts a server of its own a moment after `launcher`'s process, as another client does.
fn serve_soon(discovery: PathBuf, server: Arc<Mutex<Option<TcpListener>>>) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        *server.lock().unwrap() = Some(serve(&discovery));
    });
}

#[tokio::test]
async fn messages_that_arrive_together_start_one_process() {
    let computer = Computer::new();
    let (discovery, server) = (computer.discovery(), computer.server.clone());
    let launcher = computer.launcher(move || {
        serve_soon(discovery.clone(), server.clone());
        staying()
    });
    let discovery = computer.discovery();
    let (one, two, three) = tokio::join!(
        launcher.ensure_running(&discovery),
        launcher.ensure_running(&discovery),
        launcher.ensure_running(&discovery)
    );
    assert_eq!([one, two, three], [Ok(()), Ok(()), Ok(())]);
    assert_eq!(computer.started(), 1);
}

#[tokio::test]
async fn a_process_that_another_clients_server_makes_needless_sees_its_caller_go() {
    let computer = Computer::new();
    let left = computer.tmp.path().join("left");
    let (discovery, server, mark) = (computer.discovery(), computer.server.clone(), left.clone());
    let launcher = computer.launcher(move || {
        serve_soon(discovery.clone(), server.clone());
        let mut command = staying();
        command.env(LEFT, &mark);
        command
    });
    launcher.ensure_running(&computer.discovery()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(20), async {
        while !left.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("its stdin is closed");
}

#[tokio::test]
async fn a_server_that_runs_is_used_and_one_that_crashed_is_replaced() {
    let computer = Computer::new();
    let (discovery, server) = (computer.discovery(), computer.server.clone());
    let launcher = computer.launcher(move || {
        *server.lock().unwrap() = Some(serve(&discovery));
        staying()
    });
    computer.serve();
    launcher.ensure_running(&computer.discovery()).await.unwrap();
    assert_eq!(computer.started(), 0);
    // It leaves its entry, and a process with its id exists.
    drop(computer.server.lock().unwrap().take());
    launcher.ensure_running(&computer.discovery()).await.unwrap();
    assert_eq!(computer.started(), 1);
}

#[tokio::test]
async fn a_process_that_ends_early_is_not_started_again_at_once() {
    let computer = Computer::new();
    let mut launcher = computer.launcher(|| this_test_binary(&["--list"]));
    launcher.retry_after = Duration::from_secs(600);
    let failure = launcher.ensure_running(&computer.discovery()).await.unwrap_err();
    assert!(failure.contains("ended while it started"), "{failure}");
    assert_eq!(launcher.ensure_running(&computer.discovery()).await, Err(failure));
    assert_eq!(computer.started(), 1);
    launcher.retry_after = Duration::ZERO;
    launcher.ensure_running(&computer.discovery()).await.unwrap_err();
    assert_eq!(computer.started(), 2);
}

#[tokio::test]
async fn a_program_that_cannot_run_is_not_tried_again_at_once_either() {
    let computer = Computer::new();
    let missing = computer.tmp.path().join("missing");
    let mut launcher = computer.launcher(move || Command::new(&missing));
    launcher.retry_after = Duration::from_secs(600);
    let failure = launcher.ensure_running(&computer.discovery()).await.unwrap_err();
    assert!(failure.contains("cannot start"), "{failure}");
    assert_eq!(launcher.ensure_running(&computer.discovery()).await, Err(failure));
    assert_eq!(computer.started(), 1);
}

#[tokio::test]
async fn a_slow_process_that_ended_meanwhile_is_replaced() {
    let computer = Computer::new();
    let mut launcher = computer.launcher(staying);
    launcher.ready_within = Duration::from_millis(200);
    launcher.ensure_running(&computer.discovery()).await.unwrap_err();
    let mut start = launcher.start.lock().await;
    start.child.as_mut().unwrap().kill().await.unwrap();
    drop(start);
    let failure = launcher.ensure_running(&computer.discovery()).await.unwrap_err();
    assert!(failure.contains("did not start within"), "{failure}");
    assert_eq!(computer.started(), 2);
}

#[tokio::test]
async fn a_process_that_starts_slowly_is_waited_for_again() {
    let computer = Computer::new();
    let mut launcher = computer.launcher(staying);
    launcher.ready_within = Duration::from_millis(200);
    let failure = launcher.ensure_running(&computer.discovery()).await.unwrap_err();
    assert!(failure.contains("did not start within"), "{failure}");
    launcher.ensure_running(&computer.discovery()).await.unwrap_err();
    computer.serve();
    launcher.ensure_running(&computer.discovery()).await.unwrap();
    assert_eq!(computer.started(), 1);
}

#[tokio::test]
async fn a_setting_that_refuses_is_named_until_it_is_changed() {
    let computer = Computer::new();
    let refuses = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (discovery, server, off) = (computer.discovery(), computer.server.clone(), refuses.clone());
    let launcher = Launcher::new(Box::new(move || {
        if off.load(Ordering::Acquire) {
            return Err("turn on Enable MCP server".into());
        }
        *server.lock().unwrap() = Some(serve(&discovery));
        Ok(staying())
    }));
    let refused = launcher.ensure_running(&computer.discovery()).await;
    assert_eq!(refused, Err("turn on Enable MCP server".into()));
    refuses.store(false, Ordering::Release);
    launcher.ensure_running(&computer.discovery()).await.unwrap();
}
