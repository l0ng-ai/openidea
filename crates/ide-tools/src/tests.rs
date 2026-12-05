use super::*;
use std::fs;

fn langs() -> Vec<LanguageConfig> {
    ide_language::LanguageRegistry::load(None).unwrap().all()
}

struct Env {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    sys: PathBuf,
}

impl Env {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app-data/tools");
        let sys = tmp.path().join("sysbin");
        fs::create_dir_all(&sys).unwrap();
        Self { _tmp: tmp, root, sys }
    }

    /// Tools with only `sys` (plus our own dirs, which must be ignored for system detection) on the path.
    fn tools(&self) -> Tools {
        let mut dirs = vec![self.sys.clone()];
        dirs.extend(bin_dirs_in(&self.root, Platform::current()));
        let mut tools = Tools::with_paths(self.root.clone(), std::env::join_paths(dirs).unwrap(), Platform::current());
        // These fixtures test detection and version parsing, not process startup latency.
        tools.version_timeout = Duration::from_secs(60);
        tools
    }

    #[cfg(unix)]
    fn script(&self, dir: &Path, name: &str, body: &str) {
        fs::create_dir_all(dir).unwrap();
        let p = dir.join(name);
        fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        archive::make_executable(&p).unwrap();
    }

    #[cfg(windows)]
    fn script(&self, dir: &Path, name: &str, body: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(format!("{name}.cmd")), format!("@echo off\r\n{body}\r\n")).unwrap();
    }
}

fn find<'a>(list: &'a [ToolInfo], name: &str) -> &'a ToolInfo {
    list.iter().find(|t| t.name == name).unwrap_or_else(|| panic!("{name} not listed"))
}

#[test]
fn unity_adapter_download_is_pinned_and_checksum_verified() {
    let env = Env::new();
    let tools = env.tools();
    let spec = registry::find("unity-debug").unwrap();
    let Method::Release { source, assets, locate } = spec.method else { panic!("expected release") };
    // A fixed release resolves without a network request.
    let curl = env.sys.join(if cfg!(windows) { "curl.exe" } else { "curl" });
    fs::write(&curl, b"unused").unwrap();
    archive::make_executable(&curl).unwrap();
    let http = Http::new(env.sys.as_os_str()).unwrap();
    let download = tools.resolve_release(&http, source, assets, &CancellationToken::new()).unwrap();
    assert_eq!(download.version, "3.0.1");
    assert!(download.url.starts_with("https://github.com/Unity-Technologies/vscode-unity-debug/releases/download/"));
    assert_eq!(download.sha256.as_deref(), Some("4fa00660e0b52b0413726f80962e7d3d6efd41ac6cfd4df39520cae4a8ba5bd0"));
    assert_eq!(locate, &["UnityDebug.exe"]);
}

#[test]
fn bundled_lombok_replaces_legacy_installs_on_every_platform_without_downloads() {
    for os in [Os::Mac, Os::Linux, Os::Windows] {
        for arch in [platform::Arch::Arm64, platform::Arch::X64] {
            let env = Env::new();
            let legacy = env.root.join("lombok/bin/lombok.jar");
            fs::create_dir_all(legacy.parent().unwrap()).unwrap();
            fs::write(&legacy, b"old official agent").unwrap();
            fs::write(env.root.join("lombok").join(MANIFEST), r#"{"version":"1.18.48"}"#).unwrap();
            let previous = env.root.join("lombok/bin/lombok-1.18.48-openidea.2.jar");
            fs::write(&previous, b"previous bundled agent").unwrap();
            let tools = Tools::with_paths(env.root.clone(), OsString::new(), Platform { os, arch });
            let info = tools.info("lombok", &[]).unwrap();
            let path = managed_bundle(env.root.parent().unwrap(), "lombok").unwrap();
            assert_eq!(info.status, ToolStatus::Installed);
            assert_eq!(info.version.as_deref(), Some("1.18.48-openidea.3"));
            assert_eq!(info.path, Some(path.clone().into()));
            assert_eq!(path.file_name().unwrap(), "lombok-1.18.48-openidea.3.jar");
            assert!(!info.can_install && !info.can_uninstall);
            assert_eq!(tools.unavailable_reason(registry::find("lombok").unwrap()), None);
            assert_eq!(fs::read(&legacy).unwrap(), b"old official agent", "other windows may still use it");
            assert_ne!(path, previous, "new agent path must invalidate the JDT LS workspace");
            assert_eq!(fs::read(&previous).unwrap(), b"previous bundled agent", "other windows may still use it");
        }
    }
}

#[test]
fn bundled_lombok_is_available_offline_and_repairs_missing_or_corrupt_files() {
    let env = Env::new();
    let data = env.root.parent().unwrap();
    let agent = managed_bundle(data, "lombok").unwrap();
    let checksum = include_str!("../../../java/lombok/SHA256SUMS").split_whitespace().next().unwrap();
    assert_eq!(sources::sha256_file(&agent).unwrap(), checksum);
    for contents in [None, Some(b"incomplete jar".as_slice())] {
        if let Some(contents) = contents {
            fs::write(&agent, contents).unwrap();
        } else {
            fs::remove_file(&agent).unwrap();
        }
        assert_eq!(managed_bundle(data, "lombok"), Some(agent.clone()));
        assert_eq!(sources::sha256_file(&agent).unwrap(), checksum);
    }
    assert_eq!(fs::read_dir(agent.parent().unwrap()).unwrap().count(), 1, "no temporary jars left behind");
}

#[test]
fn concurrent_windows_get_the_same_complete_bundled_lombok() {
    let env = Env::new();
    let data = env.root.parent().unwrap();
    std::thread::scope(|scope| {
        let windows: Vec<_> = (0..8).map(|_| scope.spawn(|| managed_bundle(data, "lombok").unwrap())).collect();
        let paths: Vec<_> = windows.into_iter().map(|window| window.join().unwrap()).collect();
        assert!(paths.iter().all(|path| path == &paths[0]));
        let checksum = include_str!("../../../java/lombok/SHA256SUMS").split_whitespace().next().unwrap();
        assert_eq!(sources::sha256_file(&paths[0]).unwrap(), checksum);
    });
}

#[test]
fn version_parsing() {
    assert_eq!(parse_version("rust-analyzer 1.85.0 (4d91de4e 2025-02-17)").as_deref(), Some("1.85.0"));
    assert_eq!(
        parse_version("golang.org/x/tools/gopls v0.16.1\n    golang.org/x/tools/gopls@v0.16.1").as_deref(),
        Some("0.16.1")
    );
    assert_eq!(parse_version("Delve Debugger\nVersion: 1.23.0\nBuild: $Id: abc $").as_deref(), Some("1.23.0"));
    assert_eq!(parse_version("Homebrew clangd version 19.1.2").as_deref(), Some("19.1.2"));
    assert_eq!(parse_version("basedpyright 1.31.0\nbased on pyright 1.1.403").as_deref(), Some("1.31.0"));
    assert_eq!(parse_version("2024-12-18").as_deref(), Some("2024-12-18"));
    assert_eq!(parse_version("no version here"), None);
    assert_eq!(parse_version("x 3"), None);
}

#[test]
fn everything_missing_on_an_empty_system() {
    let env = Env::new();
    let list = env.tools().list(&langs());
    let ra = find(&list, "rust-analyzer");
    assert_eq!(ra.status, ToolStatus::Missing);
    assert_eq!(ra.languages, vec!["Rust".to_string()]);
    // Language servers are discovery-only: no install offer, no missing-prerequisite reason.
    assert!(!ra.can_install);
    assert_eq!(ra.unavailable_reason, None);
    assert!(!ra.can_uninstall);
    let vtsls = find(&list, "vtsls");
    assert!(vtsls.languages.iter().any(|l| l == "TypeScript"));
    assert_eq!(vtsls.unavailable_reason, None);
    let ty = find(&list, "ty");
    assert_eq!(ty.status, ToolStatus::Missing);
    assert_eq!(ty.command, "ty");
    assert_eq!(ty.install_method.as_deref(), Some("pip (virtualenv)"));
    assert!(ty.languages.iter().any(|language| language == "Python"));
    let pyrefly = find(&list, "pyrefly");
    assert_eq!(pyrefly.status, ToolStatus::Missing);
    assert_eq!(pyrefly.command, "pyrefly");
    assert_eq!(pyrefly.install_method.as_deref(), Some("pip (virtualenv)"));
    assert!(pyrefly.languages.iter().any(|language| language == "Python"));
    let angular = find(&list, "angular-language-server");
    assert_eq!(angular.command, "ngserver");
    assert_eq!(angular.install_method.as_deref(), Some("npm"));
    assert_eq!(angular.languages, ["HTML", "TypeScript"]);
    let astro = find(&list, "astro-ls");
    assert_eq!(astro.display_name, "Astro Language Server");
    assert_eq!(astro.install_method.as_deref(), Some("npm"));
    assert_eq!(astro.languages, ["Astro"]);
    assert_eq!(astro.default_args, ["--stdio"]);
    // Servers without an installer are listed with their manual hint.
    let hls = find(&list, "haskell-language-server");
    assert_eq!(hls.install_method, None);
    assert!(!hls.can_install);
    assert_eq!(hls.status, ToolStatus::Missing);
    // Shared npm package: each server is its own row.
    assert_eq!(find(&list, "vscode-css-language-server").install_method.as_deref(), Some("npm"));
    let sass = find(&list, "some-sass-language-server");
    assert_eq!(sass.install_method.as_deref(), Some("npm"));
    assert_eq!(sass.languages, ["Sass"]);
    assert!(find(&list, "delve").kind == ToolKind::Debugger);
}

#[test]
fn interchangeable_servers_list_their_alternatives() {
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 1");
    let list = env.tools().list(&langs());
    let python = ["basedpyright", "pyright", "ty", "pyrefly"];
    for name in python {
        assert_eq!(find(&list, name).alternatives, python);
    }
    assert_eq!(find(&list, "vtsls").alternatives, ["vtsls", "typescript-language-server"]);
    let java = ["java-analyzer", "jdtls", "kmp-lsp"];
    for name in java {
        assert_eq!(find(&list, name).alternatives, java);
        assert_eq!(find(&list, name).languages, if name == "kmp-lsp" { &["Java", "Kotlin"][..] } else { &["Java"] });
    }
    for name in ["kotlin-lsp", "kotlin-language-server"] {
        assert_eq!(find(&list, name).alternatives, ["kotlin-lsp", "kotlin-language-server", "kmp-lsp"]);
    }
    let php = ["intelephense", "phpantom", "phpactor", "phoxite", "devsense-php-ls"];
    for name in php {
        assert_eq!(find(&list, name).alternatives, php);
    }
    let phpantom = find(&list, "phpantom");
    // Language servers are discovery-only: no install offer even with curl on the PATH.
    assert!(!phpantom.can_install);
    assert_eq!(phpantom.unavailable_reason, None);
    assert!(find(&list, "laravel-lsp").alternatives.is_empty());
    // A regular server after a fallback starts no group with it.
    assert!(find(&list, "angular-language-server").alternatives.is_empty());
    assert!(find(&list, "ruff").alternatives.is_empty());
    assert!(find(&list, "rust-analyzer").alternatives.is_empty());
}

#[cfg(unix)]
#[test]
fn python_servers_name_uv_when_it_makes_the_virtualenv() {
    let env = Env::new();
    env.script(&env.sys, "uv", "exit 0");
    let list = env.tools().list(&langs());
    for name in ["basedpyright", "ty", "ruff"] {
        let tool = find(&list, name);
        assert_eq!(tool.install_method.as_deref(), Some("uv (virtualenv)"), "{name}");
        assert!(!tool.can_install, "{name}: language servers are discovery-only");
        assert_eq!(tool.unavailable_reason, None, "{name}");
    }
    // debugpy's private copy is always made by `python -m pip`.
    assert_eq!(find(&list, "debugpy").install_method.as_deref(), Some("pip (private copy)"));
}

#[cfg(unix)]
#[test]
fn detects_tools_on_path_with_versions() {
    let env = Env::new();
    env.script(&env.sys, "gopls", "echo 'golang.org/x/tools/gopls v0.16.1'");
    env.script(&env.sys, "solargraph", "exit 0");
    env.script(&env.sys, "curl", "exit 1");
    let list = env.tools().list(&langs());
    let gopls = find(&list, "gopls");
    assert_eq!(gopls.status, ToolStatus::OnPath);
    assert_eq!(gopls.version.as_deref(), Some("0.16.1"));
    assert_eq!(gopls.path.as_deref(), Some(env.sys.join("gopls").as_path()));
    assert!(!gopls.can_uninstall);
    assert_eq!(find(&list, "solargraph").status, ToolStatus::OnPath);
    // Language servers are never installable, even with curl on the PATH.
    let marksman = find(&list, "marksman");
    assert!(!marksman.can_install);
    assert_eq!(marksman.unavailable_reason, None);
}

#[cfg(unix)]
#[test]
fn rustup_proxy_without_component_is_missing() {
    let env = Env::new();
    env.script(&env.sys, "rust-analyzer", "echo \"error: Unknown binary 'rust-analyzer'\" >&2; exit 1");
    env.script(&env.sys, "rustup", "exit 0");
    let tools = env.tools();
    let info = tools.info("rust-analyzer", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Missing);
    assert!(!info.can_install);
    env.script(&env.sys, "rust-analyzer", "echo 'rust-analyzer 1.85.0 (4d91de4e 2025-02-17)'");
    let info = tools.info("rust-analyzer", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("1.85.0"));
}

#[cfg(unix)]
#[test]
fn managed_tools_win_over_path_and_report_manifest_versions() {
    let env = Env::new();
    env.script(&env.sys, "marksman", "echo 1.0.0");
    env.script(&env.root.join("marksman/bin"), "marksman", "echo 2.0.0");
    fs::write(env.root.join("marksman").join(MANIFEST), r#"{"version":"2024-12-18","source":"x"}"#).unwrap();
    env.script(&env.root.join("node_modules/.bin"), "vtsls", "exit 0");
    fs::create_dir_all(env.root.join("node_modules/@vtsls/language-server")).unwrap();
    fs::write(env.root.join("node_modules/@vtsls/language-server/package.json"), r#"{"version":"0.2.9"}"#).unwrap();

    let list = env.tools().list(&langs());
    let m = find(&list, "marksman");
    assert_eq!(m.status, ToolStatus::Installed);
    assert_eq!(m.version.as_deref(), Some("2024-12-18"));
    // Language servers are discovery-only: a managed copy is no longer managed.
    assert!(!m.can_uninstall);
    let v = find(&list, "vtsls");
    assert_eq!(v.status, ToolStatus::Installed);
    assert_eq!(v.version.as_deref(), Some("0.2.9"));

    let err = env.tools().uninstall("marksman", &langs()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    assert!(err.message.contains("marksman is not installed by the IDE"), "{}", err.message);
}

#[test]
fn bin_dirs_cover_every_managed_layout() {
    let root = Path::new("/data/tools");
    let dirs = bin_dirs_in(root, Platform { os: Os::Mac, arch: platform::Arch::Arm64 });
    assert_eq!(dirs[0], root.join("node_modules/.bin"));
    assert!(dirs.contains(&root.join("clangd/bin")));
    assert!(dirs.contains(&root.join("gopls/bin")));
    assert!(dirs.contains(&root.join("basedpyright/venv/bin")));
    assert_eq!(dirs.iter().filter(|d| **d == root.join("node_modules/.bin")).count(), 1);
    let win = bin_dirs_in(root, Platform { os: Os::Windows, arch: platform::Arch::X64 });
    assert!(win.contains(&root.join("basedpyright/venv/Scripts")));
    assert_eq!(tools_bin_dirs(Path::new("/data"))[0], root.join("node_modules/.bin"));
}

#[test]
fn unknown_or_manual_tools_cannot_be_installed() {
    let env = Env::new();
    let tools = env.tools();
    let err = tools.install("haskell-language-server", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    assert!(err.message.contains("cannot be installed automatically"));
    assert_eq!(tools.info("nope", &langs()).unwrap_err().kind, ErrorKind::NotFound);
}

/// Language servers are discovery-only: `install` refuses them with the manual hint,
/// other kinds keep their install flow.
#[test]
fn language_servers_are_refused_and_other_kinds_stay_installable() {
    let env = Env::new();
    let tools = env.tools();
    let err = tools.install("rust-analyzer", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    assert!(
        err.message.contains("rust-analyzer is not installed by the IDE")
            && err.message.contains("rustup component add rust-analyzer"),
        "{}",
        err.message
    );
    // A registry language server without a usage hint falls back to its homepage.
    let err = tools.install("rlsp-yaml", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert!(
        err.message.contains(
            "rlsp-yaml is not installed by the IDE. cargo install rlsp-yaml (https://github.com/chdalski/rlsp)"
        ),
        "{}",
        err.message
    );
    // A non-language-server tool keeps its install flow: csharpier needs the .NET SDK here.
    let csharpier = tools.info("csharpier", &langs()).unwrap();
    assert_eq!(csharpier.kind, ToolKind::Formatter);
    assert!(!csharpier.can_install, "no dotnet on the fake PATH");
    assert!(csharpier.unavailable_reason.as_deref().unwrap().contains(".NET SDK"));
}

#[test]
fn concurrent_installs_of_one_tool_are_rejected() {
    let a = InstallGuard::acquire("x-tool").unwrap();
    assert_eq!(InstallGuard::acquire("x-tool").err().unwrap().kind, ErrorKind::AlreadyExists);
    drop(a);
    assert!(InstallGuard::acquire("x-tool").is_ok());
}

/// A second caller mid-install joins the run (the other Settings window's
/// duplicate install) and shares the result instead of `AlreadyExists`.
// Slot names no real install in other tests uses: tests share the process-wide slots.
#[test]
fn second_install_joins_the_running_one() {
    let slot = match install_slot("join-test-slot", &CancellationToken::new()) {
        Ok(slot) => slot,
        Err(_) => panic!("no install is running"),
    };
    let owner = {
        let slot = slot.clone();
        std::thread::spawn(move || {
            for i in 0..3 {
                slot.broadcast(InstallEvent::Line { text: format!("line {i}") });
                std::thread::sleep(Duration::from_millis(20));
            }
            release_install_slot("join-test-slot", &slot);
            slot.finish(Err(IdeError::new(ErrorKind::Io, "compile failed")));
        })
    };
    let events = Mutex::new(Vec::new());
    let err = join_install(&slot, &CancellationToken::new(), &|e| events.lock().push(e)).unwrap_err();
    owner.join().unwrap();
    assert_eq!(err.kind, ErrorKind::Io);
    assert_eq!(err.message, "compile failed");
    let texts: Vec<String> = events
        .into_inner()
        .into_iter()
        .filter_map(|e| match e {
            InstallEvent::Line { text } => Some(text),
            _ => None,
        })
        .collect();
    assert!(texts.contains(&"Joined the install already in progress…".to_string()), "{texts:?}");
    assert!(texts.iter().any(|l| l == "line 2"), "{texts:?}");
    // The slot is released: a fresh install can start.
    match install_slot("join-test-slot", &CancellationToken::new()) {
        Ok(fresh) => release_install_slot("join-test-slot", &fresh),
        Err(_) => panic!("the finished install still holds its slot"),
    }
}

/// A late caller gets the finished result without waiting.
#[test]
fn install_joined_after_it_finished_returns_the_result() {
    let slot = match install_slot("finished-test-slot", &CancellationToken::new()) {
        Ok(slot) => slot,
        Err(_) => panic!("no install is running"),
    };
    let ok = ToolInfo {
        name: "marksman".into(),
        display_name: "Marksman".into(),
        kind: ToolKind::LanguageServer,
        command: "marksman".into(),
        languages: vec![],
        status: ToolStatus::Installed,
        path: None,
        version: Some("1.0".into()),
        install_method: None,
        can_install: true,
        unavailable_reason: None,
        can_uninstall: true,
        install_hint: None,
        homepage: None,
        custom_error: None,
        default_args: vec![],
        default_initialization_options: None,
        alternatives: vec![],
        companion: false,
    };
    release_install_slot("finished-test-slot", &slot);
    slot.finish(Ok(ok));
    let info = join_install(&slot, &CancellationToken::new(), &|_| {}).unwrap();
    assert_eq!(info.version.as_deref(), Some("1.0"));
}

/// Full release install through a fake `curl` that serves a local release JSON and archive.
#[cfg(unix)]
#[test]
fn release_install_end_to_end_without_network() {
    let env = Env::new();
    let fixtures = env.root.parent().unwrap().join("fixtures");
    fs::create_dir_all(&fixtures).unwrap();
    // js-debug: a Debugger-kind release tool, so the install machinery stays covered.
    let archive = fixtures.join("js-debug.tar.gz");
    {
        let gz = flate2::write::GzEncoder::new(fs::File::create(&archive).unwrap(), flate2::Compression::fast());
        let mut b = tar::Builder::new(gz);
        let body = b"#!/bin/sh\necho 1.97.0\n";
        let mut h = tar::Header::new_gnu();
        h.set_size(body.len() as u64);
        h.set_mode(0o755);
        h.set_cksum();
        b.append_data(&mut h, "dapDebugServer.js", &body[..]).unwrap();
        b.into_inner().unwrap().finish().unwrap();
    }
    let digest = sources::sha256_file(&archive).unwrap();
    let assets: Vec<String> = ["darwin-arm64.tar.gz", "darwin-x64.tar.gz", "linux-x64.tar.gz", "linux-arm64.tar.gz"]
        .iter()
        .map(|s| {
            format!(
                r#"{{"name":"js-debug-dap-1.97.0-{s}","browser_download_url":"https://example.invalid/{s}","size":{},"digest":"sha256:{digest}"}}"#,
                fs::metadata(&archive).unwrap().len()
            )
        })
        .collect();
    let json = fixtures.join("release.json");
    fs::write(&json, format!(r#"{{"tag_name":"1.97.0","assets":[{}]}}"#, assets.join(","))).unwrap();
    // The wrapper runs the `.js` entry point through `node`.
    env.script(&env.sys, "node", r#"echo "node $@""#);
    env.script(
        &env.sys,
        "curl",
        &format!(
            r#"out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -A|-H|--retry|--connect-timeout|--speed-limit|--speed-time) shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
case "$url" in
  https://api.github.com/*) /bin/cat '{json}';;
  *) /bin/cp '{archive}' "$out";;
esac"#,
            json = json.display(),
            archive = archive.display()
        ),
    );
    let events = Mutex::new(Vec::new());
    let emit = |e: InstallEvent| events.lock().push(e);
    let info = env.tools().install("js-debug", &langs(), &CancellationToken::new(), &emit).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("1.97.0"));
    // A `.js` entry point: the bin wrapper runs it through `node`.
    let target = env.root.join("js-debug/dapDebugServer.js");
    let wrapper = env.root.join("js-debug/bin/js-debug-adapter");
    assert!(info.path.as_deref().is_some_and(|p| p.starts_with(env.root.join("js-debug"))), "{:?}", info.path);
    assert!(target.is_file());
    let out = Command::new(&wrapper).env("PATH", &env.sys).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), format!("node {}", target.display()));
    assert!(!env.root.join(".staging-js-debug").exists());
    let lines: Vec<String> = events
        .into_inner()
        .into_iter()
        .filter_map(|e| match e {
            InstallEvent::Line { text } => Some(text),
            _ => None,
        })
        .collect();
    assert!(lines.iter().any(|l| l.contains("Checksum verified")), "{lines:?}");

    // A corrupted download is rejected and leaves the previous install alone.
    fs::write(&archive, b"garbage").unwrap();
    let err = env.tools().install("js-debug", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert!(err.message.contains("checksum mismatch"), "{}", err.message);
    assert!(target.is_file());
}

/// A PHP archive release keeps its `.phar` name and is launched through `php`.
/// phpactor is a language server now, so the machinery runs directly on its spec.
#[cfg(unix)]
#[test]
fn phar_release_installs_with_a_php_launcher() {
    let env = Env::new();
    let fixtures = env.root.parent().unwrap().join("fixtures");
    fs::create_dir_all(&fixtures).unwrap();
    let phar = fixtures.join("phpactor.phar");
    fs::write(&phar, b"<?php __HALT_COMPILER();").unwrap();
    let digest = sources::sha256_file(&phar).unwrap();
    let json = fixtures.join("release.json");
    fs::write(
        &json,
        format!(
            r#"{{"tag_name":"2026.10.07.0","assets":[{{"name":"phpactor.phar","browser_download_url":"https://example.invalid/phpactor.phar","size":{},"digest":"sha256:{digest}"}}]}}"#,
            fs::metadata(&phar).unwrap().len()
        ),
    )
    .unwrap();
    env.script(
        &env.sys,
        "curl",
        &format!(
            r#"out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -A|-H|--retry|--connect-timeout|--speed-limit|--speed-time) shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
case "$url" in
  https://api.github.com/*) /bin/cat '{json}';;
  *) /bin/cp '{phar}' "$out";;
esac"#,
            json = json.display(),
            phar = phar.display()
        ),
    );
    env.script(&env.sys, "php", r#"echo "php $*""#);

    let spec = registry::find("phpactor").unwrap();
    let (source, assets, locate) = spec.release_method().expect("phpactor is a release tool");
    let tools = env.tools();
    tools.install_release(spec, source, assets, locate, &CancellationToken::new(), &|_| {}).unwrap();
    let info = tools.info("phpactor", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    let launcher = env.root.join("phpactor/bin/phpactor");
    assert_eq!(info.path.as_deref(), Some(launcher.as_path()));
    let archive = env.root.join("phpactor/bin/phpactor.phar");
    assert_eq!(fs::read(&archive).unwrap(), b"<?php __HALT_COMPILER();");
    let out = Command::new(&launcher).arg("language-server").env("PATH", &env.sys).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), format!("php {} language-server", archive.display()));
}

/// npm installs go to `<tools>/node_modules` with `--prefix`. prettier is a Formatter-kind
/// npm tool: the machinery stays covered while language servers are discovery-only.
/// npm installs share process-wide install slots by tool name, so npm-backed tests take turns.
#[cfg(unix)]
static NPM_INSTALL_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[cfg(unix)]
#[test]
fn npm_install_uses_tools_prefix() {
    let _serial = NPM_INSTALL_LOCK.lock();
    let env = Env::new();
    let sdk = env._tmp.path().join("selected-sdk/bin");
    fs::create_dir_all(&sdk).unwrap();
    let log = env.root.parent().unwrap().join("npm-args.txt");
    env.script(
        &sdk,
        "npm",
        &format!(
            r#"node --version >/dev/null || exit 98
echo "$@" > '{log}'
prefix=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done
/bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/prettier"
printf '#!/bin/sh\necho 3.4.2\n' > "$prefix/node_modules/.bin/prettier"
/bin/chmod +x "$prefix/node_modules/.bin/prettier"
echo '{{"version":"3.4.2"}}' > "$prefix/node_modules/prettier/package.json"
echo "added 1 package""#,
            log = log.display()
        ),
    );
    env.script(&sdk, "node", "exit 0");
    env.script(&env.sys, "node", "exit 99");
    env.script(&env.sys, "npm", "exit 99");
    let tools = env.tools().with_runtime(
        BTreeMap::from([("node".into(), sdk.join("node")), ("ruby".into(), env.sys.join("ruby"))]),
        BTreeMap::new(),
    );
    let info = tools.install("prettier", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("3.4.2"));
    let args = fs::read_to_string(&log).unwrap();
    assert!(args.contains("install") && args.contains("prettier@latest"), "{args}");
    assert!(args.contains(&env.root.display().to_string()), "{args}");
    assert!(env.root.join("package.json").exists());
}

#[cfg(unix)]
#[test]
fn npm_install_retries_against_public_registry_on_mirror_miss_and_preserves_primary_error_when_unreachable() {
    let _serial = NPM_INSTALL_LOCK.lock();
    let env = Env::new();
    let log = env.root.parent().unwrap().join("npm-fallback.txt");
    env.script(&env.sys, "node", "exit 0");
    env.script(
        &env.sys,
        "npm",
        &format!(
            r#"echo "$@" >> '{log}'
case " $* " in
  *" --registry=https://registry.npmjs.org/ "*)
    prefix=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done
    /bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/prettier"
    printf '#!/bin/sh\necho 3.4.2\n' > "$prefix/node_modules/.bin/prettier"
    /bin/chmod +x "$prefix/node_modules/.bin/prettier"
    echo '{{"version":"3.4.2"}}' > "$prefix/node_modules/prettier/package.json"
    exit 0
    ;;
  *)
    echo "npm error code ETARGET" >&2
    echo "npm error notarget No matching version found for prettier@latest." >&2
    exit 1
    ;;
esac"#,
            log = log.display()
        ),
    );
    let info = env.tools().install("prettier", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    let calls: Vec<String> = fs::read_to_string(&log).unwrap().lines().map(str::to_owned).collect();
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert!(!calls[0].contains("--registry="), "{calls:?}");
    assert!(calls[1].contains("--registry=https://registry.npmjs.org/"), "{calls:?}");

    // When public npmjs.org is blocked (e.g. corporate firewall), surface the primary mirror error.
    env.script(
        &env.sys,
        "npm",
        r#"case " $* " in
  *" --registry=https://registry.npmjs.org/ "*)
    echo "npm error code ECONNRESET" >&2
    exit 1
    ;;
  *)
    echo "npm error code ETARGET" >&2
    echo "npm error notarget No matching version found for dprint@latest." >&2
    exit 1
    ;;
esac"#,
    );
    let err = env.tools().install("dprint", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert!(err.message.contains("No matching version found for dprint@latest"), "{}", err.message);
    assert!(!err.message.contains("ECONNRESET"), "{}", err.message);
}

/// Settings › Tools › Download Mirrors › Use only the configured package registries: a registry
/// that refuses a package (a firewall's 403) is the answer.
#[cfg(unix)]
#[test]
fn configured_registries_only_never_reach_public_registries() {
    let _serial = NPM_INSTALL_LOCK.lock();
    let env = Env::new();
    let log = env.root.parent().unwrap().join("npm-only.txt");
    env.script(&env.sys, "node", "exit 0");
    env.script(
        &env.sys,
        "npm",
        &format!(
            r#"echo "$@" >> '{log}'
echo "npm error code E403" >&2
echo "npm error 403 Forbidden - GET https://nexus.example/dprint - quarantined" >&2
exit 1"#,
            log = log.display()
        ),
    );
    let only = ToolDownloadSettings { configured_registries_only: true, ..Default::default() };
    let tools = env.tools().with_downloads(only);
    let err = tools.install("dprint", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert!(err.message.contains("quarantined"), "{}", err.message);
    let calls = fs::read_to_string(&log).unwrap();
    assert_eq!(calls.lines().count(), 1, "{calls}");
    assert!(!calls.contains("registry.npmjs.org"), "{calls}");
}

/// npm tools that share an installer package install together, and uninstalling one
/// keeps what another installed tool still uses. Covered on Formatter-kind tools now
/// that language servers are discovery-only.
#[cfg(unix)]
#[test]
fn npm_tools_with_shared_packages_install_together() {
    let _serial = NPM_INSTALL_LOCK.lock();
    let env = Env::new();
    let log = env.root.parent().unwrap().join("npm-args.txt");
    env.script(&env.sys, "node", "exit 0");
    env.script(
        &env.sys,
        "npm",
        &format!(
            r#"echo "$@" >> '{log}'
prefix=""; for a in "$@"; do [ "$prev" = "--prefix" ] && prefix="$a"; prev="$a"; done
[ "$1" = "install" ] || exit 0
/bin/mkdir -p "$prefix/node_modules/.bin"
for a in "$@"; do case "$a" in
  prettier@latest) n=prettier;;
  oxfmt@latest) n=oxfmt; d=oxfmt;;
  dprint@latest) n=dprint; d=dprint;;
  @devcontainers/cli@latest) n=devcontainer; d=@devcontainers/cli;;
  *) continue;;
esac
d="${{d:-$n}}"; /bin/mkdir -p "$prefix/node_modules/$d"
echo '{{"version":"1.0.0"}}' > "$prefix/node_modules/$d/package.json"
printf '#!/bin/sh\necho 1.0.0\n' > "$prefix/node_modules/.bin/$n"; /bin/chmod +x "$prefix/node_modules/.bin/$n"; d=""
done"#,
            log = log.display()
        ),
    );
    let tools = env.tools();
    for name in ["prettier", "oxfmt", "dprint", "devcontainer"] {
        assert_eq!(
            tools.install(name, &langs(), &CancellationToken::new(), &|_| {}).unwrap().status,
            ToolStatus::Installed
        );
    }
    let installs = fs::read_to_string(&log).unwrap();
    assert!(installs.contains("prettier@latest"), "{installs}");
    assert!(installs.contains("oxfmt@latest"), "{installs}");
    assert!(installs.contains("dprint@latest"), "{installs}");
    assert!(installs.contains("@devcontainers/cli@latest"), "{installs}");

    fs::write(&log, "").unwrap();
    tools.uninstall("devcontainer", &langs()).unwrap();
    let uninstall = fs::read_to_string(&log).unwrap();
    assert!(uninstall.contains("uninstall") && uninstall.contains("@devcontainers/cli"), "{uninstall}");
}

#[test]
fn installed_bundle_is_detected_and_resolvable() {
    let env = Env::new();
    let tools = env.tools();
    assert_eq!(tools.info("java-debug", &langs()).unwrap().status, ToolStatus::Missing);
    let bin = env.root.join("java-debug/bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("com.microsoft.java.debug.plugin.jar"), b"PK").unwrap();
    let info = tools.info("java-debug", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.kind, ToolKind::Debugger);
    assert_eq!(info.languages, ["Java"]);
    let app_data = env.root.parent().unwrap();
    assert_eq!(managed_bundle(app_data, "java-debug"), Some(bin.join("com.microsoft.java.debug.plugin.jar")));
    assert_eq!(managed_bundle(app_data, "jdtls"), None, "not a bundle");
}

#[cfg(unix)]
#[test]
fn custom_paths_win_and_report_their_version() {
    let env = Env::new();
    env.script(&env.sys, "gopls", "echo 'golang.org/x/tools/gopls v0.16.1'");
    let elsewhere = env.sys.parent().unwrap().join("opt/go/bin");
    env.script(&elsewhere, "my-gopls", "echo 'golang.org/x/tools/gopls v0.17.0'");
    let custom =
        BTreeMap::from([("gopls".to_string(), elsewhere.join("my-gopls")), ("zls".to_string(), elsewhere.join("zls"))]);
    let list = env.tools().with_custom_paths(custom).list(&langs());
    let gopls = find(&list, "gopls");
    assert_eq!(gopls.status, ToolStatus::Custom);
    assert_eq!(gopls.path.as_deref(), Some(elsewhere.join("my-gopls").as_path()));
    assert_eq!(gopls.version.as_deref(), Some("0.17.0"));
    assert_eq!(gopls.custom_error, None);
    // A path that does not exist is reported, not silently replaced by detection.
    let zls = find(&list, "zls");
    assert_eq!(zls.status, ToolStatus::Missing);
    assert!(zls.custom_error.as_deref().unwrap().contains("does not exist"));
}

#[test]
fn a_debugger_named_like_its_server_is_listed_by_its_command() {
    let list = Env::new().tools().list(&langs());
    let server = find(&list, "elixir-ls");
    assert_eq!((server.kind, server.command.as_str()), (ToolKind::LanguageServer, "elixir-ls"));
    let debugger = find(&list, "elixir-ls-debugger");
    assert_eq!((debugger.kind, debugger.command.as_str()), (ToolKind::Debugger, "elixir-ls-debugger"));
    assert_eq!(debugger.languages, vec!["Elixir".to_string()]);
}

#[cfg(unix)]
#[test]
fn elixir_ls_lists_its_debugger_and_only_the_debugger_is_installable() {
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 0");
    let list = env.tools().list(&langs());
    let server = find(&list, "elixir-ls");
    assert_eq!(server.install_method.as_deref(), Some("GitHub release"));
    assert!(!server.can_install);
    assert_eq!(server.unavailable_reason, None);
    let debugger = find(&list, "elixir-ls-debugger");
    assert_eq!((debugger.kind, debugger.languages.as_slice()), (ToolKind::Debugger, ["Elixir".to_string()].as_slice()));

    env.script(&env.sys, "elixir", "exit 0");
    let list = env.tools().list(&langs());
    assert!(!find(&list, "elixir-ls").can_install);
    assert!(find(&list, "elixir-ls-debugger").can_install);
}

#[cfg(unix)]
#[test]
fn gem_install_wraps_stubs_with_gem_home() {
    let env = Env::new();
    let sdk = env._tmp.path().join("selected-sdk/bin");
    fs::create_dir_all(&sdk).unwrap();
    // `gem install --no-document --install-dir <home> --bindir <bin> solargraph`
    env.script(
        &sdk,
        "gem",
        r#"home="$4"; bin="$6"; /bin/mkdir -p "$home/gems/solargraph-0.50.0" "$bin"
printf '#!/bin/sh\necho "$GEM_HOME"\n' > "$bin/solargraph"; /bin/chmod +x "$bin/solargraph""#,
    );
    env.script(&sdk, "ruby", "exit 0");
    env.script(&env.sys, "ruby", "exit 99");
    env.script(&env.sys, "gem", "exit 99");
    let tools = env
        .tools()
        .with_runtime(BTreeMap::from([("ruby".into(), sdk.join("ruby"))]), BTreeMap::new())
        .for_tool(registry::find("solargraph").unwrap());
    // solargraph is a language server now: the gem machinery runs directly on its spec.
    let spec = registry::find("solargraph").unwrap();
    let Method::Gem { gem } = spec.method else { panic!("solargraph is a gem tool") };
    tools.install_gem(spec, gem, &CancellationToken::new(), &|_| {}).unwrap();
    let info = tools.info("solargraph", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("0.50.0"));
    let wrapper = env.root.join("solargraph/bin/solargraph");
    assert_eq!(info.path.as_deref(), Some(wrapper.as_path()));
    let out = std::process::Command::new(&wrapper).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), env.root.join("solargraph/gems").to_string_lossy());
}

#[cfg(unix)]
#[test]
fn ruby_lsp_installs_into_the_project_ruby_not_a_private_gem_home() {
    let env = Env::new();
    let sdk = env._tmp.path().join("selected-sdk/bin");
    fs::create_dir_all(&sdk).unwrap();
    let project = env._tmp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let marker = env._tmp.path().join("installed");
    // Homebrew's Ruby: the gem bindir is not on the search path; only the Ruby knows it.
    let bindir = env._tmp.path().join("gems/bin");
    fs::create_dir_all(&bindir).unwrap();
    env.script(&sdk, "ruby", &format!("echo '{}'", bindir.display()));
    // `gem list --exact ruby-lsp` knows the gem once `gem install ruby-lsp` ran, in the cwd it was given.
    env.script(
        &sdk,
        "gem",
        &format!(
            r#"case "$1" in
install) echo "$PWD $@" > '{m}'; printf '#!/bin/sh\n' > '{b}/ruby-lsp'; /bin/chmod +x '{b}/ruby-lsp' ;;
list) [ -f '{m}' ] && echo "ruby-lsp (0.26.11)" ;;
uninstall) /bin/rm -f '{m}' ;;
esac"#,
            m = marker.display(),
            b = bindir.display()
        ),
    );
    env.script(&env.sys, "ruby", "exit 99");
    env.script(&env.sys, "gem", "exit 99");
    let tools = env
        .tools()
        .with_runtime(BTreeMap::from([("ruby".into(), sdk.join("ruby"))]), BTreeMap::new())
        .with_work_dir(Some(project.clone()))
        .for_tool(registry::find("ruby-lsp").unwrap());
    assert_eq!(find(&tools.list(&langs()), "ruby-lsp").status, ToolStatus::Missing);
    // ruby-lsp is a language server now: the gem machinery runs directly on its spec.
    let spec = registry::find("ruby-lsp").unwrap();
    let Method::GemActive { gem } = spec.method else { panic!("ruby-lsp is an active-ruby gem tool") };
    tools.install_gem_active(gem, &CancellationToken::new(), &|_| {}).unwrap();
    let info = tools.info("ruby-lsp", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::OnPath);
    assert_eq!(info.version.as_deref(), Some("0.26.11"));
    // Found in the Ruby's own bindir, not reported as the `gem` command.
    assert_eq!(info.path.as_deref(), Some(bindir.join("ruby-lsp").as_path()));
    // Run in the project (so a version manager picks its Ruby), into the Ruby's own gem home.
    let log = fs::read_to_string(&marker).unwrap();
    assert!(log.starts_with(&*project.canonicalize().unwrap().to_string_lossy()), "{log}");
    assert!(log.contains("install --no-document ruby-lsp") && !log.contains("--install-dir"), "{log}");
    // No private gem home, no wrapper directory on the search path.
    assert!(!env.root.join("ruby-lsp").exists());
    // Uninstalling is refused: language servers are not installed by the IDE.
    let err = tools.uninstall("ruby-lsp", &langs()).unwrap_err();
    assert!(err.message.contains("ruby-lsp is not installed by the IDE"), "{}", err.message);
    assert!(bindir.join("ruby-lsp").exists());
}

/// The .NET tool machinery, driven directly: csharp-ls and roslyn are language servers now,
/// so `install` refuses them (checked in `language_servers_are_refused_and_other_kinds_stay_installable`).
#[cfg(unix)]
static CSHARP_LS_INSTALL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[cfg(unix)]
fn dotnet_options(spec: &ToolSpec) -> DotnetToolOptions {
    let Method::DotnetTool { package, prerelease, min_sdk } = spec.method else { panic!("not a dotnet tool") };
    DotnetToolOptions { package, prerelease, min_sdk }
}

#[cfg(unix)]
#[test]
fn dotnet_tool_install_into_tool_path() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let spec = registry::find("csharp-ls").unwrap();
    env.script(
        &env.sys,
        "dotnet",
        r#"case "$2" in
install) /bin/mkdir -p "$5"; printf '#!/bin/sh\necho "$DOTNET_ROOT"\n' > "$5/csharp-ls"; /bin/chmod +x "$5/csharp-ls" ;;
list) printf 'Package Id      Version      Commands\n----\ncsharp-ls       0.15.0       csharp-ls\n' ;;
esac
[ "$1" = --list-runtimes ] && echo 'Microsoft.NETCore.App 9.0.1 [/opt/dotnet/shared/Microsoft.NETCore.App]'
[ "$1" = --list-sdks ] && echo '9.0.100 [/opt/dotnet/sdk]'
exit 0"#,
    );
    let tools = env.tools().for_tool(spec);
    tools.install_dotnet_tool(spec, dotnet_options(spec), &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    let info = tools.info("csharp-ls", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("0.15.0"));
    let wrapper = env.root.join("csharp-ls/bin/csharp-ls");
    assert_eq!(info.path.as_deref(), Some(wrapper.as_path()));
    let out = std::process::Command::new(&wrapper).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "/opt/dotnet");
}

/// A fake `dotnet` with SDK `sdk` that logs `tool install` arguments to `calls`, and a fake
/// `curl` serving csharp-ls 0.28.0 (net10.0) and 0.29.0 (net11.0) as nuget.org would.
#[cfg(unix)]
fn dotnet_with_nuget(env: &Env, sdk: &str, install: &str) -> PathBuf {
    let calls = env.root.parent().unwrap().join("dotnet-calls");
    env.script(
        &env.sys,
        "dotnet",
        &format!(
            r#"case "$1 $2" in
"tool install") echo "$@" >> '{calls}'; {install} ;;
"tool list") printf 'Package Id      Version      Commands\n----\ncsharp-ls       0.28.0       csharp-ls\n' ;;
"--list-sdks ") [ -n '{sdk}' ] && echo '{sdk} [/opt/dotnet/sdk]' ;;
esac
exit 0"#,
            calls = calls.display(),
        ),
    );
    let leaf = |v: &str| {
        format!(
            r#"{{"catalogEntry":{{"@id":"https://api.nuget.org/v3/catalog0/data/x/csharp-ls.{v}.json","version":"{v}","listed":true}}}}"#
        )
    };
    let fixtures = env.root.parent().unwrap().join("nuget");
    fs::create_dir_all(&fixtures).unwrap();
    let index = fixtures.join("index.json");
    fs::write(
        &index,
        format!(r#"{{"items":[{{"@id":"https://reg/page","items":[{},{}]}}]}}"#, leaf("0.28.0"), leaf("0.29.0")),
    )
    .unwrap();
    for (v, tfm) in [("0.28.0", "net10.0"), ("0.29.0", "net11.0")] {
        fs::write(
            fixtures.join(format!("{v}.json")),
            format!(r#"{{"packageEntries":[{{"fullName":"tools/{tfm}/any/CSharpLanguageServer.dll"}}]}}"#),
        )
        .unwrap();
    }
    env.script(
        &env.sys,
        "curl",
        &format!(
            r#"url=""
while [ $# -gt 0 ]; do case "$1" in -o|-A|-H|--retry|--connect-timeout|--speed-limit|--speed-time) shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
case "$url" in
  */registration5-semver1/csharp-ls/index.json) /bin/cat '{dir}/index.json';;
  */csharp-ls.0.28.0.json) /bin/cat '{dir}/0.28.0.json';;
  */csharp-ls.0.29.0.json) /bin/cat '{dir}/0.29.0.json';;
  *) exit 22;;
esac"#,
            dir = fixtures.display()
        ),
    );
    calls
}

#[cfg(unix)]
const FAKE_TOOL_INSTALL: &str =
    r#"/bin/mkdir -p "$5"; printf '#!/bin/sh\n' > "$5/csharp-ls"; /bin/chmod +x "$5/csharp-ls""#;

#[cfg(unix)]
#[test]
fn dotnet_tool_too_new_for_every_sdk_names_the_sdk_it_needs() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let spec = registry::find("csharp-ls").unwrap();
    let calls = dotnet_with_nuget(&env, "6.0.300", FAKE_TOOL_INSTALL);
    let tools = env.tools().for_tool(spec);
    let err = tools
        .install_dotnet_tool(spec, dotnet_options(spec), &langs(), &CancellationToken::new(), &|_| {})
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    assert_eq!(
        err.message,
        "csharp-ls 0.29.0 requires the .NET 11 SDK; found 6.0.300. Install it from https://dotnet.microsoft.com/download"
    );
    assert!(!calls.exists(), "dotnet tool install ran");
}

#[cfg(unix)]
#[test]
fn dotnet_tool_falls_back_to_the_newest_version_the_sdk_runs() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let spec = registry::find("csharp-ls").unwrap();
    let calls = dotnet_with_nuget(&env, "10.0.403", FAKE_TOOL_INSTALL);
    let events = Mutex::new(Vec::new());
    let emit = |e: InstallEvent| events.lock().push(e);
    let tools = env.tools().for_tool(spec);
    tools.install_dotnet_tool(spec, dotnet_options(spec), &langs(), &CancellationToken::new(), &emit).unwrap();
    let info = tools.info("csharp-ls", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("0.28.0"));
    let call = fs::read_to_string(&calls).unwrap();
    assert!(call.trim_end().ends_with("--verbosity normal --version 0.28.0"), "{call}");
    let said = events.into_inner().into_iter().any(|e| {
        matches!(e, InstallEvent::Line { text } if text == "csharp-ls 0.29.0 needs the .NET 11 SDK, found 10.0.403; installing 0.28.0, the newest version that runs on it")
    });
    assert!(said);
}

#[cfg(unix)]
#[test]
fn dotnet_tool_installs_the_latest_on_a_new_enough_sdk() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let spec = registry::find("csharp-ls").unwrap();
    let calls = dotnet_with_nuget(&env, "11.0.100", FAKE_TOOL_INSTALL);
    let tools = env.tools().for_tool(spec);
    tools.install_dotnet_tool(spec, dotnet_options(spec), &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    let call = fs::read_to_string(&calls).unwrap();
    assert!(!call.contains("--version"), "{call}");
}

#[cfg(unix)]
#[test]
fn dotnet_without_an_sdk_is_reported_before_installing() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let spec = registry::find("csharp-ls").unwrap();
    let calls = dotnet_with_nuget(&env, "", FAKE_TOOL_INSTALL);
    let tools = env.tools().for_tool(spec);
    let err = tools
        .install_dotnet_tool(spec, dotnet_options(spec), &langs(), &CancellationToken::new(), &|_| {})
        .unwrap_err();
    assert!(
        err.message.starts_with("csharp-ls needs the .NET SDK, but `dotnet --list-sdks` lists none"),
        "{}",
        err.message
    );
    assert!(!calls.exists());
}

#[cfg(unix)]
#[test]
fn dotnet_tool_failure_quotes_the_nuget_error_not_the_generic_hint() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let spec = registry::find("csharp-ls").unwrap();
    let calls = dotnet_with_nuget(
        &env,
        "6.0.300",
        r#"echo '  1>/tmp/x/restore.csproj : error NU1202: Package csharp-ls 0.29.0 is not compatible with net6.0 (.NETCoreApp,Version=v6.0) / any.'
echo "Tool 'csharp-ls' failed to install. This failure may have been caused by:"
echo '* You mistyped the name of the tool.'
echo 'For more reasons, including package naming enforcement, visit https://aka.ms/failure-installing-tool'
exit 1"#,
    );
    // nuget.org unreachable: the version check is skipped and the install itself fails.
    env.script(&env.sys, "curl", "exit 6");
    let events = Mutex::new(Vec::new());
    let emit = |e: InstallEvent| events.lock().push(e);
    let tools = env.tools().for_tool(spec);
    let err =
        tools.install_dotnet_tool(spec, dotnet_options(spec), &langs(), &CancellationToken::new(), &emit).unwrap_err();
    assert!(calls.exists());
    assert!(
        err.message.ends_with(
            "failed (exit status: 1): error NU1202: Package csharp-ls 0.29.0 is not compatible with net6.0 (.NETCoreApp,Version=v6.0) / any."
        ),
        "{}",
        err.message
    );
    let skipped = events.into_inner().into_iter().any(
        |e| matches!(e, InstallEvent::Line { text } if text.starts_with("Could not check which csharp-ls version runs on .NET 6.0.300")),
    );
    assert!(skipped);
}

#[cfg(unix)]
#[test]
fn prerelease_dotnet_tool_installs_with_prerelease_on_a_new_enough_sdk() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let spec = registry::find("roslyn-language-server").unwrap();
    let calls = dotnet_with_nuget(
        &env,
        "10.0.404",
        r#"/bin/mkdir -p "$5"; printf '#!/bin/sh\n' > "$5/roslyn-language-server"; /bin/chmod +x "$5/roslyn-language-server""#,
    );
    let tools = env.tools().for_tool(spec);
    tools.install_dotnet_tool(spec, dotnet_options(spec), &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    let info = tools.info("roslyn-language-server", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    let call = fs::read_to_string(&calls).unwrap();
    assert!(call.trim_end().ends_with("--verbosity normal --prerelease"), "{call}");
}

#[cfg(unix)]
#[test]
fn dotnet_tool_on_an_older_sdk_names_the_sdk_and_an_alternative_that_runs_on_it() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let spec = registry::find("roslyn-language-server").unwrap();
    let calls = dotnet_with_nuget(&env, "8.0.416", FAKE_TOOL_INSTALL);
    let tools = env.tools().for_tool(spec);
    let err = tools
        .install_dotnet_tool(spec, dotnet_options(spec), &langs(), &CancellationToken::new(), &|_| {})
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    assert_eq!(
        err.message,
        "Roslyn (C#) needs the .NET 10 SDK or newer; found 8.0.416. Install it from https://dotnet.microsoft.com/download, or install csharp-ls, which runs on it"
    );
    assert!(!calls.exists(), "dotnet tool install ran");
}

#[test]
fn kotlin_debugger_uses_existing_release_recipe_and_language_definition() {
    let spec = registry::find("kotlin-debug-adapter").unwrap();
    assert!(matches!(
        spec.method,
        Method::Release { source: ReleaseSource::GitHub { repo: "fwcd/kotlin-debug-adapter" }, .. }
    ));
    assert!(langs().iter().any(|l| l.debugger.as_ref().is_some_and(|d| d.adapter == spec.name)));
}

#[test]
fn the_installing_request_can_still_cancel_its_shared_install() {
    let owner = CancellationToken::new();
    let slot = match install_slot("taplo", &owner) {
        Ok(slot) => slot,
        Err(_) => panic!("slot already taken"),
    };
    owner.cancel();
    assert!(slot.cancel.is_cancelled());
    release_install_slot("taplo", &slot);
}

/// The Rust servers fallback languages use: listed with their language and homepage,
/// and covered for every platform they publish a build for.
#[test]
fn rust_server_fallbacks_are_listed_with_their_language() {
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 0");
    let tools = env.tools();
    let list = tools.list(&langs());
    for (name, command, language, homepage) in [
        ("markdown-oxide", "markdown-oxide", "Markdown", "https://github.com/Feel-ix-343/markdown-oxide"),
        ("shuck", "shuck", "Shell Script", "https://github.com/ewhauser/shuck"),
        ("rlsp-yaml", "rlsp-yaml", "YAML", "https://github.com/chdalski/rlsp"),
    ] {
        let info = find(&list, name);
        assert_eq!(info.command, command, "{name}");
        assert_eq!(info.languages, [language], "{name}");
        assert_eq!(info.homepage.as_deref(), Some(homepage), "{name}");
        assert_eq!(info.status, ToolStatus::Missing, "{name}");
        assert!(!info.can_install, "{name}: language servers are discovery-only");
        assert_eq!(info.unavailable_reason, None, "{name}");
        assert!(!info.alternatives.is_empty(), "{name}: the primary server it stands in for");
    }
}

/// Asset rules stay honest: every rule picks a file the server actually publishes,
/// and platforms without a native build (shuck on x64 macOS) are not installable.
#[test]
fn rust_server_release_assets_match_published_builds() {
    let mac_arm = Platform { os: Os::Mac, arch: platform::Arch::Arm64 };
    let mac_x64 = Platform { os: Os::Mac, arch: platform::Arch::X64 };
    let linux_x64 = Platform { os: Os::Linux, arch: platform::Arch::X64 };
    let win_x64 = Platform { os: Os::Windows, arch: platform::Arch::X64 };

    let published = |spec_name: &str, platform: Platform| {
        let spec = registry::find(spec_name).unwrap();
        let Method::Release { assets, .. } = spec.method else { panic!("{spec_name} is not a release tool") };
        assets
            .iter()
            .filter(|r| r.os == platform.os && r.arch.is_none_or(|a| a == platform.arch))
            .map(|r| r.pattern)
            .collect::<Vec<_>>()
            .join(", ")
    };

    assert!(published("markdown-oxide", mac_arm).contains("markdown-oxide-v*-aarch64-apple-darwin"));
    assert!(published("markdown-oxide", mac_x64).contains("markdown-oxide-v*-x86_64-apple-darwin"));
    // shuck publishes no x64 macOS build: nothing must be selected there.
    assert_eq!(published("shuck", mac_x64), "");
    assert!(published("shuck", mac_arm).contains("shuck-cli-aarch64-apple-darwin.tar.xz"));
    assert!(published("shuck", linux_x64).contains("shuck-cli-x86_64-unknown-linux-gnu.tar.xz"));
    assert!(published("rlsp-yaml", linux_x64).contains("rlsp-yaml-x86_64-unknown-linux-gnu.tar.gz"));
    assert!(published("rlsp-yaml", win_x64).contains("rlsp-yaml-x86_64-pc-windows-msvc.zip"));
}

#[cfg(unix)]
#[test]
fn rust_analyzer_selects_openvsx_without_rustup() {
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 0");
    let tools = env.tools();
    let spec = registry::find("rust-analyzer").unwrap();
    assert!(matches!(
        tools.install_method(spec),
        Method::Release { source: ReleaseSource::OpenVsx { namespace: "rust-lang", extension: "rust-analyzer" }, .. }
    ));
    let info = tools.info("rust-analyzer", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Missing);
    assert_eq!(info.install_method.as_deref(), Some("Open VSX"));
    assert!(!info.can_install);
    assert_eq!(info.unavailable_reason, None);
    assert!(bin_dirs_in(&env.root, Platform::current()).contains(&env.root.join("rust-analyzer/bin")));
}

#[cfg(unix)]
#[test]
fn rust_analyzer_managed_copy_survives_rustup_becoming_available() {
    let env = Env::new();
    let bin = env.root.join("rust-analyzer/bin");
    env.script(&bin, "rust-analyzer", "echo 'rust-analyzer 1.0.0'");
    for with_rustup in [false, true] {
        if with_rustup {
            env.script(&env.sys, "rustup", "exit 1");
            env.script(&env.sys, "rust-analyzer", "exit 1");
        }
        let info = env.tools().info("rust-analyzer", &langs()).unwrap();
        assert_eq!(info.status, ToolStatus::Installed);
        assert_eq!(info.path.as_deref(), Some(bin.join("rust-analyzer").as_path()));
        assert_eq!(info.install_method.as_deref(), Some("Open VSX"), "Reinstall refreshes the copy in use");
        assert!(!info.can_uninstall, "language servers are discovery-only");
    }
    let err = env.tools().uninstall("rust-analyzer", &langs()).unwrap_err();
    assert!(err.message.contains("rust-analyzer is not installed by the IDE"), "{}", err.message);
    assert!(env.root.join("rust-analyzer").exists(), "the copy stays: discovery still finds it");
}

/// Windows has `python.exe` and `py`, not `python3.exe`; the `WindowsApps` aliases only count
/// when the Store's Python behind them runs.
#[test]
fn windows_python_skips_store_aliases_that_do_not_run() {
    let env = Env::new();
    let aliases = env.sys.parent().unwrap().join("Microsoft").join("WindowsApps");
    env.script(&aliases, "python", "exit 9009");
    env.script(&aliases, "python3", "exit 9009");
    env.script(&env.sys, "py", "echo Python 3.12.0");
    let windows = Platform { os: Os::Windows, arch: platform::Arch::X64 };
    let found = || {
        let dirs = std::env::join_paths([aliases.clone(), env.sys.clone()]).unwrap();
        Tools::with_paths(env.root.clone(), dirs, windows).python().map(|python| {
            let dir = python.parent().unwrap().file_name().unwrap().to_string_lossy().into_owned();
            format!("{dir}/{}", python.file_stem().unwrap().to_string_lossy())
        })
    };
    assert_eq!(found().as_deref(), Some("sysbin/py"));
    fs::remove_file(env.sys.join(if cfg!(windows) { "py.cmd" } else { "py" })).unwrap();
    assert_eq!(found(), None, "only broken aliases are available");
    env.script(&env.sys, "python3", "echo Python 3.12.0");
    assert_eq!(found().as_deref(), Some("sysbin/python3"), "python3 is the final fallback");
    env.script(&env.sys, "python", "echo Python 3.12.0");
    assert_eq!(found().as_deref(), Some("sysbin/python"), "a broken alias must not hide a later interpreter");
    env.script(&aliases, "python", "echo Python 3.13.0");
    assert_eq!(found().as_deref(), Some("WindowsApps/python"), "the Store's Python runs");
}

#[cfg(unix)]
#[test]
fn python_probes_run_in_an_empty_private_directory() {
    let env = Env::new();
    // A stand-in interpreter that reports where it was started.
    env.script(&env.sys, "python3", "pwd; ls -A");
    let tools = env.tools();
    let python = tools.python().unwrap();
    let out = tools.python_command(&python).output().unwrap();
    let out = String::from_utf8(out.stdout).unwrap();
    let dir = env.root.join(".python-cwd");
    assert_eq!(out.trim(), dir.canonicalize().unwrap().to_string_lossy());
}

#[cfg(unix)]
#[test]
fn go_installers_use_selected_sdk_instead_of_broken_mise_shim() {
    for spec in registry::TOOLS.iter().filter(|s| matches!(s.method, registry::Method::Go { .. })) {
        let env = Env::new();
        env.script(&env.sys, "go", "echo 'mise ERROR No version is set for shim: go' >&2; exit 1");
        let sdk = env._tmp.path().join("selected go");
        let log = env._tmp.path().join("go.log");
        env.script(
            &sdk.join("bin"),
            "go",
            &format!(
                r#"
[ "$GOROOT" = '{sdk}' ] || exit 99
echo "$@" >> '{log}'
case "$1" in
install) printf '#!/bin/sh\necho 1.2.3\n' > "$GOBIN/{command}"; /bin/chmod +x "$GOBIN/{command}" ;;
version) echo 'mod example.com/tool v1.2.3' ;;
esac
"#,
                sdk = sdk.display(),
                log = log.display(),
                command = spec.commands[0]
            ),
        );
        let tools = env.tools().with_runtime(
            BTreeMap::from([("go".into(), sdk.join("bin/go"))]),
            BTreeMap::from([("GOROOT".into(), sdk.to_string_lossy().into_owned())]),
        );
        // Language servers are refused at `install`; the go machinery runs directly.
        let registry::Method::Go { module } = spec.method else { unreachable!() };
        tools.install_go(spec, module, &CancellationToken::new(), &|_| {}).unwrap();
        let info = tools.info(spec.name, &langs()).unwrap();
        assert_eq!(info.status, ToolStatus::Installed, "{}", spec.name);
        assert_eq!(info.version.as_deref(), Some("1.2.3"));
        let log = fs::read_to_string(log).unwrap();
        assert!(log.contains("install -v ") && log.contains("version -m"), "{log}");
        if spec.kind == ToolKind::Debugger {
            tools.uninstall(spec.name, &langs()).unwrap();
            assert!(
                env.tools()
                    .install(spec.name, &langs(), &CancellationToken::new(), &|_| {})
                    .unwrap_err()
                    .message
                    .contains("failed")
            );
        } else {
            assert!(
                env.tools()
                    .install(spec.name, &langs(), &CancellationToken::new(), &|_| {})
                    .unwrap_err()
                    .message
                    .contains("is not installed by the IDE")
            );
        }
    }
}

/// Installs of one tool name share a process-wide slot: tests installing debugpy take turns.
#[cfg(unix)]
static DEBUGPY_INSTALL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[cfg(unix)]
#[test]
fn selected_python_is_used_for_pip_and_uv_even_with_a_versioned_filename() {
    let _guard = DEBUGPY_INSTALL.lock();
    let env = Env::new();
    env.script(&env.sys, "python3", "exit 99");
    let sdk = env._tmp.path().join("python-sdk");
    let pip_log = env._tmp.path().join("pip.log");
    env.script(
        &sdk,
        "python3.14",
        &format!(
            r#"
echo "$@" >> '{log}'
[ "$1" = "-c" ] && exit 1
while [ $# -gt 0 ]; do
    if [ "$1" = "--target" ]; then
        /bin/mkdir -p "$2/debugpy" "$2/debugpy-1.2.3.dist-info"
        /usr/bin/touch "$2/debugpy/__init__.py"
        exit 0
    fi
    shift
done
exit 1
"#,
            log = pip_log.display()
        ),
    );
    let tools = env.tools().with_runtime(BTreeMap::from([("python".into(), sdk.join("python3.14"))]), BTreeMap::new());
    assert_eq!(tools.python(), Some(sdk.join("python3.14")));
    let info = tools.install("debugpy", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("1.2.3"));
    assert!(fs::read_to_string(pip_log).unwrap().contains("-m pip install"));
    let log = env._tmp.path().join("uv.log");
    env.script(&env.sys, "uv", &format!("echo \"$@\" >> '{}'; exit 1", log.display()));
    // ruff is a language server now: the venv machinery runs directly on its spec.
    let ruff = registry::find("ruff").unwrap();
    let Method::PipVenv { package } = ruff.method else { panic!("ruff is a venv tool") };
    let _ = tools.install_venv(ruff, package, &CancellationToken::new(), &|_| {});
    let args = fs::read_to_string(log).unwrap();
    assert!(args.contains(&format!("--python {}", sdk.join("python3.14").display())), "{args}");
}

/// A virtualenv made by uv has no pip: debugpy's private copy is made with pip through uv.
#[cfg(unix)]
#[test]
fn debugpy_installs_through_uv_when_the_selected_python_has_no_pip() {
    let _guard = DEBUGPY_INSTALL.lock();
    let env = Env::new();
    let venv = env._tmp.path().join("project/.venv/bin");
    env.script(&venv, "python", "echo \"$(basename \"$0\"): No module named pip\" >&2; exit 1");
    let log = env._tmp.path().join("uv.log");
    env.script(
        &env.sys,
        "uv",
        &format!(
            r#"
echo "$@" >> '{log}'
while [ $# -gt 0 ]; do
    if [ "$1" = "--target" ]; then
        /bin/mkdir -p "$2/debugpy" "$2/debugpy-1.8.0.dist-info"
        /usr/bin/touch "$2/debugpy/__init__.py"
        exit 0
    fi
    shift
done
exit 1
"#,
            log = log.display()
        ),
    );
    let tools = env.tools().with_runtime(BTreeMap::from([("python".into(), venv.join("python"))]), BTreeMap::new());
    let lines = Mutex::new(Vec::new());
    let info = tools
        .install("debugpy", &langs(), &CancellationToken::new(), &|e| {
            if let InstallEvent::Line { text } = e {
                lines.lock().push(text);
            }
        })
        .unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("1.8.0"));
    let args = fs::read_to_string(log).unwrap();
    assert!(args.starts_with("tool run pip install "), "{args}");
    assert!(args.contains("--platform any"), "{args}");
    assert!(lines.lock().iter().any(|l| l.contains("has no pip")));
}

#[test]
fn a_cancelled_install_leaves_the_previous_one_in_place() {
    let tmp = tempfile::tempdir().unwrap();
    let (pkg, dest, aside) = (tmp.path().join("pkg"), tmp.path().join("tool"), tmp.path().join(".previous-tool"));
    fs::create_dir_all(&pkg).unwrap();
    fs::write(pkg.join("new"), "").unwrap();
    fs::create_dir_all(&dest).unwrap();
    fs::write(dest.join("old"), "").unwrap();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = put_in_place(&pkg, &dest, &aside, &cancel).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled);
    assert!(dest.join("old").exists() && pkg.join("new").exists() && !aside.exists());

    put_in_place(&pkg, &dest, &aside, &CancellationToken::new()).unwrap();
    assert!(dest.join("new").exists() && !dest.join("old").exists());
    assert!(aside.join("old").exists(), "the previous install is moved aside");
}

/// An npm tool the IDE installed is offered the version the user's npm registry has now;
/// language servers are no longer managed, so they never appear.
#[cfg(unix)]
#[test]
fn npm_tools_report_a_newer_registry_version() {
    let env = Env::new();
    let sdk = env._tmp.path().join("node-sdk/bin");
    let modules = env.root.join("node_modules");
    env.script(&modules.join(".bin"), "prettier", "echo 3.4.2");
    fs::create_dir_all(modules.join("prettier")).unwrap();
    fs::write(modules.join("prettier/package.json"), r#"{"version":"3.4.2"}"#).unwrap();
    env.script(&sdk, "node", "exit 0");
    let tools = |latest: &str| {
        env.script(&sdk, "npm", &format!(r#"[ "$1 $2 $3" = "view prettier version" ] && echo {latest}"#));
        env.tools().with_runtime(BTreeMap::from([("node".into(), sdk.join("node"))]), BTreeMap::new())
    };
    let cancel = CancellationToken::new();
    assert_eq!(tools("3.4.2").updates(&cancel).unwrap(), vec![]);
    assert_eq!(
        tools("5.6.1").updates(&cancel).unwrap(),
        vec![ToolUpdate { name: "prettier".into(), current: "3.4.2".into(), latest: "5.6.1".into() }]
    );

    // A managed language-server copy is not offered updates anymore.
    env.script(&modules.join(".bin"), "vtsls", "echo 0.2.9");
    fs::create_dir_all(modules.join("@vtsls/language-server")).unwrap();
    fs::write(modules.join("@vtsls/language-server/package.json"), r#"{"version":"0.2.9"}"#).unwrap();
    let updates = tools("9.9.9").updates(&cancel).unwrap();
    assert!(!updates.iter().any(|u| u.name == "vtsls"), "{updates:?}");
}

/// Tools › Download sources: a configured mirror serves a GitHub release the official host
/// cannot, and the official host is kept as the fallback.
#[cfg(unix)]
#[test]
fn a_mirror_serves_what_the_official_host_cannot() {
    let env = Env::new();
    let fixtures = env.root.parent().unwrap().join("fixtures");
    fs::create_dir_all(&fixtures).unwrap();
    // js-debug again: a Debugger-kind GitHub release tool.
    let archive = fixtures.join("js-debug.tar.gz");
    {
        let gz = flate2::write::GzEncoder::new(fs::File::create(&archive).unwrap(), flate2::Compression::fast());
        let mut b = tar::Builder::new(gz);
        let body = b"#!/bin/sh\necho 1.97.0\n";
        let mut h = tar::Header::new_gnu();
        h.set_size(body.len() as u64);
        h.set_mode(0o755);
        h.set_cksum();
        b.append_data(&mut h, "dapDebugServer.js", &body[..]).unwrap();
        b.into_inner().unwrap().finish().unwrap();
    }
    let digest = sources::sha256_file(&archive).unwrap();
    // Release assets live on github.com: only those addresses are mirrored.
    let assets: Vec<String> = ["darwin-arm64.tar.gz", "darwin-x64.tar.gz", "linux-x64.tar.gz", "linux-arm64.tar.gz"]
        .iter()
        .map(|s| {
            format!(
                r#"{{"name":"js-debug-dap-1.97.0-{s}","browser_download_url":"https://github.com/microsoft/vscode-js-debug/releases/download/1.97.0/{s}","size":{},"digest":"sha256:{digest}"}}"#,
                fs::metadata(&archive).unwrap().len()
            )
        })
        .collect();
    let json = fixtures.join("release.json");
    fs::write(&json, format!(r#"{{"tag_name":"1.97.0","assets":[{}]}}"#, assets.join(","))).unwrap();
    // The mirror serves the asset; the official host is unreachable.
    let log = fixtures.join("asked.log");
    env.script(
        &env.sys,
        "curl",
        &format!(
            r#"out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -A|-H|--retry|--connect-timeout) shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
/bin/echo "$url" >> '{log}'
case "$url" in
  https://api.github.com/*) /bin/cat '{json}';;
  https://mirror.test/https://github.com/*) /bin/cp '{archive}' "$out";;
  *) exit 22;;
esac"#,
            log = log.display(),
            json = json.display(),
            archive = archive.display()
        ),
    );
    // The first mirror is down: the next one is tried before the official host.
    let downloads = ToolDownloadSettings {
        github_mirror: "https://down.mirror.test/, https://mirror.test/".into(),
        ..Default::default()
    };
    let emit = |_: InstallEvent| {};
    env.tools().with_downloads(downloads).install("js-debug", &langs(), &CancellationToken::new(), &emit).unwrap();
    let asked = fs::read_to_string(&log).unwrap();
    // A configured mirror is tried first — waiting for a slow official host would defeat it.
    let down_at = asked.find("https://down.mirror.test/https://github.com/").expect("the first mirror is tried");
    let mirror_at = asked.find("https://mirror.test/https://github.com/").expect("the second mirror is tried");
    assert!(down_at < mirror_at, "mirrors go in order: {asked}");
    assert!(!asked[..down_at].contains("releases/download"), "the mirrors go first: {asked}");
    assert!(
        !asked.lines().any(|l| l.starts_with("https://github.com/") && l.contains("releases/download")),
        "the official host is not needed: {asked}"
    );
}

/// A mirror may only deliver bytes something can vouch for; the official host may not.
#[test]
fn a_mirror_never_installs_what_it_alone_vouches_for() {
    let tmp = tempfile::tempdir().unwrap();
    let archive = tmp.path().join("tool.tar.gz");
    fs::write(&archive, b"bytes").unwrap();
    let digest = sources::sha256_file(&archive).unwrap();
    let dl = |sha256: Option<&str>| sources::Download {
        version: "1.0.0".into(),
        name: "tool.tar.gz".into(),
        url: "https://github.com/o/r/releases/download/v1/tool.tar.gz".into(),
        size: None,
        sha256: sha256.map(str::to_owned),
        checksum_url: None,
    };
    let lines = Mutex::new(Vec::new());
    let emit = |e: InstallEvent| {
        if let InstallEvent::Line { text } = e {
            lines.lock().push(text);
        }
    };

    // Nothing published: the official host is trusted, a mirror is not.
    check_sha256(&archive, &dl(None), None, false, &emit).unwrap();
    let err = check_sha256(&archive, &dl(None), None, true, &emit).unwrap_err();
    assert!(err.message.contains("no published checksum"), "{}", err.message);

    // A matching hash passes from either source.
    check_sha256(&archive, &dl(Some(&digest)), Some(&digest), true, &emit).unwrap();
    assert!(lines.lock().iter().any(|l| l.contains("Checksum verified")));

    // A mismatch is refused whoever served it.
    let err = check_sha256(&archive, &dl(Some(&digest)), Some(&"0".repeat(64)), true, &emit).unwrap_err();
    assert!(err.message.contains("checksum mismatch"), "{}", err.message);
}

#[cfg(unix)]
#[test]
fn managed_gh_is_detected_on_tools_bin_dirs_and_available_to_http() {
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 0");
    let app_data = env.root.parent().unwrap();
    let gh_bin = env.root.join("gh/bin");
    assert!(tools_bin_dirs(app_data).contains(&gh_bin));

    let missing = env.tools().info("gh", &[]).unwrap();
    assert_eq!(missing.kind, ToolKind::Cli);
    assert_eq!(missing.status, ToolStatus::Missing);
    assert!(missing.can_install);

    env.script(&gh_bin, "gh", "echo 'gh version 2.106.0 (2026-11-20)'");
    let installed = env.tools().info("gh", &[]).unwrap();
    assert_eq!(installed.status, ToolStatus::Installed);
    assert_eq!(installed.version.as_deref(), Some("2.106.0"));
    assert!(installed.can_uninstall);

    let http = env.tools().http().unwrap();
    assert_eq!(http.gh_path(), Some(gh_bin.join("gh").as_path()));
}

#[test]
fn swiftlint_is_an_installable_tool_of_swift() {
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 0");
    let tool = env.tools().info("swiftlint", &[]).unwrap();
    assert_eq!((tool.kind, tool.status, tool.can_install), (ToolKind::Cli, ToolStatus::Missing, true));
    assert_eq!(tool.languages, ["Swift"]);
}

#[test]
fn an_npm_tsserver_plugin_is_installed_at_its_pinned_version_only() {
    let env = Env::new();
    let app_data = env.root.parent().unwrap();
    let pkg = env.root.join("node_modules/@css-modules-kit/ts-plugin");
    let status = || env.tools().info("css-modules-kit", &langs()).unwrap();
    assert_eq!(status().status, ToolStatus::Missing);
    assert_eq!(managed_npm_plugin(app_data, "css-modules-kit"), None);

    fs::create_dir_all(&pkg).unwrap();
    let pinned = registry::CSS_MODULES_KIT.rsplit_once('@').unwrap().1;
    fs::write(pkg.join("package.json"), format!(r#"{{"version":"{pinned}"}}"#)).unwrap();
    let info = status();
    assert_eq!((info.status, info.version.as_deref()), (ToolStatus::Installed, Some(pinned)));
    assert_eq!(info.kind, ToolKind::Plugin);
    assert!(info.can_uninstall);
    assert_eq!(managed_npm_plugin(app_data, "css-modules-kit"), Some(env.root.clone()));

    // An older pin's copy is offered again, as the new pin.
    fs::write(pkg.join("package.json"), r#"{"version":"0.0.1"}"#).unwrap();
    assert_eq!(status().status, ToolStatus::Missing);
    assert_eq!(managed_npm_plugin(app_data, "css-modules-kit"), None);
}

#[test]
fn netcoredbg_is_installable_only_where_samsung_publishes_a_build() {
    for (os, arch, no_build) in [
        (Os::Mac, platform::Arch::Arm64, None),
        (Os::Mac, platform::Arch::X64, Some("for Intel Macs")),
        (Os::Linux, platform::Arch::X64, None),
        (Os::Linux, platform::Arch::Arm64, None),
        (Os::Windows, platform::Arch::X64, None),
        (Os::Windows, platform::Arch::Arm64, Some("for Windows on ARM64")),
    ] {
        let env = Env::new();
        // curl exists, so a platform with a build is installable.
        let curl = env.sys.join(if os == Os::Windows { "curl.exe" } else { "curl" });
        fs::write(&curl, "").unwrap();
        #[cfg(unix)]
        archive::make_executable(&curl).unwrap();
        let path = std::env::join_paths([&env.sys]).unwrap();
        let tools = Tools::with_paths(env.root.clone(), path, Platform { os, arch });
        let info = tools.info("netcoredbg", &langs()).unwrap();
        let reason = info.unavailable_reason.unwrap_or_default();
        match no_build {
            Some(platform) => {
                assert!(!info.can_install, "{os:?} {arch:?}");
                assert!(reason.contains(platform) && reason.contains("Build it from source"), "{reason}");
                // Refused before anything is downloaded, so offline says the same.
                let error = tools.install("netcoredbg", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
                assert_eq!(error.message, reason);
            }
            None => assert!(!reason.contains("netcoredbg"), "{os:?} {arch:?}: {reason}"),
        }
    }
}

#[test]
fn an_intel_mac_cannot_install_an_arm64_only_release() {
    let method = registry::find("netcoredbg").unwrap().method;
    for (arch, buildable) in [(platform::Arch::X64, false), (platform::Arch::Arm64, true)] {
        let env = Env::new();
        // No curl on the fake PATH: a platform with a build asks for it, one without says so.
        let tools = Tools::with_paths(env.root.clone(), OsString::new(), Platform { os: Os::Mac, arch });
        let reason = tools.method_missing(method).unwrap();
        assert_eq!(reason.contains("curl"), buildable, "{reason}");
    }
}

#[cfg(unix)]
#[test]
fn netcoredbg_on_path_or_in_settings_is_used_without_a_prebuilt_release() {
    let env = Env::new();
    env.script(&env.sys, "netcoredbg", "echo");
    let chosen = env.sys.join("netcoredbg");
    let intel = Platform { os: Os::Mac, arch: platform::Arch::X64 };
    let path = std::env::join_paths([&env.sys]).unwrap();
    let info = Tools::with_paths(env.root.clone(), path, intel).info("netcoredbg", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::OnPath);
    assert_eq!(info.path, Some(chosen.clone().into()));

    let info = Tools::with_paths(env.root.clone(), OsString::new(), intel)
        .with_custom_paths([("netcoredbg".to_owned(), chosen.clone())].into())
        .info("netcoredbg", &langs())
        .unwrap();
    assert_eq!(info.status, ToolStatus::Custom);
    assert_eq!(info.path, Some(chosen.into()));
}
