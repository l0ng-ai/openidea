//! Own test process: the inherited shell deliberately differs from the login shell.
#![cfg(unix)]

mod common;

use ide_host::{Host, ops};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[test]
fn terminal_activation_uses_the_resolved_default_shell() {
    // SAFETY: no runtime or worker threads have been started.
    unsafe { std::env::set_var("SHELL", "/not-the-terminal/docker") };
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    let bin = root.join(".venv/bin");
    // The IDE itself runs in the environment, as when started from a shell that activated it.
    // SAFETY: as above.
    unsafe { std::env::set_var("VIRTUAL_ENV", root.join(".venv")) };
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(root.join(".venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    std::fs::write(bin.join("python"), "").unwrap();
    for script in ["activate", "activate.fish", "activate.csh", "activate.nu", "Activate.ps1"] {
        std::fs::write(bin.join(script), "echo activated > activation.marker\n").unwrap();
    }
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let host = Arc::new(Host::new(common::host_config(tmp.path())));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        for shell in [None, Some("".to_owned()), Some(" \t ".to_owned())] {
            let terminal = ops::term::term_spawn(
                &host,
                "main",
                ide_terminal::TerminalOptions {
                    cwd: root.clone().into(),
                    shell,
                    args: vec![],
                    env: Default::default(),
                    cols: 80,
                    rows: 24,
                    shell_integration: false,
                    use_project_sdks: false,
                },
                ops::Channel::new(|_| {}),
            )
            .await
            .unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            while !std::fs::read_to_string(root.join("activation.marker")).is_ok_and(|s| s.trim() == "activated") {
                assert!(Instant::now() < deadline, "default terminal shell must run the activation script");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            host.terminals.kill(terminal.id).unwrap();
            std::fs::remove_file(root.join("activation.marker")).unwrap();
        }
        host.shutdown().await;
    });
}
