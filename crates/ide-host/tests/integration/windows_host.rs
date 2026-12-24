//! `openidea-server --attach` started as sshd on a Windows host starts it: by cmd, or by the
//! PowerShell set as its `DefaultShell`, in the home folder, and in a job that ends with the
//! connection.

use ide_core::process::Job;
use ide_host::rpc::{self, Invoke, ServerInfo};
use ide_jsonrpc::{NoopHandler, Peer};
use ide_ssh::windows::LoginShell;
use serde_json::{Value, json};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

const PROGRAM: &str = ".openidea/server/1.2.3/ab12/openidea-server.exe";
const OTHER_BUILD: &str = ".openidea/server/1.2.3/cd34/openidea-server.exe";

async fn request<T: serde::de::DeserializeOwned>(peer: &Peer, method: &str, params: Value) -> T {
    tokio::time::timeout(Duration::from_secs(60), peer.request(method, params, None))
        .await
        .unwrap_or_else(|_| panic!("timed out: {method}"))
        .unwrap_or_else(|e| panic!("{method}: {e:?}"))
}

async fn invoke(peer: &Peer, cmd: &str, args: Value) -> Value {
    request(peer, "invoke", serde_json::to_value(Invoke { window: "main".into(), cmd: cmd.into(), args }).unwrap())
        .await
}

struct Sshd {
    home: tempfile::TempDir,
    shell: [&'static str; 2],
    login: LoginShell,
}

struct Connection {
    peer: Peer,
    job: Job,
    relay: tokio::process::Child,
}

impl Connection {
    /// As sshd does when the client is gone.
    async fn drop_by_network(mut self) {
        self.peer.kill();
        assert!(self.job.terminate());
        tokio::time::timeout(Duration::from_secs(30), self.relay.wait()).await.expect("the relay ends").unwrap();
    }
}

impl Sshd {
    fn new(shell: [&'static str; 2]) -> Self {
        let home = tempfile::Builder::new().prefix("home ü ").tempdir().unwrap();
        let server = std::fs::read(env!("CARGO_BIN_EXE_openidea-server")).unwrap();
        for (program, extra) in [(PROGRAM, &b""[..]), (OTHER_BUILD, b"another build")] {
            let exe = home.path().join(program);
            std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
            std::fs::write(exe, [&server, extra].concat()).unwrap();
        }
        let mut sshd = Self { home, shell, login: LoginShell::Cmd };
        let probed = sshd.command(LoginShell::PROBE).stdin(Stdio::null()).output().unwrap();
        sshd.login = LoginShell::from_probe(&String::from_utf8_lossy(&probed.stdout));
        assert_eq!(sshd.login == LoginShell::Cmd, shell[0] == "cmd", "{probed:?}");
        sshd
    }

    fn command(&self, line: &str) -> Command {
        let mut cmd = Command::new(self.shell[0]);
        cmd.arg(self.shell[1]).raw_arg(line).current_dir(self.home.path());
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped());
        cmd.env("OPENIDEA_SERVER_HOME", self.server_home()).env("OPENIDEA_SERVER_IDLE_TIMEOUT_SECONDS", "120");
        cmd
    }

    fn server_home(&self) -> PathBuf {
        self.home.path().join("server-home")
    }

    async fn connect(&self, program: &str, args: &str) -> Connection {
        let command = self.command(&self.login.home_command(program, args));
        let mut relay = tokio::process::Command::from(command).kill_on_drop(true).spawn().unwrap();
        let job = Job::for_pid(relay.id().unwrap()).expect("a job for the connection");
        let peer = Peer::connect(relay.stdout.take().unwrap(), relay.stdin.take().unwrap(), Arc::new(NoopHandler));
        let init = json!({ "version": rpc::PROTOCOL_VERSION, "client": "test.main" });
        let info: ServerInfo = request(&peer, "initialize", init).await;
        assert_eq!(info.os, "windows");
        assert!(info.idle_policy.is_some(), "the backend outlives the connection");
        Connection { peer, job, relay }
    }
}

async fn stop(connection: Connection) {
    let _: Value = request(&connection.peer, "shutdown", Value::Null).await;
    tokio::time::timeout(Duration::from_secs(60), connection.peer.closed()).await.expect("the backend stops");
}

async fn keeps_working_after_a_lost_connection(shell: [&'static str; 2]) {
    let sshd = Sshd::new(shell);
    let project = sshd.home.path().join("app ü");
    std::fs::create_dir_all(&project).unwrap();
    // Every byte a text-mode or code-page conversion on the way would change.
    let text = "ü 漢字 \u{1f600}\n\tend\n".repeat(20_000);
    std::fs::write(project.join("a.txt"), &text).unwrap();
    std::fs::write(project.join("b.py"), "print(1)\n").unwrap();

    let first = sshd.connect(PROGRAM, "--attach ~").await;
    let opened = invoke(&first.peer, "open_project", json!({ "path": project })).await;
    let root = opened["root"].as_str().unwrap();
    assert_eq!(ide_ssh::windows::native_path(root).as_deref(), Some(root), "a drive path with `/`");
    let read = invoke(&first.peer, "fs_read_text", json!({ "path": format!("{root}/a.txt") })).await;
    assert!(read.as_str() == Some(text.as_str()), "the file arrives unchanged");
    let doc = invoke(&first.peer, "doc_open", json!({ "path": format!("{root}/b.py") })).await;
    let edit = json!({
        "doc": doc["id"], "baseVersion": doc["version"],
        "changes": { "changes": [{ "from": 0, "to": 0, "insert": "# unsaved\n" }] }
    });
    invoke(&first.peer, "doc_edit", edit).await;
    let terminal = json!({
        "options": {
            "cwd": root, "shell": "cmd.exe", "args": [], "env": {}, "cols": 80, "rows": 24, "shellIntegration": false
        },
        "onOutput": { "$channel": 1 }
    });
    let terminal = invoke(&first.peer, "term_spawn", terminal).await;
    let instance = invoke(&first.peer, "host_instance", json!({})).await;
    first.drop_by_network().await;

    let again = sshd.connect(PROGRAM, "--attach ~").await;
    assert_eq!(invoke(&again.peer, "host_instance", json!({})).await, instance, "the same backend");
    invoke(&again.peer, "open_project", json!({ "path": project })).await;
    let reopened = invoke(&again.peer, "doc_open", json!({ "path": format!("{root}/b.py") })).await;
    assert!(reopened["text"].as_str().unwrap().starts_with("# unsaved\n"));
    let terminals = invoke(&again.peer, "term_list", json!({})).await;
    assert_eq!(terminals[0]["id"], terminal["id"], "{terminals}");

    // Another build is refused, and says why, unless it is told to replace this one.
    let line = sshd.login.home_command(OTHER_BUILD, "--attach ~");
    let refused = tokio::process::Command::from(sshd.command(&line)).stdin(Stdio::null()).output();
    let refused = tokio::time::timeout(Duration::from_secs(60), refused).await.expect("refused in time").unwrap();
    assert!(!refused.status.success());
    let output = String::from_utf8_lossy(&refused.stdout);
    assert!(output.contains(rpc::OTHER_BUILD_BUSY), "{refused:?}");

    let replacing = sshd.connect(OTHER_BUILD, "--attach ~ --replace").await;
    assert_ne!(invoke(&replacing.peer, "host_instance", json!({})).await, instance);
    assert!(invoke(&replacing.peer, "term_list", json!({})).await.as_array().unwrap().is_empty());
    stop(replacing).await;
    let run = sshd.server_home().join("run");
    let left = std::fs::read_dir(run).unwrap().flatten().any(|f| f.path().extension().is_some_and(|e| e == "sock"));
    assert!(!left, "a stopped backend removes its endpoint");
}

#[tokio::test(flavor = "multi_thread")]
async fn cmd_attaches_to_a_backend_that_outlives_the_connection() {
    keeps_working_after_a_lost_connection(["cmd", "/c"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn powershell_attaches_to_a_backend_that_outlives_the_connection() {
    keeps_working_after_a_lost_connection(["powershell", "-c"]).await;
}

/// The same over the OpenSSH server of this machine, whose job the backend has to leave.
/// `OPENIDEA_TEST_SSH_USER` logs in with the key file `OPENIDEA_TEST_SSH_KEY`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs an OpenSSH server on this machine"]
async fn a_backend_outlives_its_real_ssh_connection() {
    use ide_core::remote_settings::{SshAuth, SshConfiguration};
    use ide_ssh::{SshFiles, SshManager, windows};

    let tmp = tempfile::tempdir().unwrap();
    let files = SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None };
    let ssh = SshManager::with_files(tmp.path().join("secrets.json"), files);
    ssh.set_configs(vec![SshConfiguration {
        id: "sshd".into(),
        host: "127.0.0.1".into(),
        user: std::env::var("OPENIDEA_TEST_SSH_USER").unwrap(),
        auth: SshAuth::KeyPair,
        key_file: std::env::var("OPENIDEA_TEST_SSH_KEY").unwrap(),
        ..Default::default()
    }]);
    let _ = ssh.session("sshd").await;
    ssh.trust_host("sshd").await.unwrap();
    let session = ssh.session("sshd").await.unwrap();

    let home =
        session.exec_raw(&windows::powershell_command("[Console]::Write($env:USERPROFILE)"), None).await.unwrap();
    let exe = format!("{}/{PROGRAM}", home.stdout_str().trim());
    let fs = ide_ssh::sftp::SftpFs::new(session.sftp().await.unwrap());
    let server = std::fs::read(env!("CARGO_BIN_EXE_openidea-server")).unwrap();
    fs.write(&windows::drive_path(&exe).unwrap(), &server, None).await.unwrap();
    fs.close().await;
    let probed = session.exec_raw(LoginShell::PROBE, None).await.unwrap();
    let command = LoginShell::from_probe(&probed.stdout_str()).home_command(PROGRAM, "--attach ~");
    eprintln!("{command}");

    drop(session);
    let mut instances = Vec::new();
    for _ in 0..2 {
        let session = ssh.session("sshd").await.unwrap();
        let (reader, writer) = tokio::io::split(session.exec_stream_raw(&command).await.unwrap());
        let peer = Peer::connect_with_output(reader, writer, Arc::new(NoopHandler), |line| eprintln!("server: {line}"));
        let init = json!({ "version": rpc::PROTOCOL_VERSION, "client": "test.main" });
        let _: ServerInfo = request(&peer, "initialize", init).await;
        instances.push(invoke(&peer, "host_instance", json!({})).await);
        if instances.len() == 2 {
            let _: Value = request(&peer, "shutdown", Value::Null).await;
            tokio::time::timeout(Duration::from_secs(60), peer.closed()).await.expect("the backend stops");
        }
        peer.kill();
        drop(session);
        assert!(ssh.release("sshd"), "the connection closes");
        // sshd ends the processes of a closed connection.
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    assert_eq!(instances[0], instances[1], "the same backend");
}
