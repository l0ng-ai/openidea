//! A swarm member's branch on another machine and back, through an in-process SSH server that
//! runs commands here with its own home folder.

use ide_agent::machines::{Machines, RemoteLaunch};
use ide_core::remote_settings::{SshAuth, SshConfiguration};
use ide_core::settings::{AgentSwarmSettings, SwarmMachineSettings};
use ide_host::swarm_machines::SshMachines;
use ide_ssh::{SshFiles, SshManager};
use std::collections::BTreeMap;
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
    let tmp = ide_core::canonicalize(tmp.path()).unwrap();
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_repo_path_borrows_objects_and_remove_dir_cleans_up_safely() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = ide_core::canonicalize(tmp.path()).unwrap();
    let home = tmp.join("remote home");
    std::fs::create_dir_all(&home).unwrap();
    let port = {
        let home = home.clone();
        ide_ssh::testing::sshd_with_process(tmp.join("sftp"), move |command| {
            let mut cmd = tokio::process::Command::new("/bin/sh");
            cmd.arg("-c").arg(command).env("HOME", &home).env("SHELL", "/bin/sh").env("GIT_CONFIG_NOSYSTEM", "1");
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

    // Local repository and a pre-existing full clone on the remote host.
    let local_repo = tmp.join("local-repo");
    std::fs::create_dir_all(&local_repo).unwrap();
    git(&local_repo, &["init", "-q", "-b", "main"]);
    git(&local_repo, &["config", "user.name", "Swarm Test"]);
    git(&local_repo, &["config", "user.email", "swarm@example.com"]);
    let base_sha = commit(&local_repo, "base.txt", "shared history\n");

    let remote_clone = home.join("repos/my repo");
    std::fs::create_dir_all(remote_clone.parent().unwrap()).unwrap();
    git(&tmp, &["clone", "-q", "--no-local", local_repo.to_str().unwrap(), remote_clone.to_str().unwrap()]);
    // Leave an uncommitted edit in the remote clone to verify Swarm never touches it.
    std::fs::write(remote_clone.join("dirty.txt"), "keep me\n").unwrap();

    let remote_repo_setting = Arc::new(parking_lot::Mutex::new(Some("~/repos/my repo".to_owned())));
    let machines = {
        let cfg = config.clone();
        let setting = remote_repo_setting.clone();
        SshMachines::new(
            ssh,
            Box::new(move || {
                let swarm = AgentSwarmSettings {
                    machines: BTreeMap::from([(
                        "box".into(),
                        SwarmMachineSettings {
                            enabled: true,
                            parallel: 4,
                            excluded_agents: Vec::new(),
                            remote_repo_path: setting.lock().clone(),
                        },
                    )]),
                    member_models: BTreeMap::new(),
                    member_efforts: BTreeMap::new(),
                };
                (vec![cfg.clone()], swarm)
            }),
        )
    };

    // 1. Checkout a branch at the shared commit: zero objects need to be transferred.
    let worktree = tmp.join("wt-api");
    git(&local_repo, &["worktree", "add", "-q", "-b", "agent/api", worktree.to_str().unwrap()]);
    let there = machines.checkout("box", &worktree, "agent/api").await.unwrap();
    let there_path = Path::new(&there);
    assert_eq!(git(there_path, &["rev-parse", "HEAD"]), base_sha);
    assert_eq!(std::fs::read_to_string(there_path.join("base.txt")).unwrap(), "shared history\n");

    let swarm_repo = there_path.parent().unwrap().parent().unwrap().join("repo");
    let alternates = std::fs::read_to_string(swarm_repo.join(".git/objects/info/alternates")).unwrap();
    let expected_objects = ide_core::canonicalize(remote_clone.join(".git/objects")).unwrap();
    assert!(
        alternates.lines().any(|line| Path::new(line) == expected_objects),
        "alternates should point to remote clone objects: {alternates:?}"
    );
    // Because the base commit was borrowed, `$base/repo` itself owns 0 objects (count == 0, in-pack == 0).
    let counts = git(&swarm_repo, &["count-objects", "-v"]);
    assert!(counts.contains("count: 0"), "expected 0 loose objects in swarm repo: {counts}");
    assert!(counts.contains("in-pack: 0"), "expected 0 packed objects in swarm repo: {counts}");

    // 2. A new local commit on top of the shared base pushes incrementally (base stays borrowed).
    let local_new = commit(&worktree, "delta.txt", "only delta\n");
    machines.push("box", &worktree, vec!["agent/api".into()]).await.unwrap();
    assert_eq!(git(&swarm_repo, &["rev-parse", "refs/swarm/heads/agent/api"]), local_new);
    // Remote clone was not modified.
    assert_eq!(std::fs::read_to_string(remote_clone.join("dirty.txt")).unwrap(), "keep me\n");
    assert!(!remote_clone.join("delta.txt").exists());

    // 3. Remote commit pulls back cleanly.
    let there2 = machines.checkout("box", &worktree, "agent/api").await.unwrap();
    let remote_made = commit(Path::new(&there2), "from-remote.txt", "ok\n");
    assert!(machines.pull("box", &there2, "agent/api", &worktree).await.unwrap());
    assert_eq!(git(&worktree, &["rev-parse", "HEAD"]), remote_made);

    // 4. `remove_dir` removes managed worktrees and scratch folders, and rejects outside paths.
    let task_id = uuid::Uuid::new_v4().simple().to_string();
    let scratch = machines.scratch_dir("box", &task_id).await.unwrap();
    assert!(Path::new(&scratch).is_dir());
    machines.remove_dir("box", &scratch).await.unwrap();
    assert!(!Path::new(&scratch).exists(), "scratch dir should be removed");
    let untracked = there_path.join("uncommitted.txt");
    std::fs::write(&untracked, "still in use").unwrap();
    assert!(machines.remove_dir("box", &there2).await.is_err());
    assert!(untracked.exists());
    std::fs::remove_file(untracked).unwrap();
    machines.remove_dir("box", &there2).await.unwrap();
    assert!(!Path::new(&there2).exists(), "remote worktree should be removed");
    assert!(
        machines.remove_dir("box", remote_clone.to_str().unwrap()).await.is_err(),
        "must refuse removing paths outside ~/.openidea/swarm"
    );
    assert!(remote_clone.exists(), "user remote clone must stay intact");

    // 5. Missing or shallow remote_repo_path falls back cleanly without breaking checkout.
    let shallow_remote = home.join("repos/shallow-clone");
    git(
        &tmp,
        &["clone", "-q", "--depth=1", "--no-local", local_repo.to_str().unwrap(), shallow_remote.to_str().unwrap()],
    );
    *remote_repo_setting.lock() = Some(shallow_remote.to_string_lossy().into_owned());
    let local_other = tmp.join("local-other");
    std::fs::create_dir_all(&local_other).unwrap();
    git(&local_other, &["init", "-q", "-b", "main"]);
    git(&local_other, &["config", "user.name", "Swarm Test"]);
    git(&local_other, &["config", "user.email", "swarm@example.com"]);
    let other_sha = commit(&local_other, "other.txt", "fallback\n");
    let other_remote = machines.checkout("box", &local_other, "main").await.unwrap();
    let other_path = Path::new(&other_remote);
    assert_eq!(git(other_path, &["rev-parse", "HEAD"]), other_sha);
    let other_alt = other_path.parent().unwrap().parent().unwrap().join("repo/.git/objects/info/alternates");
    assert!(!other_alt.exists(), "shallow remote clone must not be attached as alternates");

    // 6. Once the path no longer applies, the managed repository copies what it borrowed: the
    // clone can then go away.
    *remote_repo_setting.lock() = None;
    let cleared = commit(&worktree, "cleared.txt", "own objects\n");
    machines.push("box", &worktree, vec!["agent/api".into()]).await.unwrap();
    let alternates_file = swarm_repo.join(".git/objects/info/alternates");
    let attached = std::fs::read_to_string(&alternates_file).unwrap_or_default();
    assert!(!attached.lines().any(|line| Path::new(line) == expected_objects), "still borrowing: {attached:?}");
    std::fs::rename(&remote_clone, home.join("repos/moved away")).unwrap();
    git(&swarm_repo, &["fsck", "--connectivity-only", "--no-dangling"]);
    assert_eq!(git(&swarm_repo, &["rev-parse", "refs/swarm/heads/agent/api"]), cleared);
    let after = tmp.join("wt-after");
    git(&local_repo, &["worktree", "add", "-q", "-b", "agent/after", after.to_str().unwrap()]);
    let there_after = machines.checkout("box", &after, "agent/after").await.unwrap();
    assert_eq!(git(Path::new(&there_after), &["rev-parse", "HEAD"]), base_sha);

    // 7. A clone deleted while still configured: what was borrowed from it is sent again.
    let main_tip = commit(&local_repo, "main.txt", "on main\n");
    let second = home.join("repos/second");
    git(&tmp, &["clone", "-q", "--no-local", local_repo.to_str().unwrap(), second.to_str().unwrap()]);
    *remote_repo_setting.lock() = Some(second.to_string_lossy().into_owned());
    let wt_second = tmp.join("wt-second");
    git(&local_repo, &["worktree", "add", "-q", "-b", "agent/second", wt_second.to_str().unwrap()]);
    let there_second = machines.checkout("box", &wt_second, "agent/second").await.unwrap();
    assert_eq!(git(Path::new(&there_second), &["rev-parse", "HEAD"]), main_tip);
    std::fs::remove_dir_all(&second).unwrap();
    let next = commit(&wt_second, "next.txt", "after the clone went\n");
    machines.push("box", &wt_second, vec!["agent/second".into()]).await.unwrap();
    let there_second = machines.checkout("box", &wt_second, "agent/second").await.unwrap();
    assert_eq!(git(Path::new(&there_second), &["rev-parse", "HEAD"]), next);
    assert_eq!(std::fs::read_to_string(Path::new(&there_second).join("main.txt")).unwrap(), "on main\n");
    git(&swarm_repo, &["fsck", "--connectivity-only", "--no-dangling"]);
}
