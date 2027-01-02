//! API 1.28 `ssh` plugin interface: reusing IDE-managed SSH configurations and
//! system keychain credentials with per-host user consent in trusted projects.
use crate::common;

use ide_core::error::ErrorKind;
use ide_core::remote_settings::{SshAuth, SshConfiguration};
use ide_host::plugins::{Consent, HostWorkspace, PluginEvent, PluginHost};
use ide_host::{Host, HostConfig, ops};
use ide_plugin::{Invocation, Limits, Prompt};
use ide_ssh::{SshFiles, SshManager};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

const ID: &str = "test.ssh-ops";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/ssh-ops")
}

fn srv_configs(host: &str, port: Option<u16>, user: &str) -> Vec<SshConfiguration> {
    vec![
        SshConfiguration {
            id: "srv-1".into(),
            name: "Staging".into(),
            host: host.into(),
            port,
            user: user.into(),
            auth: SshAuth::Password,
            save_secret: true,
            start_directory: "/deploy".into(),
            ..Default::default()
        },
        SshConfiguration {
            id: "srv-2".into(),
            name: "Prod".into(),
            host: "10.0.0.2".into(),
            port: Some(22),
            user: "ops".into(),
            auth: SshAuth::KeyPair,
            key_file: "~/.ssh/prod_ed25519".into(),
            save_secret: true,
            ..Default::default()
        },
    ]
}

async fn host_with_sshd(tmp: &Path, exec: ide_ssh::testing::ExecFn) -> (Arc<Host>, PathBuf, u16) {
    let server_root = tmp.join("server");
    std::fs::create_dir_all(&server_root).unwrap();
    let port = ide_ssh::testing::sshd(server_root.clone(), exec).await;
    let ssh = Arc::new(SshManager::with_files(
        tmp.join("secrets.json"),
        SshFiles { known_hosts: tmp.join("known_hosts"), config: None },
    ));
    ssh.set_configs(srv_configs("127.0.0.1", Some(port), "dev"));
    ide_ssh::secrets::testing::use_memory_store();
    ssh.set_secret("srv-1", Some("secret".into()), true).unwrap();
    assert!(ssh.session("srv-1").await.is_err(), "unknown host key first");
    ssh.trust_host("srv-1").await.unwrap();

    let base = tmp.join("app");
    let mut host = Arc::new(Host::new(HostConfig { local_data_dir: tmp.join("local"), ..common::host_config(&base) }));
    let host_mut = Arc::get_mut(&mut host).unwrap();
    host_mut.ssh = ssh.clone();
    host_mut.remote = Arc::new(ide_remote::RemoteService::new(ssh, base.join("remote-cache")));
    (host, server_root, port)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_plugin_api_enforces_trust_per_host_consent_and_runs_sftp_exec() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("artifact.txt"), b"hello-deploy-payload").unwrap();

    let (host, server_root, port) = host_with_sshd(
        tmp.path(),
        Arc::new(
            |cmd| {
                if cmd.contains("big-output") { ("X".repeat(600 * 1024), 0) } else { (format!("ran:{cmd}"), 0) }
            },
        ),
    )
    .await;
    host.open_project("main", &root).unwrap();

    let inv = || Invocation { client: Some("main".into()), workspace_root: Some(root.clone()), ..Default::default() };
    let unattended = || Invocation { client: None, workspace_root: Some(root.clone()), ..Default::default() };

    let next_answer: Arc<Mutex<Option<Vec<String>>>> = Arc::new(Mutex::new(None));
    let seen_prompts: Arc<Mutex<Vec<Prompt>>> = Arc::new(Mutex::new(Vec::new()));
    let plugins_slot: Arc<Mutex<Option<Arc<PluginHost>>>> = Arc::new(Mutex::new(None));

    let sink_answer = next_answer.clone();
    let sink_prompts = seen_prompts.clone();
    let sink_host = plugins_slot.clone();
    let plugins = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins"),
            Arc::new(move |_w: Option<&str>, ev| {
                if let PluginEvent::PromptRequested { prompt_id, prompt, .. } = &ev {
                    sink_prompts.lock().unwrap().push(prompt.clone());
                    let reply = sink_answer.lock().unwrap().clone();
                    let pid = prompt_id.clone();
                    let host_ref = sink_host.lock().unwrap().clone();
                    std::thread::spawn(move || {
                        if let Some(p) = host_ref {
                            let _ = p.answer_prompt(&pid, reply);
                        }
                    });
                }
            }),
            Limits { timeout: Duration::from_secs(10), ..Default::default() },
        )
        .unwrap(),
    );
    *plugins_slot.lock().unwrap() = Some(plugins.clone());
    plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    plugins.install_from_dir(&fixture(), &Consent::all()).unwrap();

    // 1. Untrusted project: refused even with all capabilities granted.
    let (p, i) = (plugins.clone(), inv());
    let err = tokio::task::spawn_blocking(move || p.run_command(ID, "list-hosts", None, i)).await.unwrap().unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied);

    // Trust the project.
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();

    // 2. list-hosts returns sanitized metadata (never secrets or key paths).
    let (p, i) = (plugins.clone(), inv());
    let hosts_json =
        tokio::task::spawn_blocking(move || p.run_command(ID, "list-hosts", None, i)).await.unwrap().unwrap().unwrap();
    let hosts: serde_json::Value = serde_json::from_str(&hosts_json).unwrap();
    assert_eq!(hosts.as_array().unwrap().len(), 2);
    assert_eq!(hosts[0]["id"], "srv-1");
    assert_eq!(hosts[0]["name"], "Staging");
    assert_eq!(hosts[0]["auth"], "password");
    assert_eq!(hosts[1]["id"], "srv-2");
    assert_eq!(hosts[1]["auth"], "keyPair");
    assert!(!hosts_json.contains("secret"));
    assert!(!hosts_json.contains("prod_ed25519"));

    // 3. Unattended call (no client window) for an unapproved host is denied without prompting.
    let (p, i) =
        (plugins.clone(), Invocation { client: None, workspace_root: Some(root.clone()), ..Default::default() });
    let err = tokio::task::spawn_blocking(move || p.run_command(ID, "exec", None, i)).await.unwrap().unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied);
    assert!(seen_prompts.lock().unwrap().is_empty());

    // 4. "Allow once" authorizes a single call without persisting to PluginInfo.ssh_hosts.
    *next_answer.lock().unwrap() = Some(vec!["once".into()]);
    let (p, i) = (plugins.clone(), inv());
    let out_json = tokio::task::spawn_blocking(move || {
        p.run_command(ID, "exec", Some(r#"{"hostId":"srv-1","command":"echo hi","cwd":"/deploy"}"#), i)
    })
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    let out: serde_json::Value = serde_json::from_str(&out_json).unwrap();
    assert_eq!(out["exitCode"], 0);
    assert!(out["stdout"].as_str().unwrap().contains("cd /deploy || exit $?\necho hi"));
    assert_eq!(seen_prompts.lock().unwrap().len(), 1);
    assert!(matches!(
        &seen_prompts.lock().unwrap()[0],
        Prompt::SshPermission { host_id, name, allow_sftp: true, allow_exec: true, session_only: false, .. }
        if host_id == "srv-1" && name == "Staging"
    ));
    assert!(plugins.info_of(ID).unwrap().ssh_hosts.is_empty());

    // 5. "Always allow" remembers srv-1 so subsequent SFTP + exec calls do not prompt again.
    *next_answer.lock().unwrap() = Some(vec!["always".into()]);
    let (p, i) = (plugins.clone(), inv());
    let upload_json = tokio::task::spawn_blocking(move || {
        p.run_command(
            ID,
            "upload",
            Some(r#"{"hostId":"srv-1","localPath":"artifact.txt","remotePath":"/deploy/artifact.txt"}"#),
            i,
        )
    })
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    let upload: serde_json::Value = serde_json::from_str(&upload_json).unwrap();
    assert_eq!(upload["bytes"], 20);
    assert_eq!(std::fs::read(server_root.join("deploy/artifact.txt")).unwrap(), b"hello-deploy-payload");
    assert_eq!(seen_prompts.lock().unwrap().len(), 2);
    let granted_hosts = plugins.info_of(ID).unwrap().ssh_hosts;
    assert_eq!(granted_hosts.len(), 1);
    assert_eq!(granted_hosts[0].id, "srv-1");
    assert_eq!(granted_hosts[0].name, "Staging");
    assert!(!granted_hosts[0].missing);

    // Subsequent calls (stat, list-dir, mkdir, download, remove, exec) do not prompt again!
    let (p, i) = (plugins.clone(), inv());
    let stat_json = tokio::task::spawn_blocking(move || {
        p.run_command(ID, "stat", Some(r#"{"hostId":"srv-1","remotePath":"/deploy/artifact.txt"}"#), i)
    })
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    let stat: serde_json::Value = serde_json::from_str(&stat_json).unwrap();
    assert_eq!(stat["size"], 20);
    assert_eq!(stat["isDir"], false);

    let (p, i) = (plugins.clone(), inv());
    let dl_json = tokio::task::spawn_blocking(move || {
        p.run_command(
            ID,
            "download",
            Some(r#"{"hostId":"srv-1","remotePath":"/deploy/artifact.txt","localPath":"nested/sub/downloaded.txt"}"#),
            i,
        )
    })
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    let dl: serde_json::Value = serde_json::from_str(&dl_json).unwrap();
    assert_eq!(dl["bytes"], 20);
    assert_eq!(std::fs::read(root.join("nested/sub/downloaded.txt")).unwrap(), b"hello-deploy-payload");

    // Large output is bounded at 512 KiB with truncated = true.
    let (p, i) = (plugins.clone(), inv());
    let big_json = tokio::task::spawn_blocking(move || {
        p.run_command(ID, "exec", Some(r#"{"hostId":"srv-1","command":"big-output"}"#), i)
    })
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    let big: serde_json::Value = serde_json::from_str(&big_json).unwrap();
    assert_eq!(big["truncated"], true);
    assert_eq!(big["stdout"].as_str().unwrap().len(), 512 * 1024);

    // Refuses removing `/` (including normalized aliases and `~`) and refuses local sandbox escapes.
    std::fs::write(tmp.path().join("outside.txt"), b"secret-outside-project").unwrap();
    for bad_remote in ["/", "///", "/deploy/..", "~"] {
        let (p, i) = (plugins.clone(), inv());
        let args = serde_json::json!({"hostId": "srv-1", "remotePath": bad_remote}).to_string();
        let err_root = tokio::task::spawn_blocking(move || p.run_command(ID, "remove", Some(&args), i))
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(err_root.kind, ErrorKind::InvalidInput, "expected InvalidInput for remove({bad_remote:?})");
    }

    let (p, i) = (plugins.clone(), inv());
    let err_tilde_dl = tokio::task::spawn_blocking(move || {
        p.run_command(
            ID,
            "download",
            Some(r#"{"hostId":"srv-1","remotePath":"/deploy/artifact.txt","localPath":"~/should-not-write.txt"}"#),
            i,
        )
    })
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err_tilde_dl.kind, ErrorKind::PermissionDenied);
    assert!(!root.join("~").exists(), "`~/` must never fall through to a literal `~` directory inside the project");

    let (p, i) = (plugins.clone(), inv());
    let err_escape = tokio::task::spawn_blocking(move || {
        p.run_command(ID, "upload", Some(r#"{"hostId":"srv-1","localPath":"../outside.txt","remotePath":"/x"}"#), i)
    })
    .await
    .unwrap()
    .unwrap_err();
    assert!(
        matches!(err_escape.kind, ErrorKind::InvalidInput | ErrorKind::PermissionDenied),
        "expected sandbox refusal, got: {err_escape:?}"
    );

    // Still only 2 prompts total across all those srv-1 calls!
    assert_eq!(seen_prompts.lock().unwrap().len(), 2);

    // 6. Changing host, port, or user on a saved SSH configuration invalidates a persisted grant.
    for (label, mutated_host, mutated_port, mutated_user) in [
        ("host", "127.0.0.2", Some(port), "dev"),
        ("port", "127.0.0.1", Some(port.saturating_add(1)), "dev"),
        ("port-default", "127.0.0.1", None, "dev"),
        ("user", "127.0.0.1", Some(port), "ops"),
    ] {
        host.ssh.set_configs(srv_configs(mutated_host, mutated_port, mutated_user));
        let info = plugins.info_of(ID).unwrap();
        assert_eq!(info.ssh_hosts.len(), 1, "expected remembered entry for {label}");
        assert!(info.ssh_hosts[0].missing, "grant must be marked stale when {label} changes");

        // Unattended call is denied without prompting.
        let prompts_before = seen_prompts.lock().unwrap().len();
        let (p, i) = (plugins.clone(), unattended());
        let err = tokio::task::spawn_blocking(move || {
            p.run_command(ID, "exec", Some(r#"{"hostId":"srv-1","command":"echo stale"}"#), i)
        })
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(err.kind, ErrorKind::PermissionDenied, "unattended call must fail when {label} changes");
        assert_eq!(seen_prompts.lock().unwrap().len(), prompts_before);

        // Interactive call must re-prompt; answering "once" verifies the prompt fires without
        // overwriting the stale grant or triggering the post-deny prompt cooldown, while an empty
        // remotePath stops before opening a network connection.
        *next_answer.lock().unwrap() = Some(vec!["once".into()]);
        let (p, i) = (plugins.clone(), inv());
        let err = tokio::task::spawn_blocking(move || {
            p.run_command(ID, "stat", Some(r#"{"hostId":"srv-1","remotePath":""}"#), i)
        })
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert_eq!(
            seen_prompts.lock().unwrap().len(),
            prompts_before + 1,
            "interactive call must re-prompt on {label}"
        );
        assert!(plugins.info_of(ID).unwrap().ssh_hosts[0].missing);
    }

    // Restoring the original (host, port, user) makes the existing persisted grant valid again.
    host.ssh.set_configs(srv_configs("127.0.0.1", Some(port), "dev"));
    assert!(!plugins.info_of(ID).unwrap().ssh_hosts[0].missing);
    let prompts_after_restore = seen_prompts.lock().unwrap().len();
    let (p, i) = (plugins.clone(), unattended());
    tokio::task::spawn_blocking(move || {
        p.run_command(ID, "exec", Some(r#"{"hostId":"srv-1","command":"echo restored"}"#), i)
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(seen_prompts.lock().unwrap().len(), prompts_after_restore);

    // 7. Revoking srv-1 removes it; session grants for two hosts revoke independently and also bind to (host, port, user).
    let updated = plugins.revoke_ssh_host(ID, "srv-1").unwrap();
    assert!(updated.ssh_hosts.is_empty());

    *next_answer.lock().unwrap() = Some(vec!["session".into()]);
    let (p, i) = (plugins.clone(), inv());
    tokio::task::spawn_blocking(move || {
        p.run_command(ID, "exec", Some(r#"{"hostId":"srv-1","command":"echo s1"}"#), i)
    })
    .await
    .unwrap()
    .unwrap();
    let (p, i) = (plugins.clone(), inv());
    let _ = tokio::task::spawn_blocking(move || {
        p.run_command(ID, "stat", Some(r#"{"hostId":"srv-2","remotePath":""}"#), i)
    })
    .await
    .unwrap();
    let both: Vec<String> = plugins.info_of(ID).unwrap().ssh_hosts.into_iter().map(|h| h.id).collect();
    assert_eq!(both, vec!["srv-1", "srv-2"]);
    let after_revoke = plugins.revoke_ssh_host(ID, "srv-2").unwrap();
    let remaining: Vec<String> = after_revoke.ssh_hosts.into_iter().map(|h| h.id).collect();
    assert_eq!(remaining, vec!["srv-1"]);
    // srv-1 must still be allowed without prompting again after revoking srv-2.
    let prompts_before = seen_prompts.lock().unwrap().len();
    let (p, i) = (plugins.clone(), inv());
    tokio::task::spawn_blocking(move || {
        p.run_command(ID, "exec", Some(r#"{"hostId":"srv-1","command":"echo still-ok"}"#), i)
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(seen_prompts.lock().unwrap().len(), prompts_before);

    // Mutating srv-1's user also invalidates a session grant.
    host.ssh.set_configs(srv_configs("127.0.0.1", Some(port), "ops"));
    assert!(plugins.info_of(ID).unwrap().ssh_hosts[0].missing);
    let (p, i) = (plugins.clone(), unattended());
    let err_session_stale = tokio::task::spawn_blocking(move || {
        p.run_command(ID, "exec", Some(r#"{"hostId":"srv-1","command":"echo stale-session"}"#), i)
    })
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err_session_stale.kind, ErrorKind::PermissionDenied);
    *next_answer.lock().unwrap() = Some(vec!["once".into()]);
    let (p, i) = (plugins.clone(), inv());
    let err_session_reprompt = tokio::task::spawn_blocking(move || {
        p.run_command(ID, "stat", Some(r#"{"hostId":"srv-1","remotePath":""}"#), i)
    })
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err_session_reprompt.kind, ErrorKind::InvalidInput);
    assert_eq!(seen_prompts.lock().unwrap().len(), prompts_before + 1);
    host.ssh.set_configs(srv_configs("127.0.0.1", Some(port), "dev"));
    let prompts_before = seen_prompts.lock().unwrap().len();

    // 8. Revoking srv-1 forces re-prompt (denying returns PermissionDenied).
    let updated = plugins.revoke_ssh_host(ID, "srv-1").unwrap();
    assert!(updated.ssh_hosts.is_empty());
    *next_answer.lock().unwrap() = None; // Deny
    let (p, i) = (plugins.clone(), inv());
    let err_denied = tokio::task::spawn_blocking(move || {
        p.run_command(ID, "exec", Some(r#"{"hostId":"srv-1","command":"echo again"}"#), i)
    })
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err_denied.kind, ErrorKind::PermissionDenied);
    assert_eq!(seen_prompts.lock().unwrap().len(), prompts_before + 1);
}
