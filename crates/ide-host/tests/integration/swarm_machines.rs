//! A swarm member's branch on another machine and back, through an in-process SSH server that
//! runs commands here with its own home folder.

use ide_agent::machines::{Machines, RemoteLaunch};
use ide_core::remote_settings::{SshAuth, SshConfiguration};
use ide_host::swarm_machines::SshMachines;
use ide_ssh::{SshFiles, SshManager};
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn commit(dir: &Path, file: &str, text: &str) -> String {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-q", "-m", &format!("add {file}")]);
    git(dir, &["rev-parse", "HEAD"])
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_member_branch_goes_to_another_machine_and_its_commits_come_back() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = dunce::canonicalize(tmp.path()).unwrap();
    let home = tmp.join("box's home");
    std::fs::create_dir_all(&home).unwrap();
    // Cover a non-POSIX login shell where installed, including paths and arguments with quotes.
    let shell = ide_core::tool_path::find_command("fish", &std::env::var_os("PATH").unwrap_or_default(), &tmp)
        .unwrap_or_else(|| if Path::new("/bin/zsh").exists() { "/bin/zsh" } else { "/bin/sh" }.into());
    let port = {
        let home = home.clone();
        ide_ssh::testing::sshd_with_process(tmp.join("sftp"), move |command| {
            let mut cmd = tokio::process::Command::new("/bin/sh");
            cmd.arg("-c").arg(command).env("HOME", &home).env("SHELL", &shell).env("GIT_CONFIG_NOSYSTEM", "1");
            Some(cmd)
        })
        .await
    };
    let ssh = Arc::new(SshManager::with_files(
        tmp.join("secrets.json"),
        SshFiles { known_hosts: tmp.join("known_hosts"), config: None },
    ));
    let config = SshConfiguration {
        id: "box".into(),
        name: "Build box".into(),
        host: "127.0.0.1".into(),
        port: Some(port),
        user: "dev".into(),
        auth: SshAuth::Password,
        save_secret: true,
        ..Default::default()
    };
    ssh.set_configs(vec![config.clone()]);
    ide_ssh::secrets::testing::use_memory_store();
    ssh.set_secret("box", Some("secret".into()), true).unwrap();
    assert!(ssh.session("box").await.is_err(), "unknown host key first");
    ssh.trust_host("box").await.unwrap();
    let machines = SshMachines::new(ssh, Box::new(move || (vec![config.clone()], Default::default())));
    assert_eq!(machines.list()[0].handle(), "build-box");

    let task = uuid::Uuid::new_v4().simple().to_string();
    let scratch = machines.scratch_dir("box", &task).await.unwrap();
    assert!(Path::new(&scratch).starts_with(&home));
    assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);
    std::fs::write(Path::new(&scratch).join("notes"), "research").unwrap();
    assert_eq!(machines.scratch_dir("box", &task).await.unwrap(), scratch);
    assert_eq!(std::fs::read_to_string(Path::new(&scratch).join("notes")).unwrap(), "research");

    // The project, and the member's worktree on its own branch.
    let repo = tmp.join("project");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.name", "Swarm Test"]);
    git(&repo, &["config", "user.email", "swarm@example.com"]);
    commit(&repo, "base.txt", "base\n");
    let worktree = tmp.join("worktree");
    git(&repo, &["worktree", "add", "-q", "-b", "agent/api", worktree.to_str().unwrap()]);

    let there = machines.checkout("box", &worktree, "agent/api").await.unwrap();
    let there = Path::new(&there);
    assert!(there.starts_with(&home), "{} is in the machine's home", there.display());
    assert_eq!(std::fs::read_to_string(there.join("base.txt")).unwrap(), "base\n");
    assert_eq!(git(there, &["rev-parse", "--abbrev-ref", "HEAD"]), "agent/api");
    assert_eq!(git(there, &["config", "user.email"]), "swarm@example.com", "commits there are the user's");
    {
        use std::os::unix::fs::PermissionsExt;
        let base = there.parent().and_then(Path::parent).unwrap();
        let mode = std::fs::metadata(base).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "only the account there reads the copies: {mode:o}");
    }

    // The agent there commits; the commit comes to the worktree here, once.
    let made = commit(there, "api.txt", "api\n");
    assert!(machines.pull("box", there.to_str().unwrap(), "agent/api", &worktree).await.unwrap());
    assert_eq!(git(&worktree, &["rev-parse", "HEAD"]), made);
    assert_eq!(std::fs::read_to_string(worktree.join("api.txt")).unwrap(), "api\n");
    assert!(!machines.pull("box", there.to_str().unwrap(), "agent/api", &worktree).await.unwrap());

    // Another member's branch reaches it, under swarm/heads.
    git(&repo, &["switch", "-q", "-c", "agent/web"]);
    let web = commit(&repo, "web.txt", "web\n");
    machines.push("box", &worktree, vec!["agent/web".into(), "agent/api".into()]).await.unwrap();
    assert_eq!(git(there, &["rev-parse", "swarm/heads/agent/web"]), web);

    // A depth-one clone can seed an empty machine, receive a remote commit and send another update.
    let shallow = tmp.join("shallow");
    git(&tmp, &["clone", "-q", "--depth=1", "--no-local", repo.to_str().unwrap(), shallow.to_str().unwrap()]);
    git(&shallow, &["switch", "-q", "-c", "agent/research"]);
    git(&shallow, &["config", "user.name", "Swarm Test"]);
    git(&shallow, &["config", "user.email", "swarm@example.com"]);
    let remote = machines.checkout("box", &shallow, "agent/research").await.unwrap();
    let remote = Path::new(&remote);
    assert_eq!(git(remote, &["rev-parse", "--is-shallow-repository"]), "true");
    assert_eq!(git(remote, &["rev-parse", "HEAD"]), web);
    let sha = commit(remote, "shallow.txt", "new work");
    assert!(machines.pull("box", remote.to_str().unwrap(), "agent/research", &shallow).await.unwrap());
    assert_eq!(git(&shallow, &["rev-parse", "HEAD"]), sha);
    let next = commit(&shallow, "next.txt", "next");
    machines.push("box", &shallow, vec!["agent/research".into()]).await.unwrap();
    assert_eq!(git(remote, &["rev-parse", "swarm/heads/agent/research"]), next);

    // Programs on its PATH, and one started there with its stdio here.
    assert!(machines.has_program("box", "git").await.unwrap());
    assert!(!machines.has_program("box", "no-such-agent-cli").await.unwrap());
    let greeting = r"it's $HOME and two backslashes: \\";
    let secret = r#"{"mcpServers":{"Swarm":{"headers":{"Authorization":"Bearer it's secret"}}}}"#;
    let launched = machines
        .launch(
            "box",
            RemoteLaunch {
                program: "sh".into(),
                args: vec![
                    "-c".into(),
                    r#"pwd; printf '%s\n' "$GREETING" "$1"; cat "$1"; echo; cat"#.into(),
                    "agent".into(),
                    RemoteLaunch::file_arg("mcp.json"),
                ],
                env: vec![("GREETING".into(), greeting.into()), ("NOT A NAME".into(), "x".into())],
                cwd: there.to_string_lossy().into_owned(),
                files: vec![("mcp.json".into(), secret.into())],
            },
        )
        .await
        .unwrap();
    let (mut stdin, mut stdout) = (launched.stdin, launched.stdout);
    stdin.write_all(b"echoed\n").await.unwrap();
    stdin.shutdown().await.unwrap();
    drop(stdin);
    let mut out = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), stdout.read_to_string(&mut out)).await.unwrap().unwrap();
    // Credentials reach it in a private file there, which goes when it ends.
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[0], there.display().to_string());
    assert_eq!(lines[1], greeting);
    let file = Path::new(lines[2]);
    assert!(file.starts_with(home.join(".openidea/swarm/run")), "{}", file.display());
    assert_eq!(&lines[3..], [secret, "echoed"]);
    assert!(!file.parent().unwrap().exists(), "its folder is removed when it ends");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_machine_that_cannot_be_reached_answers_at_once_until_asked_again() {
    // A host that takes connections and drops them: every SSH handshake fails there.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    {
        let attempts = attempts.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                drop(stream);
            }
        });
    }
    let tmp = tempfile::tempdir().unwrap();
    let ssh = Arc::new(SshManager::with_files(
        tmp.path().join("secrets.json"),
        SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None },
    ));
    let config = SshConfiguration {
        id: "box".into(),
        name: "Build box".into(),
        host: "127.0.0.1".into(),
        port: Some(port),
        user: "dev".into(),
        auth: SshAuth::Password,
        ..Default::default()
    };
    ssh.set_configs(vec![config.clone()]);
    let machines = SshMachines::new(ssh, Box::new(move || (vec![config.clone()], Default::default())));
    let tried = || attempts.load(std::sync::atomic::Ordering::SeqCst);

    let first = machines.has_program("box", "claude").await.unwrap_err();
    assert!(first.message.starts_with("Build box can't be reached"), "{first:?}");
    let after_first = tried();
    assert!(after_first >= 1);
    // The scheduler asks again on its next pass: the answer comes without a new connection.
    let again = machines.pull("box", "/srv/work", "agent/api", tmp.path()).await.unwrap_err();
    assert_eq!(again.message, first.message);
    assert_eq!(tried(), after_first);
    // The user asks (Check Agents, a move): it connects again.
    machines.retry("box");
    assert!(machines.has_program("box", "claude").await.is_err());
    assert!(tried() > after_first);
}
