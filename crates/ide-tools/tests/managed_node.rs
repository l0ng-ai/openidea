//! Run the network test with `cargo test -p ide-tools --test managed_node -- --ignored --nocapture`.
use ide_tools::{Tools, platform::Platform};

#[test]
fn offers_node_for_pyright_without_a_package_manager() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let curl = bin.join(Platform::current().exe("curl"));
    std::fs::write(&curl, b"").unwrap();
    ide_tools::archive::make_executable(&curl).unwrap();
    let tools = Tools::with_paths(dir.path().join("tools"), bin.into(), Platform::current());
    let info = tools.info("pyright", &[]).unwrap();
    if !info.can_install {
        let err = tools.install("pyright", &[], &Default::default(), &|_| {}).unwrap_err();
        panic!("{}", err.message);
    }
    assert!(info.node_download.is_some());
}

#[cfg(unix)]
#[test]
#[ignore = "downloads official Node.js, Pyright, YAML, Prettier and Dev Containers CLI"]
fn real_tools_without_node_on_path() {
    use ide_tools::{InstallEvent, ToolStatus};
    use std::os::unix::fs::symlink;
    if std::env::var_os("OPENIDEA_TEST_OFFLINE").is_some() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("App Data 语言");
    let bin = dir.path().join("system");
    std::fs::create_dir_all(&bin).unwrap();
    for exe in ["curl", "sh", "env"] {
        symlink(which::which(exe).unwrap(), bin.join(exe)).unwrap();
    }
    let tools = Tools::with_paths(data.join("tools"), bin.clone().into(), Platform::current());
    let install = |name| {
        let t = tools
            .install(name, &[], &Default::default(), &|e| {
                if let InstallEvent::Line { text } = e {
                    eprintln!("{text}");
                }
            })
            .unwrap();
        assert_eq!(t.status, ToolStatus::Installed);
        eprintln!("{} {:?}", t.name, t.version);
        t
    };
    let path = ide_tools::path_with_tools(&data, bin.as_os_str());
    assert!(tools.info("pyright", &[]).unwrap().node_download.is_some());
    install("node-runtime");
    for name in ["pyright", "yaml-language-server", "prettier"] {
        assert!(tools.info(name, &[]).unwrap().node_download.is_none());
        install(name);
    }
    let cli = install("devcontainer").path.unwrap().into_path_buf();
    let output = tools.devcontainer_command(&cli).unwrap().env("PATH", &path).arg("--version").output().unwrap();
    assert!(output.status.success(), "{output:?}");
    eprintln!("devcontainer --version: {}", String::from_utf8_lossy(&output.stdout));
    let pretty =
        tools.formatter_command("prettier", &data.join("demo.json"), None).unwrap().arg("--version").output().unwrap();
    assert!(pretty.status.success(), "{pretty:?}");
    assert_eq!(path, ide_tools::path_with_tools(&data, bin.as_os_str()));
    assert!(ide_core::tool_path::find_command("node", &path, &data).is_none());
    assert!(ide_core::tool_path::find_command("npm", &path, &data).is_none());
    let mut cfg: ide_language::LanguageServerConfig = serde_json::from_value(serde_json::json!({
        "name":"pyright", "command":"pyright-langserver", "args":["--stdio"]
    }))
    .unwrap();
    cfg.env.insert("PATH".into(), path.to_string_lossy().into_owned());
    Tools::configure_node_server(&data, &mut cfg, &data, &Default::default());
    let mut child = std::process::Command::new(tools.info("pyright", &[]).unwrap().path.unwrap().into_path_buf())
        .args(cfg.args)
        .envs(cfg.env)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    use std::io::{BufRead, Read, Write};
    let msg = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":null,"capabilities":{}}}"#;
    write!(child.stdin.as_mut().unwrap(), "Content-Length: {}\r\n\r\n{}", msg.len(), msg).unwrap();
    let mut reader = std::io::BufReader::new(child.stdout.take().unwrap());
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        loop {
            let mut header = String::new();
            reader.read_line(&mut header).unwrap();
            let size: usize = header.trim().strip_prefix("Content-Length: ").unwrap().parse().unwrap();
            reader.read_line(&mut String::new()).unwrap();
            let mut bytes = vec![0; size];
            reader.read_exact(&mut bytes).unwrap();
            let r: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            if r["id"] == 1 {
                let _ = tx.send(r);
                break;
            }
        }
    });
    let response = rx.recv_timeout(std::time::Duration::from_secs(30));
    let _ = child.kill();
    child.wait().unwrap();
    let response = response.unwrap();
    let hover = &response["result"]["capabilities"]["hoverProvider"];
    eprintln!("Pyright initialize: hoverProvider={hover}");
    assert!(hover.is_object() || hover == true);
}

#[cfg(unix)]
#[test]
fn failed_downloads_leave_no_runtime_and_retry_uses_the_configured_proxy() {
    use ide_core::proxy_settings::{ProxyMode, ProxySettings, set_proxy};
    use ide_tools::platform::{Arch, Os};
    use std::fs;
    use std::process::Command;

    // Give the real release installer a small distribution and a curl that can fail at either step.
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path();
    let platform = Platform::current();
    let os = if platform.os == Os::Mac { "darwin" } else { "linux" };
    let arch = if platform.arch == Arch::X64 { "x64" } else { "arm64" };
    let version = "24.24.0";
    let dist = format!("node-v{version}-{os}-{arch}");
    let bin = base.join(&dist).join("bin");
    fs::create_dir_all(&bin).unwrap();
    for exe in ["node", "npm"] {
        fs::write(bin.join(exe), format!("#!/bin/sh\necho v{version}\n")).unwrap();
        ide_tools::archive::make_executable(&bin.join(exe)).unwrap();
    }
    let gzip = platform.os == Os::Linux && which::which("xz").is_err();
    let (ext, flags) = if gzip { ("tar.gz", "-czf") } else { ("tar.xz", "-cJf") };
    let archive = base.join("download");
    assert!(Command::new("tar").current_dir(base).arg(flags).arg(&archive).arg(&dist).status().unwrap().success());
    let digest = ide_tools::sources::sha256_file(&archive).unwrap();
    let mode = base.join("mode");
    let curl = base.join("curl");
    fs::write(
        &curl,
        format!(
            r#"#!/bin/sh
case "$1" in --version) echo 'curl 8.14.0'; exit;; esac
[ "$HTTPS_PROXY" = "http://proxy.test:8888" ] || exit 22
mode=$(/bin/cat '{base}/mode')
[ "$mode" = offline ] && exit 6
while [ $# -gt 0 ]; do
 case "$1" in
  -o) shift; out="$1";;
  https://nodejs.org/dist/*/SHASUMS256.txt) echo '{digest}  {dist}.{ext}'; exit;;
 esac
 shift
done
case "$mode" in
 wrong) echo wrong > "$out";;
 interrupted) echo part > "$out"; exit 18;;
 *) /bin/cp '{base}/download' "$out";;
esac
echo 200
"#,
            base = base.display()
        ),
    )
    .unwrap();
    ide_tools::archive::make_executable(&curl).unwrap();
    let root = base.join("App Data 语言/tools");
    let tools = Tools::with_paths(root.clone(), base.into(), platform);
    set_proxy(ProxySettings { mode: ProxyMode::Manual, host: "proxy.test".into(), port: 8888, ..Default::default() });
    let install = |state| {
        fs::write(&mode, state).unwrap();
        tools.install("node-runtime", &[], &Default::default(), &|_| {})
    };
    for state in ["offline", "wrong", "interrupted"] {
        let error = install(state).unwrap_err();
        if state == "wrong" {
            assert!(error.message.contains("checksum mismatch"), "{error:?}");
            assert!(!root.join(".partial").exists());
        }
        assert!(!root.join("node-runtime").exists());
        assert!(!root.join(".staging-node-runtime").exists());
    }
    let installed = install("retry").unwrap();
    set_proxy(Default::default());
    assert!(installed.can_uninstall);
    assert!(tools.info("pyright", &[]).unwrap().node_download.is_none());
    let (tx, rx) = std::sync::mpsc::channel();
    let tools = tools.with_before_replace(move |dir| tx.send((dir.to_path_buf(), dir.is_dir())).unwrap());
    tools.uninstall("node-runtime", &[]).unwrap();
    assert_eq!(rx.try_recv().unwrap(), (root.join("node-runtime"), true));
    assert!(tools.info("pyright", &[]).unwrap().node_download.is_some());
}
