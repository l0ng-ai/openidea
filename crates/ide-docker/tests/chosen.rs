//! The engine chosen in Settings. The choice holds for a process, so each case runs in one of its own.
#![cfg(unix)]

use ide_core::container::is_podman;
use ide_core::settings::{ContainerEngine, DockerCliSettings};
use ide_docker::{
    DockerAvailability, DockerEndpoint, availability, binary, devcontainer_cli, run_env, start, test_cli,
};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

const DOCKER: &str = r#"case "$*" in
--version) echo Docker version 29.1.3, build 1;;
*Client.Version*) echo 29.1.3;;
*) echo "can't evaluate field" >&2; exit 1;;
esac"#;
/// Podman gives its file name as its name.
const PODMAN: &str = r#"case "$*" in
--version) echo "$(basename "$0") version 5.7.0";;
*Client.Version*) echo 5.7.0;;
--help) echo Manage pods, containers and images; echo; echo Usage:;;
*) exit 1;;
esac"#;
const COMPOSE: &str = r#"case "$*" in
--version) echo podman version 5.7.0; echo podman-compose version 1.6.0;;
*) echo "usage: podman-compose [-h]";;
esac"#;

fn script(path: &Path, text: &str) {
    // Moved into place: a test may be asking for it.
    let new = path.with_extension("new");
    std::fs::write(&new, format!("#!/bin/sh\necho \"$*\" >> '{}.calls'\n{text}\n", path.display())).unwrap();
    std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::rename(new, path).unwrap();
}

fn calls(path: &Path) -> usize {
    std::fs::read_to_string(format!("{}.calls", path.display())).unwrap_or_default().lines().count()
}

fn own_process(test: &str, body: impl FnOnce(&Path)) {
    if let Some(dir) = std::env::var_os("OPENIDEA_TEST_ENGINES") {
        return body(Path::new(&dir));
    }
    let dir = tempfile::tempdir().unwrap();
    script(&dir.path().join("docker"), DOCKER);
    script(&dir.path().join("podman"), PODMAN);
    let run = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture"])
        .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
        .env("OPENIDEA_TEST_ENGINES", dir.path())
        .env("XDG_CONFIG_HOME", dir.path())
        .env_remove("OPENIDEA_DOCKER")
        .status();
    assert!(run.unwrap().success());
}

fn settings(engine: ContainerEngine, path: impl AsRef<Path>) -> DockerCliSettings {
    DockerCliSettings { engine, executable: path.as_ref().to_str().unwrap().into() }
}

fn needs_restart(saved: &DockerCliSettings) -> bool {
    ide_docker::detect(ContainerEngine::Auto, saved).restart
}

const DEFAULT: DockerEndpoint = DockerEndpoint::Default;

/// The one reason every caller gets.
fn reason() -> String {
    let reason = binary(&DEFAULT).unwrap_err().message;
    assert_eq!(run_env(&DEFAULT).unwrap_err().message, reason);
    assert_eq!(devcontainer_cli().unwrap_err().message, reason);
    assert_eq!(availability(&DEFAULT), DockerAvailability::Unusable { message: reason.clone() });
    reason
}

#[test]
fn the_choice_is_for_the_default_connection() {
    own_process("the_choice_is_for_the_default_connection", |dir| {
        let podman = dir.join("podman-5.7");
        script(&podman, PODMAN);
        start(&settings(ContainerEngine::Podman, &podman));
        start(&settings(ContainerEngine::Docker, ""));
        assert_eq!(binary(&DEFAULT).unwrap(), podman);
        assert!(is_podman(&podman) && !is_podman(&dir.join("docker")));
        assert_eq!(run_env(&DEFAULT).unwrap()["OPENIDEA_DOCKER"], podman.to_str().unwrap());
        for saved in [
            DockerEndpoint::Tcp { host: "build:2375".into(), tls_cert_dir: None },
            DockerEndpoint::Tcp { host: "build:2376".into(), tls_cert_dir: Some("/certs".into()) },
            DockerEndpoint::Socket { path: "/run/docker.sock".into() },
            DockerEndpoint::Context { name: "build".into() },
        ] {
            assert_eq!(binary(&saved).unwrap(), dir.join("docker"), "{saved:?}");
            assert!(!run_env(&saved).unwrap().contains_key("OPENIDEA_DOCKER"), "{saved:?}");
        }
    });
}

#[test]
fn an_engine_is_what_it_answers_not_what_it_is_called() {
    own_process("an_engine_is_what_it_answers_not_what_it_is_called", |dir| {
        let test = |name: &str, text: &str| {
            script(&dir.join(name), text);
            test_cli(&settings(ContainerEngine::Podman, dir.join(name))).map_err(|e| e.message)
        };
        assert_eq!(test("podman-remote-static-linux_amd64", PODMAN).unwrap(), "Podman 5.7.0");
        assert_eq!(test("engine", &format!("echo Emulating >&2\necho Emulating\n{PODMAN}")).unwrap(), "Podman 5.7.0");
        std::fs::create_dir(dir.join("other")).unwrap();
        assert_eq!(test("other/podman", DOCKER).unwrap(), "Docker 29.1.3");
        assert!(test("podman-compose", COMPOSE).unwrap_err().contains("is neither"));
        assert!(test("something", "echo hello").unwrap_err().contains("is neither"));
        // A command on PATH.
        assert_eq!(test_cli(&settings(ContainerEngine::Podman, "podman")).unwrap(), "Podman 5.7.0");
        assert!(test_cli(&settings(ContainerEngine::Podman, "podman-9")).is_err());
    });
}

#[test]
fn a_failure_is_told_in_the_engines_own_words_and_never_empty() {
    own_process("a_failure_is_told_in_the_engines_own_words_and_never_empty", |dir| {
        let podman = dir.join("podman");
        script(&podman, "echo 'Failed to obtain podman configuration:' >&2\necho 'toml: line 2' >&2\nexit 1");
        start(&settings(ContainerEngine::Podman, ""));
        let said = reason();
        assert_eq!(
            said,
            format!(
                "{} could not be started: Failed to obtain podman configuration: toml: line 2. Check Settings › Docker",
                podman.display()
            )
        );
        for (text, expected) in [
            ("exit 1", "podman failed without a message."),
            ("kill -9 $$", "podman failed without a message."),
            ("echo Blocked by company policy; exit 1", "Blocked by company policy"),
        ] {
            script(&podman, text);
            assert!(reason().contains(expected), "{text}");
            // Names itself, then fails.
            script(&podman, &format!("case \"$*\" in *Client.Version*) {text};; esac\n{PODMAN}"));
            let said = test_cli(&settings(ContainerEngine::Podman, "")).unwrap_err().message;
            assert!(said.contains(expected), "{text}: {said}");
        }
    });
}

#[test]
fn only_an_answer_is_kept() {
    own_process("only_an_answer_is_kept", |dir| {
        let podman = dir.join("later/podman");
        start(&settings(ContainerEngine::Podman, &podman));
        let expected = format!("{} was not found. Check Settings › ", podman.display());
        assert!(reason().starts_with(&expected));
        std::fs::create_dir(dir.join("later")).unwrap();
        script(&podman, "exit 1");
        assert!(reason().contains("failed without a message"));
        script(&podman, PODMAN);
        assert_eq!(binary(&DEFAULT).unwrap(), podman);
        let asked = calls(&podman);
        assert!(binary(&DEFAULT).is_ok() && run_env(&DEFAULT).is_ok());
        assert_eq!(calls(&podman), asked);
        // Moved away by an update, then back.
        std::fs::remove_file(&podman).unwrap();
        assert!(reason().starts_with(&expected));
        script(&podman, PODMAN);
        assert_eq!(binary(&DEFAULT).unwrap(), podman);
    });
}

/// On macOS and Windows Podman always runs in a machine.
#[test]
fn podman_with_its_machine_off_is_not_running() {
    own_process("podman_with_its_machine_off_is_not_running", |dir| {
        let off = "Cannot connect to Podman. Please verify your connection";
        script(&dir.join("podman"), &format!("[ \"$1\" = version ] && {{ echo {off} >&2; exit 125; }}\n{PODMAN}"));
        assert_eq!(test_cli(&settings(ContainerEngine::Podman, "")).unwrap_err().message, off);
        start(&settings(ContainerEngine::Podman, ""));
        assert_eq!(availability(&DEFAULT), DockerAvailability::DaemonDown { message: off.into(), context: None });
        assert_eq!(binary(&DEFAULT).unwrap(), dir.join("podman"));
        script(&dir.join("podman"), PODMAN);
        assert_eq!(test_cli(&settings(ContainerEngine::Podman, "")).unwrap(), "Podman 5.7.0");
    });
}

/// What Podman 5.7 prints while the machine at port 36565 is off.
const UNREACHABLE: &str = "Cannot connect to Podman. Please verify your connection to the Linux system using `podman system connection list`, or try `podman machine init` and `podman machine start` to manage a new Linux VM
Error: unable to connect to Podman socket: failed to connect: dial tcp 127.0.0.1:36565: connect: connection refused: ssh://core@127.0.0.1:36565/run/user/1000/podman/podman.sock";

/// Podman as on macOS and Windows: it reaches its engine only through the machine `work`, which is off.
fn podman_with_a_stopped_machine(dir: &Path) {
    std::fs::write(dir.join("said"), UNREACHABLE).unwrap();
    std::fs::write(dir.join("list"), "0").unwrap();
    let podman = format!(
        r#"case "$*" in
"machine list --format json") echo '[{{"Name":"work","Running":false,"Starting":false,"Port":36565}}]'; exit $(cat '{0}/list');;
version\ *|*\ version\ *|container\ stop*) cat '{0}/said' >&2; exit 125;;
esac
{PODMAN}"#,
        dir.display()
    );
    script(&dir.join("podman"), &podman);
}

fn machine_calls(dir: &Path) -> Vec<String> {
    let calls = std::fs::read_to_string(dir.join("podman.calls")).unwrap_or_default();
    calls.lines().filter(|call| call.starts_with("machine")).map(str::to_owned).collect()
}

#[test]
fn a_stopped_podman_machine_is_named_whoever_asks() {
    own_process("a_stopped_podman_machine_is_named_whoever_asks", |dir| {
        let machines = dir.join("containers/podman/machine/qemu");
        std::fs::create_dir_all(&machines).unwrap();
        std::fs::write(machines.join("work.json"), "{}").unwrap();
        podman_with_a_stopped_machine(dir);
        start(&settings(ContainerEngine::Podman, ""));
        let off = "The Podman machine 'work' is not running";
        assert_eq!(availability(&DEFAULT), DockerAvailability::Unusable { message: off.into() });
        let stop = ide_docker::container_op(&DEFAULT, &["web".into()], ide_docker::ContainerOp::Stop);
        assert_eq!(stop.unwrap_err().message, off);
        assert!(machine_calls(dir).iter().all(|call| call == "machine list --format json"), "started unasked");
        // A list that failed names nothing, whatever it printed.
        std::fs::write(dir.join("list"), "125").unwrap();
        assert!(matches!(availability(&DEFAULT), DockerAvailability::DaemonDown { .. }));
        let stop = ide_docker::container_op(&DEFAULT, &["web".into()], ide_docker::ContainerOp::Stop);
        assert_eq!(stop.unwrap_err().message, UNREACHABLE);
    });
}

/// Also when Podman left a lock or a folder where a machine was.
#[test]
fn without_a_machine_nothing_changes() {
    own_process("without_a_machine_nothing_changes", |dir| {
        std::fs::create_dir_all(dir.join("containers/podman/machine/qemu/old.json")).unwrap();
        std::fs::write(dir.join("containers/podman/machine/qemu/old.lock"), "").unwrap();
        podman_with_a_stopped_machine(dir);
        start(&settings(ContainerEngine::Podman, ""));
        let first = UNREACHABLE.lines().next().unwrap().to_owned();
        assert_eq!(availability(&DEFAULT), DockerAvailability::DaemonDown { message: first, context: None });
        let stop = ide_docker::container_op(&DEFAULT, &["web".into()], ide_docker::ContainerOp::Stop);
        assert_eq!(stop.unwrap_err().message, UNREACHABLE);
        assert!(run_env(&DEFAULT).is_ok() && devcontainer_cli().is_ok());
        assert_eq!(machine_calls(dir), [""; 0]);
    });
}

#[test]
fn another_program_at_the_same_path_is_noticed() {
    own_process("another_program_at_the_same_path_is_noticed", |dir| {
        let engine = dir.join("engine");
        script(&engine, DOCKER);
        start(&settings(ContainerEngine::Docker, &engine));
        assert_eq!(binary(&DEFAULT).unwrap(), engine);
        assert!(!is_podman(&engine));
        script(&engine, PODMAN);
        assert_eq!(binary(&DEFAULT).unwrap(), engine);
        assert!(is_podman(&engine));
        script(&engine, "echo hello");
        assert!(reason().contains("engine is neither Docker nor Podman."));
    });
}

#[test]
fn a_relative_path_is_refused_everywhere() {
    own_process("a_relative_path_is_refused_everywhere", |dir| {
        std::env::set_current_dir(dir).unwrap();
        std::fs::create_dir("tools").unwrap();
        script(Path::new("tools/podman"), PODMAN);
        let relative = settings(ContainerEngine::Podman, "tools/podman");
        start(&relative);
        assert!(reason().starts_with("tools/podman is not a full path or a command on PATH."));
        assert_eq!(test_cli(&relative).unwrap_err().message, reason());
    });
}

#[test]
fn a_slow_engine_is_waited_for_once() {
    own_process("a_slow_engine_is_waited_for_once", |dir| {
        let podman = dir.join("podman");
        script(&podman, &format!("[ \"$1\" = --version ] && sleep 6\n{PODMAN}"));
        start(&settings(ContainerEngine::Podman, ""));
        let asked = Instant::now();
        std::thread::scope(|s| {
            for _ in 0..20 {
                s.spawn(|| assert_eq!(devcontainer_cli().unwrap(), (podman.clone(), true)));
            }
        });
        assert!(asked.elapsed() < Duration::from_secs(12), "{:?}", asked.elapsed());
        assert_eq!(calls(&podman), 2);
    });
}

#[test]
fn docker_without_its_command_is_no_worse_than_auto() {
    own_process("docker_without_its_command_is_no_worse_than_auto", |dir| {
        use std::io::{BufRead, BufReader, Write};
        std::fs::remove_file(dir.join("docker")).unwrap();
        if ["/usr/bin/docker", "/usr/local/bin/docker", "/snap/bin/docker"].iter().any(|p| Path::new(p).exists()) {
            eprintln!("skipped: Docker is installed");
            return;
        }
        let daemon = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        // SAFETY: no other thread of this process reads the environment now.
        unsafe { std::env::set_var("DOCKER_HOST", format!("tcp://{}", daemon.local_addr().unwrap())) };
        std::thread::spawn(move || {
            for mut stream in daemon.incoming().flatten() {
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
                while lines.next().is_some_and(|line| !line.unwrap().is_empty()) {}
                let body = r#"{"Version":"29.1.3"}"#;
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len());
            }
        });
        assert_eq!(test_cli(&settings(ContainerEngine::Auto, "")).unwrap(), "Docker 29.1.3");
        assert!(test_cli(&settings(ContainerEngine::Docker, "/old/docker")).is_err());
        start(&settings(ContainerEngine::Docker, ""));
        assert!(matches!(availability(&DEFAULT), DockerAvailability::Ready { .. }));
        assert!(run_env(&DEFAULT).unwrap_err().message.starts_with("docker was not found."));
    });
}

#[test]
fn nothing_found_says_what_was_looked_for() {
    own_process("nothing_found_says_what_was_looked_for", |dir| {
        std::fs::remove_file(dir.join("docker")).unwrap();
        let installed = ["/usr/bin/docker", "/usr/local/bin/docker", "/snap/bin/docker", "/usr/bin/podman"];
        if installed.iter().chain(&["/var/run/docker.sock"]).any(|p| Path::new(p).exists()) {
            eprintln!("skipped: Docker or Podman is installed");
            return;
        }
        let auto = || test_cli(&settings(ContainerEngine::Auto, "")).unwrap_err().message;
        // Podman is there, but an address is set, and nobody answers at it.
        // SAFETY: no other thread of this process reads the environment now.
        unsafe { std::env::set_var("DOCKER_HOST", "tcp://127.0.0.1:1") };
        assert!(auto().contains("Podman is installed, but the chosen connection, DOCKER_HOST"), "{}", auto());
        let DockerAvailability::DaemonDown { message, .. } = availability(&DEFAULT) else { panic!() };
        assert!(message.contains("127.0.0.1:1"), "{message}");
        // SAFETY: as above.
        unsafe { std::env::remove_var("DOCKER_HOST") };
        std::fs::remove_file(dir.join("podman")).unwrap();
        assert_eq!(auto(), "Docker or Podman executable not found on PATH");
        assert_eq!(availability(&DEFAULT), DockerAvailability::NotInstalled);
        assert_eq!(ide_docker::snapshot(&DEFAULT).availability, DockerAvailability::NotInstalled);
        // A saved connection names its own address.
        let saved = DockerEndpoint::Socket { path: "/none.sock".into() };
        assert!(matches!(availability(&saved), DockerAvailability::DaemonDown { .. }));
        start(&settings(ContainerEngine::Docker, ""));
        assert_eq!(reason(), "docker was not found. Check Settings › Docker");
    });
}

#[test]
fn test_names_the_version_it_reached() {
    own_process("test_names_the_version_it_reached", |dir| {
        script(&dir.join("docker"), &format!("case \"$*\" in *Server.Version*) echo 24.0.9; exit;; esac\n{DOCKER}"));
        assert_eq!(test_cli(&settings(ContainerEngine::Docker, "")).unwrap(), "Docker 24.0.9");
    });
}

#[test]
fn openidea_docker_wins() {
    own_process("openidea_docker_wins", |dir| {
        start(&settings(ContainerEngine::Podman, ""));
        // SAFETY: no other thread of this process reads the environment now.
        unsafe { std::env::set_var("OPENIDEA_DOCKER", dir.join("docker")) };
        assert_eq!(binary(&DEFAULT).unwrap(), dir.join("docker"));
        assert_eq!(test_cli(&settings(ContainerEngine::Podman, "")).unwrap(), "Docker 29.1.3");
        assert!(!needs_restart(&settings(ContainerEngine::Docker, "")));
    });
}

#[test]
fn only_another_choice_needs_a_restart() {
    own_process("only_another_choice_needs_a_restart", |_| {
        let podman = settings(ContainerEngine::Podman, "");
        assert!(needs_restart(&podman));
        assert!(!needs_restart(&settings(ContainerEngine::Auto, "/left/over")));
        start(&podman);
        assert!(!needs_restart(&podman));
        assert!(needs_restart(&settings(ContainerEngine::Podman, "/other")));
        assert!(needs_restart(&settings(ContainerEngine::Auto, "")));
    });
}
