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

fn find_catalog<'a>(list: &'a [ToolCatalogEntry], name: &str) -> &'a ToolCatalogEntry {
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
            let previous = env.root.join("lombok/bin/lombok-1.18.48-openidea.3.jar");
            fs::write(&previous, b"previous bundled agent").unwrap();
            let tools = Tools::with_paths(env.root.clone(), OsString::new(), Platform { os, arch });
            let info = tools.info("lombok", &[]).unwrap();
            let path = managed_bundle(env.root.parent().unwrap(), "lombok").unwrap();
            assert_eq!(info.status, ToolStatus::Installed);
            assert_eq!(info.version.as_deref(), Some("1.18.48-openidea.4"));
            assert_eq!(info.path, Some(path.clone().into()));
            assert_eq!(path.file_name().unwrap(), "lombok-1.18.48-openidea.4.jar");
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
fn only_the_named_tools_are_checked() {
    let env = Env::new();
    let all = env.tools().list(&langs());
    let some = env.tools().list_named(&["vtsls".into(), "no-such-tool".into(), "ty".into()], &langs());
    assert_eq!(some.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["ty", "vtsls"]);
    for tool in &some {
        assert_eq!(serde_json::to_value(tool).unwrap(), serde_json::to_value(find(&all, &tool.name)).unwrap());
    }
    assert!(env.tools().list_named(&[], &langs()).is_empty());
}

#[test]
fn everything_missing_on_an_empty_system() {
    let env = Env::new();
    let list = env.tools().list(&langs());
    let ra = find(&list, "rust-analyzer");
    assert_eq!(ra.status, ToolStatus::Missing);
    assert_eq!(ra.languages, vec!["Rust".to_string()]);
    assert!(!ra.can_install, "curl is not on the fake PATH");
    assert!(ra.unavailable_reason.as_deref().unwrap().contains("curl"));
    let vtsls = find(&list, "vtsls");
    assert!(vtsls.languages.iter().any(|l| l == "TypeScript"));
    assert!(vtsls.unavailable_reason.as_deref().unwrap().contains("npm"));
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
    // Gem tools need Ruby.
    assert!(find(&list, "solargraph").unavailable_reason.as_deref().unwrap().contains("Ruby"));
    // Shared npm package: each server is its own row.
    assert_eq!(find(&list, "vscode-css-language-server").install_method.as_deref(), Some("npm"));
    let sass = find(&list, "some-sass-language-server");
    assert_eq!(sass.install_method.as_deref(), Some("npm"));
    assert_eq!(sass.languages, ["Sass"]);
    assert!(find(&list, "delve").kind == ToolKind::Debugger);
}

#[test]
fn catalog_lists_tool_identity_without_installation_probing() {
    let list = catalog(&langs());
    let ra = find_catalog(&list, "rust-analyzer");
    assert_eq!(ra.display_name, "rust-analyzer");
    assert_eq!(ra.kind, ToolKind::LanguageServer);
    assert_eq!(ra.command, "rust-analyzer");
    assert_eq!(ra.languages, ["Rust"]);
    let vtsls = find_catalog(&list, "vtsls");
    assert_eq!(vtsls.display_name, "vtsls (TypeScript)");
    assert_eq!(vtsls.alternatives, ["vtsls", "web-ls", "typescript-language-server"]);
    assert!(vtsls.languages.iter().any(|l| l == "TypeScript"));
    let angular = find_catalog(&list, "angular-language-server");
    assert_eq!(angular.command, "ngserver");
    assert_eq!(angular.languages, ["HTML", "TypeScript"]);
    let ty = find_catalog(&list, "ty");
    assert_eq!(ty.command, "ty");
    assert!(ty.languages.iter().any(|l| l == "Python"));
}

#[test]
fn web_ls_is_installable_as_the_second_choice() {
    let languages = langs();
    let catalog = catalog(&languages);
    let web = find_catalog(&catalog, "web-ls");
    assert_eq!(web.kind, ToolKind::LanguageServer);
    assert_eq!(web.command, "web-ls");
    assert_eq!(web.languages.len(), 11);
    for server in [
        "vtsls",
        "vscode-html-language-server",
        "vscode-css-language-server",
        "vue-language-server",
        "svelte-language-server",
        "astro-ls",
    ] {
        let primary = find_catalog(&catalog, server);
        assert_eq!(primary.alternatives[0], server);
        assert_eq!(primary.alternatives[1], "web-ls");
    }
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 1");
    let info = env.tools().info("web-ls", &languages).unwrap();
    assert!(info.can_install, "{:?}", info.unavailable_reason);
    assert_eq!(info.install_method.as_deref(), Some("GitHub release"));
    assert_eq!(info.status, ToolStatus::Missing);
}

#[test]
fn web_ls_releases_match_native_packages_and_checksums() {
    let spec = registry::find("web-ls").unwrap();
    let Method::Release { source: ReleaseSource::GitHub { repo }, assets, locate } = spec.method else {
        panic!("expected a GitHub release");
    };
    assert_eq!(repo, "l0ng-ai/web-ls");
    assert_eq!(locate, &["web-ls"]);
    let packages = [
        (Os::Mac, Arch::X64, "web-ls-macos-x86_64.gz"),
        (Os::Mac, Arch::Arm64, "web-ls-macos-aarch64.gz"),
        (Os::Linux, Arch::X64, "web-ls-linux-x86_64.gz"),
        (Os::Linux, Arch::Arm64, "web-ls-linux-aarch64.gz"),
        (Os::Windows, Arch::X64, "web-ls-windows-x86_64.zip"),
        (Os::Windows, Arch::Arm64, "web-ls-windows-aarch64.zip"),
    ];
    let files: Vec<_> = packages
        .iter()
        .flat_map(|(_, _, name)| [format!("{name}.sha256"), name.to_string()])
        .map(
            |name| serde_json::json!({"name": name, "browser_download_url": format!("https://example.invalid/{name}")}),
        )
        .collect();
    let release = serde_json::json!({"tag_name": "v0.1.0", "assets": files}).to_string();
    for (os, arch, name) in packages {
        let dl = sources::github_pick(&release, assets, Platform { os, arch }).unwrap();
        assert_eq!(dl.name, name);
        assert_eq!(dl.version, "0.1.0");
        assert_eq!(dl.checksum_url.unwrap(), format!("{}.sha256", dl.url));
    }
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
    assert_eq!(find(&list, "vtsls").alternatives, ["vtsls", "web-ls", "typescript-language-server"]);
    let java = ["java-analyzer", "jdtls", "kmp-lsp"];
    for name in java {
        assert_eq!(find(&list, name).alternatives, java);
        let languages: &[&str] = match name {
            // It completes Spring Boot configuration keys in YAML.
            "java-analyzer" => &["Java", "YAML"],
            "kmp-lsp" => &["Java", "Kotlin"],
            _ => &["Java"],
        };
        assert_eq!(find(&list, name).languages, languages);
    }
    for name in ["kotlin-lsp", "kotlin-language-server"] {
        assert_eq!(find(&list, name).alternatives, ["kotlin-lsp", "kotlin-language-server", "kmp-lsp"]);
    }
    let php = ["intelephense", "phpantom", "phpactor", "phoxite", "devsense-php-ls"];
    for name in php {
        assert_eq!(find(&list, name).alternatives, php);
    }
    let phpantom = find(&list, "phpantom");
    assert!(phpantom.can_install, "{:?}", phpantom.unavailable_reason);
    assert!(find(&list, "laravel-lsp").alternatives.is_empty());
    // A regular server after a fallback starts no group with it.
    assert!(find(&list, "ruff").alternatives.is_empty());
}

#[test]
fn a_languages_main_server_is_replaced_by_its_fallbacks_only() {
    let langs = langs();
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 1");
    let list = env.tools().list(&langs);
    assert_eq!(find(&list, "vue-language-server").alternatives, ["vue-language-server", "web-ls"]);
    for name in ["angular-language-server", "yaml-language-server", "gopls", "clangd"] {
        assert_eq!(find(&list, name).alternatives, [name]);
    }
    for l in &langs {
        let Some(first) = l.language_servers.first() else { continue };
        assert!(find(&list, &first.name).alternatives.contains(&first.name), "{} in {}", first.name, l.name);
    }
    // These only add to the servers before them.
    for name in ["eslint", "oxlint", "biome", "stylelint", "tailwindcss-language-server", "laravel-lsp", "djlsp"] {
        assert!(find(&list, name).alternatives.is_empty(), "{name}");
    }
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
        assert!(tool.can_install, "{name}: uv alone is enough");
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
    // curl present → release tools are installable (on platforms with a build).
    let marksman = find(&list, "marksman");
    assert!(marksman.can_install, "{:?}", marksman.unavailable_reason);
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
    assert!(info.can_install);
    env.script(&env.sys, "rust-analyzer", "echo 'rust-analyzer 1.85.0 (4d91de4e 2025-02-17)'");
    let info = tools.info("rust-analyzer", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("1.85.0"));
}

#[cfg(unix)]
#[test]
fn managed_tools_win_over_path_and_report_manifest_versions() {
    #[cfg(unix)]
    let _serial = MARKSMAN_INSTALL.lock();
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
    assert!(m.can_uninstall);
    let v = find(&list, "vtsls");
    assert_eq!(v.status, ToolStatus::Installed);
    assert_eq!(v.version.as_deref(), Some("0.2.9"));

    let info = env.tools().uninstall("marksman", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::OnPath);
    assert!(!env.root.join("marksman").exists());
}

#[cfg(unix)]
#[test]
fn a_located_debug_adapter_off_the_path_is_available() {
    let env = Env::new();
    let xcode = env.sys.parent().unwrap().join("Xcode/usr/bin");
    env.script(&xcode, "lldb-dap", "exit 0");
    let located = xcode.join("lldb-dap");
    assert_eq!(find(&env.tools().list(&langs()), "lldb-dap").status, ToolStatus::Missing);
    let tools = env.tools().with_locator(move |command| (command == "lldb-dap").then(|| located.clone()));
    let list = tools.list(&langs());
    let info = find(&list, "lldb-dap");
    assert_eq!(info.status, ToolStatus::OnPath);
    assert_eq!(info.path.as_deref().map(Path::new), Some(xcode.join("lldb-dap").as_path()));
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
        node_download: None,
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

/// A slow joiner emit must not be dropped when its 256-slot queue fills; it still needs the result.
#[test]
fn joined_install_survives_a_full_event_queue() {
    let slot = match install_slot("full-queue-join-slot", &CancellationToken::new()) {
        Ok(slot) => slot,
        Err(_) => panic!("no install is running"),
    };
    let ok = ToolInfo {
        name: "test-tool".into(),
        display_name: "Test Tool".into(),
        kind: ToolKind::LanguageServer,
        command: "test-tool".into(),
        languages: vec![],
        status: ToolStatus::Installed,
        path: None,
        version: Some("2.0".into()),
        install_method: None,
        can_install: true,
        node_download: None,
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
    // Subscribe before the flood: broadcasting first can finish 1_000 sends before the joiner
    // is on `listeners`, and the old drop-on-full bug never runs.
    let joiner = {
        let slot = slot.clone();
        std::thread::spawn(move || {
            join_install(&slot, &CancellationToken::new(), &|e| {
                if matches!(e, InstallEvent::Line { .. }) {
                    std::thread::sleep(Duration::from_millis(1));
                }
            })
        })
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while slot.listeners.lock().is_empty() {
        if std::time::Instant::now() > deadline {
            panic!("joiner did not subscribe");
        }
        std::thread::yield_now();
    }
    for i in 0..1000 {
        slot.broadcast(InstallEvent::Line { text: format!("line {i}") });
    }
    // Stay "installing" long enough for a slow joiner to drain a dropped listener and
    // mistake Disconnected for finish while `result` is still empty.
    std::thread::sleep(Duration::from_millis(500));
    release_install_slot("full-queue-join-slot", &slot);
    slot.finish(Ok(ok));
    let info = joiner.join().unwrap().unwrap();
    assert_eq!(info.version.as_deref(), Some("2.0"));
    match install_slot("full-queue-join-slot", &CancellationToken::new()) {
        Ok(fresh) => release_install_slot("full-queue-join-slot", &fresh),
        Err(_) => panic!("the finished install still holds its slot"),
    }
}

/// Finish must still deliver the result when it lands while the joiner queue is full.
#[test]
fn joined_install_gets_the_result_when_finish_races_a_full_queue() {
    let slot = match install_slot("full-queue-finish-slot", &CancellationToken::new()) {
        Ok(slot) => slot,
        Err(_) => panic!("no install is running"),
    };
    let ok = ToolInfo {
        name: "test-tool".into(),
        display_name: "Test Tool".into(),
        kind: ToolKind::LanguageServer,
        command: "test-tool".into(),
        languages: vec![],
        status: ToolStatus::Installed,
        path: None,
        version: Some("3.0".into()),
        install_method: None,
        can_install: true,
        node_download: None,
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
    let joiner = {
        let slot = slot.clone();
        std::thread::spawn(move || {
            join_install(&slot, &CancellationToken::new(), &|e| {
                if matches!(e, InstallEvent::Line { .. }) {
                    std::thread::sleep(Duration::from_millis(1));
                }
            })
        })
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while slot.listeners.lock().is_empty() {
        if std::time::Instant::now() > deadline {
            panic!("joiner did not subscribe");
        }
        std::thread::yield_now();
    }
    for i in 0..1000 {
        slot.broadcast(InstallEvent::Line { text: format!("line {i}") });
    }
    release_install_slot("full-queue-finish-slot", &slot);
    slot.finish(Ok(ok));
    let info = joiner.join().unwrap().expect("joiner hung or lost the finish result");
    assert_eq!(info.version.as_deref(), Some("3.0"));
    match install_slot("full-queue-finish-slot", &CancellationToken::new()) {
        Ok(fresh) => release_install_slot("full-queue-finish-slot", &fresh),
        Err(_) => panic!("the finished install still holds its slot"),
    }
}

/// Full release install through a fake `curl` that serves a local release JSON and archive.
#[cfg(unix)]
#[test]
fn release_install_end_to_end_without_network() {
    let env = Env::new();
    let fixtures = env.root.parent().unwrap().join("fixtures");
    fs::create_dir_all(&fixtures).unwrap();
    let archive = fixtures.join("lls.tar.gz");
    {
        let gz = flate2::write::GzEncoder::new(fs::File::create(&archive).unwrap(), flate2::Compression::fast());
        let mut b = tar::Builder::new(gz);
        let body = b"#!/bin/sh\necho 3.13.5\n";
        let mut h = tar::Header::new_gnu();
        h.set_size(body.len() as u64);
        h.set_mode(0o755);
        h.set_cksum();
        b.append_data(&mut h, "bin/lua-language-server", &body[..]).unwrap();
        b.into_inner().unwrap().finish().unwrap();
    }
    let digest = sources::sha256_file(&archive).unwrap();
    let assets: Vec<String> = ["darwin-arm64.tar.gz", "darwin-x64.tar.gz", "linux-x64.tar.gz", "linux-arm64.tar.gz"]
        .iter()
        .map(|s| {
            format!(
                r#"{{"name":"lua-language-server-3.13.5-{s}","browser_download_url":"https://example.invalid/{s}","size":{},"digest":"sha256:{digest}"}}"#,
                fs::metadata(&archive).unwrap().len()
            )
        })
        .collect();
    let json = fixtures.join("release.json");
    fs::write(&json, format!(r#"{{"tag_name":"3.13.5","assets":[{}]}}"#, assets.join(","))).unwrap();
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
    let info = env.tools().install("lua-language-server", &langs(), &CancellationToken::new(), &emit).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("3.13.5"));
    let exe = env.root.join("lua-language-server/bin/lua-language-server");
    assert_eq!(info.path.as_deref(), Some(exe.as_path()));
    let out = Command::new(&exe).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "3.13.5");
    assert!(!env.root.join(".staging-lua-language-server").exists());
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
    let err = env.tools().install("lua-language-server", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert!(err.message.contains("checksum mismatch"), "{}", err.message);
    assert!(exe.exists());
}

/// A PHP archive release (phpactor) keeps its `.phar` name and is launched through `php`.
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

    let info = env.tools().install("phpactor", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    let launcher = env.root.join("phpactor/bin/phpactor");
    assert_eq!(info.path.as_deref(), Some(launcher.as_path()));
    let archive = env.root.join("phpactor/bin/phpactor.phar");
    assert_eq!(fs::read(&archive).unwrap(), b"<?php __HALT_COMPILER();");
    let out = Command::new(&launcher).arg("language-server").env("PATH", &env.sys).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), format!("php {} language-server", archive.display()));
}

/// npm installs go to `<tools>/node_modules` with `--prefix`.
#[cfg(unix)]
#[test]
fn npm_install_uses_tools_prefix() {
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
/bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/bash-language-server"
printf '#!/bin/sh\necho 5.4.0\n' > "$prefix/node_modules/.bin/bash-language-server"
/bin/chmod +x "$prefix/node_modules/.bin/bash-language-server"
echo '{{"version":"5.4.0"}}' > "$prefix/node_modules/bash-language-server/package.json"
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
    let info = tools.install("bash-language-server", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("5.4.0"));
    let args = fs::read_to_string(&log).unwrap();
    assert!(args.contains("install") && args.contains("bash-language-server@latest"), "{args}");
    assert!(args.contains(&env.root.display().to_string()), "{args}");
    assert!(env.root.join("package.json").exists());
}

#[cfg(unix)]
#[test]
fn npm_tools_are_installed_one_at_a_time() {
    let env = Env::new();
    let tmp = env._tmp.path();
    let (running, overlaps) = (tmp.join("npm-running"), tmp.join("npm-overlaps"));
    env.script(&env.sys, "node", "exit 0");
    env.script(
        &env.sys,
        "npm",
        &format!(
            r#"/bin/mkdir '{running}' 2>/dev/null || echo overlap >> '{overlaps}'
/bin/sleep 0.5
/bin/rmdir '{running}' 2>/dev/null
prefix=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done
/bin/mkdir -p "$prefix/node_modules/.bin"
for tool in oxfmt dprint; do
    /bin/mkdir -p "$prefix/node_modules/$tool"
    printf '#!/bin/sh\necho 1.0.0\n' > "$prefix/node_modules/.bin/$tool"
    /bin/chmod +x "$prefix/node_modules/.bin/$tool"
    echo '{{"version":"1.0.0"}}' > "$prefix/node_modules/$tool/package.json"
done"#,
            running = running.display(),
            overlaps = overlaps.display()
        ),
    );
    let tools = env.tools();
    let install = |name| tools.install(name, &langs(), &CancellationToken::new(), &|_| {});
    let (first, second) = std::thread::scope(|scope| {
        let first = scope.spawn(|| install("oxfmt"));
        let second = scope.spawn(|| install("dprint"));
        (first.join().unwrap(), second.join().unwrap())
    });
    assert_eq!(first.unwrap().status, ToolStatus::Installed);
    assert_eq!(second.unwrap().status, ToolStatus::Installed);
    assert_eq!(fs::read_to_string(&overlaps).unwrap_or_default(), "");
}

#[cfg(unix)]
#[test]
fn the_next_npm_waits_until_the_installed_tool_is_read() {
    let env = Env::new();
    let tmp = env._tmp.path();
    let (reading, release) = (tmp.join("reading"), tmp.join("release"));
    env.script(&env.sys, "node", "exit 0");
    // Prettier's manifest has no version, so reading the result runs its `--version`, which
    // stays there until the test lets it go.
    env.script(
        &env.sys,
        "npm",
        &format!(
            r#"case "$*" in *prettier*) tool=prettier package=prettier version= ;;
*) tool=biome package=@biomejs/biome version='"version":"1.0.0"' ;; esac
prefix=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done
/bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/$package"
echo "{{$version}}" > "$prefix/node_modules/$package/package.json"
if [ $tool = prettier ]; then
    printf '#!/bin/sh\n: > "{reading}"\ni=0\nwhile [ ! -f "{release}" ] && [ $i -lt 300 ]; do /bin/sleep 0.1; i=$((i+1)); done\necho 1.0.0\n' > "$prefix/node_modules/.bin/$tool"
else
    printf '#!/bin/sh\necho 1.0.0\n' > "$prefix/node_modules/.bin/$tool"
fi
/bin/chmod +x "$prefix/node_modules/.bin/$tool""#,
            reading = reading.display(),
            release = release.display()
        ),
    );
    let tools = env.tools();
    let (tx, rx) = std::sync::mpsc::channel();
    let (first, second, seen) = std::thread::scope(|scope| {
        let first = scope.spawn(|| tools.install("prettier", &langs(), &CancellationToken::new(), &|_| {}));
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        while !reading.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(reading.exists(), "the first result was never read");
        let second = scope.spawn(|| {
            tools.install("biome", &langs(), &CancellationToken::new(), &move |e| {
                if let InstallEvent::Line { text } = e {
                    let _ = tx.send(text);
                }
            })
        });
        // Whichever comes first: the second install queues up, or it starts npm.
        let mut seen = String::new();
        while let Ok(line) = rx.recv_timeout(Duration::from_secs(30)) {
            if line.starts_with("Waiting for") || line.starts_with("$ ") {
                seen = line;
                break;
            }
        }
        fs::write(&release, "").unwrap();
        (first.join().unwrap(), second.join().unwrap(), seen)
    });
    assert!(seen.starts_with("Waiting for another npm install"), "{seen}");
    assert_eq!(first.unwrap().status, ToolStatus::Installed);
    assert_eq!(second.unwrap().status, ToolStatus::Installed);
}

#[cfg(unix)]
#[test]
fn waiting_for_the_npm_prefix_can_be_cancelled() {
    let env = Env::new();
    let ran = env._tmp.path().join("npm-ran");
    env.script(&env.sys, "node", "exit 0");
    env.script(&env.sys, "npm", &format!("echo ran >> '{}'", ran.display()));
    let tools = env.tools();
    let _other = replace::lock_tool(&env.root, "npm").unwrap();
    let cancel = CancellationToken::new();
    let (tx, rx) = std::sync::mpsc::channel();
    let result = std::thread::scope(|scope| {
        let install = scope.spawn(|| {
            tools.install("oxlint", &langs(), &cancel, &move |e| {
                if let InstallEvent::Line { text } = e {
                    let _ = tx.send(text);
                }
            })
        });
        // Ends without the line too, so a missing one fails the test instead of hanging it.
        while let Ok(line) = rx.recv_timeout(Duration::from_secs(30)) {
            if line.starts_with("Waiting for another npm install") {
                break;
            }
        }
        cancel.cancel();
        install.join().unwrap()
    });
    assert!(!ran.exists(), "npm ran while the prefix was locked");
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
}

#[cfg(unix)]
#[test]
fn an_npm_tool_is_not_removed_during_another_npm_install() {
    let env = Env::new();
    let ran = env._tmp.path().join("npm-ran");
    env.script(&env.sys, "node", "exit 0");
    env.script(&env.sys, "npm", &format!("echo ran >> '{}'", ran.display()));
    let package = env.root.join("node_modules/@biomejs/biome/package.json");
    fs::create_dir_all(package.parent().unwrap()).unwrap();
    fs::write(&package, r#"{"version":"1.0.0"}"#).unwrap();
    let tools = env.tools();
    let _other = replace::lock_tool(&env.root, "npm").unwrap();
    let result = tools.uninstall("biome", &langs());
    assert!(!ran.exists(), "npm ran while the prefix was locked");
    let error = result.unwrap_err();
    assert_eq!(error.kind, ErrorKind::AlreadyExists);
    assert_eq!(error.message, "another npm tool is being installed or removed; try again when it finishes");
    assert!(package.exists());
}

#[cfg(unix)]
#[test]
fn the_npm_prefix_is_released_after_a_failure_a_cancel_and_a_panic() {
    let env = Env::new();
    env.script(&env.sys, "node", "exit 0");
    let tools = env.tools();
    let held = || replace::lock_tool(&env.root, "npm").is_err();

    env.script(&env.sys, "npm", "exit 1");
    let error = tools.install("stylelint", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Io);
    assert!(!held(), "still locked after a failure");

    env.script(&env.sys, "npm", "echo started\n/bin/sleep 30");
    let cancel = CancellationToken::new();
    let held_while_running = std::cell::Cell::new(false);
    let result = tools.install("css-modules-kit", &langs(), &cancel, &|e| {
        if matches!(&e, InstallEvent::Line { text } if text == "started") {
            held_while_running.set(held());
            cancel.cancel();
        }
    });
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    assert!(held_while_running.get(), "npm ran without the lock");
    assert!(!held(), "still locked after a cancel");

    // Panics on the command line, which is logged before npm starts.
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        tools.install("devcontainer", &langs(), &CancellationToken::new(), &|e| {
            if matches!(&e, InstallEvent::Line { text } if text.starts_with("$ ")) {
                assert!(held(), "npm is about to run without the lock");
                panic!("log sink failed");
            }
        })
    }));
    assert_eq!(panicked.unwrap_err().downcast_ref::<&str>(), Some(&"log sink failed"));
    assert!(!held(), "still locked after a panic");
}

#[cfg(unix)]
#[test]
fn npm_install_retries_against_public_registry_on_mirror_miss_and_preserves_primary_error_when_unreachable() {
    let env = Env::new();
    let log = env.root.parent().unwrap().join("npm-fallback.txt");
    env.script(&env.sys, "node", "exit 0");
    env.script(
        &env.sys,
        "npm",
        &format!(
            r#"echo "$@" >> '{log}'
case " $* " in
  *" --registry=https://registry.npmjs.org/ --@vtsls:registry=https://registry.npmjs.org/ "*)
    prefix=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done
    /bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/@vtsls/language-server"
    printf '#!/bin/sh\necho 0.2.9\n' > "$prefix/node_modules/.bin/vtsls"
    /bin/chmod +x "$prefix/node_modules/.bin/vtsls"
    echo '{{"version":"0.2.9"}}' > "$prefix/node_modules/@vtsls/language-server/package.json"
    exit 0
    ;;
  *)
    echo "npm error code ETARGET" >&2
    echo "npm error notarget No matching version found for @vtsls/language-server@latest." >&2
    exit 1
    ;;
esac"#,
            log = log.display()
        ),
    );
    let info = env.tools().install("vtsls", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    let calls: Vec<String> = fs::read_to_string(&log).unwrap().lines().map(str::to_owned).collect();
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert!(!calls[0].contains("--registry="), "{calls:?}");
    assert!(calls[1].contains("--registry=https://registry.npmjs.org/"), "{calls:?}");
    assert!(calls[1].contains("--@vtsls:registry=https://registry.npmjs.org/"), "{calls:?}");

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
    echo "npm error notarget No matching version found for pyright@latest." >&2
    exit 1
    ;;
esac"#,
    );
    let err = env.tools().install("pyright", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert!(err.message.contains("No matching version found for pyright@latest"), "{}", err.message);
    assert!(!err.message.contains("ECONNRESET"), "{}", err.message);
}

/// Settings › Tools › Download Mirrors › Use only the configured package registries: a registry
/// that refuses a package (a firewall's 403) is the answer.
#[cfg(unix)]
#[test]
fn configured_registries_only_never_reach_public_registries() {
    let env = Env::new();
    let log = env.root.parent().unwrap().join("npm-only.txt");
    env.script(&env.sys, "node", "exit 0");
    env.script(
        &env.sys,
        "npm",
        &format!(
            r#"echo "$@" >> '{log}'
echo "npm error code E403" >&2
echo "npm error 403 Forbidden - GET https://nexus.example/yaml-language-server - quarantined" >&2
exit 1"#,
            log = log.display()
        ),
    );
    let only = ToolDownloadSettings { configured_registries_only: true, ..Default::default() };
    let tools = env.tools().with_downloads(only);
    let err = tools.install("yaml-language-server", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
    assert!(err.message.contains("quarantined"), "{}", err.message);
    let calls = fs::read_to_string(&log).unwrap();
    assert_eq!(calls.lines().count(), 1, "{calls}");
    assert!(!calls.contains("registry.npmjs.org"), "{calls}");
}

#[cfg(unix)]
#[test]
fn vue_installs_the_selected_release_without_replacing_other_projects() {
    let env = Env::new();
    env.script(&env.sys, "node", "exit 0");
    env.script(
        &env.sys,
        "npm",
        r#"prefix=""; version=""
for arg in "$@"; do
  [ "$previous" = "--prefix" ] && prefix="$arg"
  case "$arg" in
    @vue/language-server@3.0.x) version=3.0.8;;
    @vue/language-server@3.1.2) version=3.1.2;;
    @vue/language-server@latest) version=3.2.0;;
  esac
  previous="$arg"
done
[ -n "$version" ] || exit 1
/bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/@vue/language-server"
printf '{"version":"%s"}\n' "$version" > "$prefix/node_modules/@vue/language-server/package.json"
printf '#!/bin/sh\necho %s\n' "$version" > "$prefix/node_modules/.bin/vue-language-server"
/bin/chmod +x "$prefix/node_modules/.bin/vue-language-server""#,
    );
    let project = env._tmp.path().join("vue-two");
    fs::create_dir(&project).unwrap();
    fs::write(project.join("package.json"), r#"{"dependencies":{"vue":"^2.7.16"}}"#).unwrap();
    let tools = env.tools();
    let legacy = tools.clone().with_work_dir(Some(project));
    let manual = legacy
        .clone()
        .with_downloads(ToolDownloadSettings { vue_language_server_version: "3.1.2".into(), ..Default::default() });
    let install = |tools: &Tools| tools.install(vue::SERVER, &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    let stable_info = install(&tools);
    // The default server is installed, but neither isolated release is available yet.
    for (selected, release) in [(&legacy, "3.0.x"), (&manual, "3.1.2")] {
        let info = selected.info(vue::SERVER, &langs()).unwrap();
        assert_eq!(info.status, ToolStatus::Missing);
        let hint = info.install_hint.unwrap();
        assert!(hint.contains(release) && !hint.contains("npm i -g"), "{hint}");
    }
    let legacy_info = install(&legacy);
    let manual_info = install(&manual);
    assert_eq!(stable_info.version.as_deref(), Some("3.2.0"));
    assert_eq!(legacy_info.version.as_deref(), Some("3.0.8"));
    assert_eq!(manual_info.version.as_deref(), Some("3.1.2"));
    let path = |release| vue::managed_command(env.root.parent().unwrap(), release);
    assert_eq!(legacy_info.path.as_deref(), Some(path("3.0.x").as_path()));
    assert_eq!(manual_info.path.as_deref(), Some(path("3.1.2").as_path()));
    assert_eq!(tools.info_for(vue::SERVER, None).unwrap().version.as_deref(), Some("3.2.0"));
    assert_eq!(legacy.info_for(vue::SERVER, None).unwrap().version.as_deref(), Some("3.0.8"));
}

/// Servers that load TypeScript as a library get one with its JS API: `@latest`
/// is TypeScript 7 (native, no `ts.server`), which crashed vue-language-server (#25).
/// Uninstalling one keeps the TypeScript another installed server still uses.
#[cfg(unix)]
#[test]
fn npm_typescript_is_pinned_and_shared() {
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
  typescript-language-server@latest) n=typescript-language-server;;
  @vue/language-server@latest) n=vue-language-server; d=@vue/language-server;;
  @astrojs/language-server@latest) n=astro-ls; d=@astrojs/language-server;;
  @mdx-js/language-server@latest) n=mdx-language-server; d=@mdx-js/language-server;;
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
    for name in ["vue-language-server", "typescript-language-server", "astro-ls", "mdx-language-server"] {
        assert_eq!(
            tools.install(name, &langs(), &CancellationToken::new(), &|_| {}).unwrap().status,
            ToolStatus::Installed
        );
    }
    let installs = fs::read_to_string(&log).unwrap();
    for line in installs.lines() {
        assert!(line.contains("typescript@6") && !line.contains("typescript@latest"), "{line}");
    }
    assert!(installs.contains("@vue/language-server@latest"), "{installs}");
    assert!(installs.contains("@astrojs/language-server@latest"), "{installs}");
    assert!(installs.contains("@mdx-js/language-server@latest"), "{installs}");

    fs::write(&log, "").unwrap();
    tools.uninstall("vue-language-server", &langs()).unwrap();
    let uninstall = fs::read_to_string(&log).unwrap();
    assert!(uninstall.contains("uninstall") && uninstall.contains("@vue/language-server"), "{uninstall}");
    assert!(!uninstall.contains("typescript"), "typescript-language-server still needs it: {uninstall}");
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
fn elixir_ls_needs_elixir_and_lists_its_debugger() {
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 0");
    let list = env.tools().list(&langs());
    let server = find(&list, "elixir-ls");
    assert_eq!(server.install_method.as_deref(), Some("GitHub release"));
    assert!(!server.can_install);
    assert!(server.unavailable_reason.as_deref().unwrap().contains("Elixir is required"));
    let debugger = find(&list, "elixir-ls-debugger");
    assert_eq!((debugger.kind, debugger.languages.as_slice()), (ToolKind::Debugger, ["Elixir".to_string()].as_slice()));

    env.script(&env.sys, "elixir", "exit 0");
    let list = env.tools().list(&langs());
    assert!(find(&list, "elixir-ls").can_install);
    assert!(find(&list, "elixir-ls-debugger").can_install);
}

#[cfg(unix)]
static SOLARGRAPH_INSTALL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[cfg(unix)]
#[test]
fn gem_install_wraps_stubs_with_gem_home() {
    let _serial = SOLARGRAPH_INSTALL.lock();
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
    let tools = env.tools().with_runtime(BTreeMap::from([("ruby".into(), sdk.join("ruby"))]), BTreeMap::new());
    let info = tools.install("solargraph", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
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
    let tools = env.tools().with_runtime(BTreeMap::from([("ruby".into(), sdk.join("ruby"))]), BTreeMap::new());
    let tools = tools.with_work_dir(Some(project.clone()));
    assert_eq!(find(&tools.list(&langs()), "ruby-lsp").status, ToolStatus::Missing);
    let info = tools.install("ruby-lsp", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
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
    // Uninstalling removes the gem, and an older managed copy.
    fs::create_dir_all(env.root.join("ruby-lsp/gems")).unwrap();
    let info = tools.uninstall("ruby-lsp", &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Missing);
    assert!(!env.root.join("ruby-lsp").exists());
}

/// Installs of one tool name share a slot, so parallel .NET tool tests would join each other's install.
#[cfg(unix)]
static CSHARP_LS_INSTALL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[cfg(unix)]
#[test]
fn dotnet_tool_install_into_tool_path() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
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
    let info = env.tools().install("csharp-ls", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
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
    let calls = dotnet_with_nuget(&env, "6.0.300", FAKE_TOOL_INSTALL);
    let err = env.tools().install("csharp-ls", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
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
    let calls = dotnet_with_nuget(&env, "10.0.403", FAKE_TOOL_INSTALL);
    let events = Mutex::new(Vec::new());
    let emit = |e: InstallEvent| events.lock().push(e);
    let info = env.tools().install("csharp-ls", &langs(), &CancellationToken::new(), &emit).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("0.28.0"));
    let call = fs::read_to_string(&calls).unwrap();
    assert!(call.contains("--add-source https://api.nuget.org/v3/index.json --ignore-failed-sources"), "{call}");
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
    let calls = dotnet_with_nuget(&env, "11.0.100", FAKE_TOOL_INSTALL);
    env.tools().install("csharp-ls", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    let call = fs::read_to_string(&calls).unwrap();
    assert!(!call.contains("--version"), "{call}");
}

#[cfg(unix)]
#[test]
fn dotnet_tool_install_keeps_to_the_configured_sources_when_asked() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let calls = dotnet_with_nuget(&env, "11.0.100", FAKE_TOOL_INSTALL);
    let downloads = ToolDownloadSettings { configured_registries_only: true, ..Default::default() };
    env.tools().with_downloads(downloads).install("csharp-ls", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    let call = fs::read_to_string(&calls).unwrap();
    assert!(!call.contains("--add-source"), "{call}");
}

#[cfg(unix)]
#[test]
fn dotnet_without_an_sdk_is_reported_before_installing() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let calls = dotnet_with_nuget(&env, "", FAKE_TOOL_INSTALL);
    let err = env.tools().install("csharp-ls", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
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
    let err = env.tools().install("csharp-ls", &langs(), &CancellationToken::new(), &emit).unwrap_err();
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
    let calls = dotnet_with_nuget(
        &env,
        "10.0.404",
        r#"/bin/mkdir -p "$5"; printf '#!/bin/sh\n' > "$5/roslyn-language-server"; /bin/chmod +x "$5/roslyn-language-server""#,
    );
    let info = env.tools().install("roslyn-language-server", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    let call = fs::read_to_string(&calls).unwrap();
    assert!(call.trim_end().ends_with("--verbosity normal --prerelease"), "{call}");
}

#[cfg(unix)]
#[test]
fn dotnet_tool_on_an_older_sdk_names_the_sdk_and_an_alternative_that_runs_on_it() {
    let _serial = CSHARP_LS_INSTALL.lock();
    let env = Env::new();
    let calls = dotnet_with_nuget(&env, "8.0.416", FAKE_TOOL_INSTALL);
    let err = env.tools().install("roslyn-language-server", &langs(), &CancellationToken::new(), &|_| {}).unwrap_err();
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
    assert!(info.can_install);
    assert!(info.unavailable_reason.is_none());
    assert!(bin_dirs_in(&env.root, Platform::current()).contains(&env.root.join("rust-analyzer/bin")));
}

#[cfg(unix)]
static RUST_ANALYZER_INSTALL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[cfg(unix)]
#[test]
fn rust_analyzer_prefers_rustup_and_installs_component() {
    let _guard = RUST_ANALYZER_INSTALL.lock();
    let env = Env::new();
    env.script(&env.sys, "rustup", "test \"$*\" = 'component add rust-analyzer'");
    env.script(&env.sys, "rust-analyzer", "echo 'rust-analyzer 1.0.0'");
    let tools = env.tools();
    assert!(matches!(
        tools.install_method(registry::find("rust-analyzer").unwrap()),
        Method::Rustup { component: "rust-analyzer" }
    ));
    let info = tools.info("rust-analyzer", &langs()).unwrap();
    assert_eq!(info.install_method.as_deref(), Some("rustup"));
    assert!(info.can_install, "rustup does not require curl");
    let mut lines = Vec::new();
    let emit = parking_lot::Mutex::new(&mut lines);
    tools
        .install("rust-analyzer", &langs(), &CancellationToken::new(), &|event| {
            if let InstallEvent::Line { text } = event {
                emit.lock().push(text);
            }
        })
        .unwrap();
    assert!(lines.iter().any(|line| line.contains("via rustup")));
}

#[cfg(unix)]
#[test]
fn rustup_checks_and_installs_the_component_for_the_projects_toolchain() {
    let _guard = RUST_ANALYZER_INSTALL.lock();
    let env = Env::new();
    let project = env.sys.parent().unwrap().join("project");
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("rust-toolchain.toml"), "[toolchain]\nchannel = \"1.100.1\"\n").unwrap();
    // Both act on the toolchain `rust-toolchain.toml` selects, so they must run in the project.
    env.script(
        &env.sys,
        "rustup",
        "test -f rust-toolchain.toml && test \"$*\" = 'component add rust-analyzer' && : > added",
    );
    env.script(&env.sys, "rust-analyzer", "test -f added && echo 'rust-analyzer 1.100.1'");
    let tools = env.tools().with_work_dir(Some(project.clone()));
    assert_eq!(tools.info("rust-analyzer", &langs()).unwrap().status, ToolStatus::Missing);
    tools.install("rust-analyzer", &langs(), &CancellationToken::new(), &|_| {}).unwrap();
    let info = tools.info("rust-analyzer", &langs()).unwrap();
    assert_eq!((info.status, info.version.as_deref()), (ToolStatus::Installed, Some("1.100.1")));
}

#[cfg(unix)]
#[test]
fn rust_analyzer_managed_copy_survives_rustup_becoming_available() {
    let _guard = RUST_ANALYZER_INSTALL.lock();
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
        assert!(info.can_uninstall);
    }
    env.tools().uninstall("rust-analyzer", &langs()).unwrap();
    assert!(!env.root.join("rust-analyzer").exists());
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
static GOPLS_INSTALL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[cfg(unix)]
#[test]
fn go_installers_use_selected_sdk_instead_of_broken_mise_shim() {
    let _serial = GOPLS_INSTALL.lock();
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
        let info = tools.install(spec.name, &langs(), &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(info.status, ToolStatus::Installed, "{}", spec.name);
        assert_eq!(info.version.as_deref(), Some("1.2.3"));
        let log = fs::read_to_string(log).unwrap();
        assert!(log.contains("install -v ") && log.contains("version -m"), "{log}");
        tools.uninstall(spec.name, &langs()).unwrap();
        assert!(
            env.tools()
                .install(spec.name, &langs(), &CancellationToken::new(), &|_| {})
                .unwrap_err()
                .message
                .contains("failed")
        );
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
    let _ = tools.install("ruff", &langs(), &CancellationToken::new(), &|_| {});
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

#[test]
fn moving_a_locked_tool_folder_is_retried_until_it_is_free() {
    let cancel = CancellationToken::new();
    let delays = [std::time::Duration::ZERO; 3];
    let locked = |e: &std::io::Error| e.kind() == std::io::ErrorKind::PermissionDenied;
    let denied = || std::io::Error::from(std::io::ErrorKind::PermissionDenied);
    let mut tries = 0;
    let result = retry_while_locked(&cancel, &delays, locked, || {
        tries += 1;
        if tries < 3 { Err(denied()) } else { Ok(tries) }
    });
    assert_eq!(result.unwrap(), 3);

    let mut tries = 0;
    let result: std::io::Result<()> = retry_while_locked(&cancel, &delays, locked, || {
        tries += 1;
        Err(denied())
    });
    assert!(result.is_err());
    assert_eq!(tries, 4, "the first try and one per delay");

    let mut tries = 0;
    let result: std::io::Result<()> = retry_while_locked(&cancel, &delays, locked, || {
        tries += 1;
        Err(std::io::Error::from(std::io::ErrorKind::NotFound))
    });
    assert!(result.is_err());
    assert_eq!(tries, 1, "other errors are not retried");
}

/// An npm tool the IDE installed is offered the version the user's npm registry has now.
#[cfg(unix)]
#[test]
fn npm_tools_report_a_newer_registry_version() {
    let env = Env::new();
    let sdk = env._tmp.path().join("node-sdk/bin");
    let modules = env.root.join("node_modules");
    env.script(&modules.join(".bin"), "bash-language-server", "echo 5.4.0");
    fs::create_dir_all(modules.join("bash-language-server")).unwrap();
    fs::write(modules.join("bash-language-server/package.json"), r#"{"version":"5.4.0"}"#).unwrap();
    env.script(&sdk, "node", "exit 0");
    let tools = |latest: &str| {
        env.script(&sdk, "npm", &format!(r#"[ "$1 $2 $3" = "view bash-language-server version" ] && echo {latest}"#));
        env.tools().with_runtime(BTreeMap::from([("node".into(), sdk.join("node"))]), BTreeMap::new())
    };
    let cancel = CancellationToken::new();
    assert_eq!(
        tools("5.6.1").updates(&cancel).unwrap(),
        vec![ToolUpdate { name: "bash-language-server".into(), current: "5.4.0".into(), latest: "5.6.1".into() }]
    );
    assert_eq!(tools("5.4.0").updates(&cancel).unwrap(), vec![]);

    // No registry answering (offline) is a failed lookup, not "no updates".
    env.script(&sdk, "npm", "exit 1");
    let offline = env.tools().with_runtime(BTreeMap::from([("node".into(), sdk.join("node"))]), BTreeMap::new());
    assert!(offline.updates(&cancel).is_err());
}

/// The update check runs a few npm lookups at a time, and offline does not wait for the timeout once per round.
#[cfg(unix)]
#[test]
fn npm_update_lookups_take_turns() {
    let env = Env::new();
    let sdk = env._tmp.path().join("node-sdk/bin");
    env.script(&sdk, "node", "exit 0");
    let mut installed = 0;
    for spec in TOOLS {
        if let Method::Npm { packages } = spec.method
            && npm_name(packages[0]) == packages[0]
        {
            let dir = env.root.join("node_modules").join(packages[0]);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();
            installed += 1;
        }
    }
    assert!(installed > 2 * NPM_LOOKUPS);
    let log = env._tmp.path().join("log");
    let npm = |body: &str| env.script(&sdk, "npm", &format!("echo start >> '{log}'\n{body}", log = log.display()));
    let tools = env.tools().with_runtime(BTreeMap::from([("node".into(), sdk.join("node"))]), BTreeMap::new());
    let cancel = CancellationToken::new();

    npm(&format!("/bin/sleep 0.2; echo end >> '{}'; echo 2.0.0", log.display()));
    assert_eq!(tools.updates(&cancel).unwrap().len(), installed);
    let (mut running, mut most) = (0, 0);
    for line in fs::read_to_string(&log).unwrap().lines() {
        running = if line == "start" { running + 1 } else { running - 1 };
        most = most.max(running);
    }
    assert!(most <= NPM_LOOKUPS, "{most} npm processes at once");

    fs::remove_file(&log).unwrap();
    npm("exec /bin/sleep 30");
    let offline = Tools { npm_view_timeout: Duration::from_secs(1), ..tools };
    assert!(offline.updates(&cancel).is_err());
    let started = fs::read_to_string(&log).unwrap().lines().count();
    assert!(started <= NPM_LOOKUPS, "{started} lookups waited for the timeout");
}

/// Tools › Download sources: a configured mirror serves a GitHub release the official host
/// cannot, and the official host is kept as the fallback.
#[cfg(unix)]
#[test]
fn a_mirror_serves_what_the_official_host_cannot() {
    let env = Env::new();
    let fixtures = env.root.parent().unwrap().join("fixtures");
    fs::create_dir_all(&fixtures).unwrap();
    let archive = fixtures.join("lls.tar.gz");
    {
        let gz = flate2::write::GzEncoder::new(fs::File::create(&archive).unwrap(), flate2::Compression::fast());
        let mut b = tar::Builder::new(gz);
        let body = b"#!/bin/sh\necho 3.13.5\n";
        let mut h = tar::Header::new_gnu();
        h.set_size(body.len() as u64);
        h.set_mode(0o755);
        h.set_cksum();
        b.append_data(&mut h, "bin/lua-language-server", &body[..]).unwrap();
        b.into_inner().unwrap().finish().unwrap();
    }
    let digest = sources::sha256_file(&archive).unwrap();
    // Release assets live on github.com: only those addresses are mirrored.
    let assets: Vec<String> = ["darwin-arm64.tar.gz", "darwin-x64.tar.gz", "linux-x64.tar.gz", "linux-arm64.tar.gz"]
        .iter()
        .map(|s| {
            format!(
                r#"{{"name":"lua-language-server-3.13.5-{s}","browser_download_url":"https://github.com/LuaLS/lua-language-server/releases/download/3.13.5/{s}","size":{},"digest":"sha256:{digest}"}}"#,
                fs::metadata(&archive).unwrap().len()
            )
        })
        .collect();
    let json = fixtures.join("release.json");
    fs::write(&json, format!(r#"{{"tag_name":"3.13.5","assets":[{}]}}"#, assets.join(","))).unwrap();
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
    env.tools()
        .with_downloads(downloads)
        .install("lua-language-server", &langs(), &CancellationToken::new(), &emit)
        .unwrap();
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

#[cfg(unix)]
#[test]
fn advertised_checksum_must_be_read_and_match_an_entry() {
    let env = Env::new();
    let cancel = CancellationToken::new();
    let download = sources::Download {
        version: "1".into(),
        name: "tool.zip".into(),
        url: "https://example.test/tool.zip".into(),
        size: None,
        sha256: None,
        checksum_url: Some("https://example.test/checksums".into()),
    };
    for script in ["exit 1", "echo missing"] {
        env.script(&env.sys, "curl", script);
        let http = env.tools().http().unwrap();
        assert!(expected_sha256(&http, &download, &cancel).is_err());
        assert!(http.get_text("http://example.test/tool.zip", &cancel).unwrap_err().message.contains("HTTPS"));
    }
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

/// The Rust server fallback languages use: listed with their language, installable
/// from GitHub releases, and covered for every platform they publish a build for.
#[test]
fn rust_server_fallbacks_are_listed_with_their_language_and_installable() {
    let env = Env::new();
    env.script(&env.sys, "curl", "exit 0");
    let tools = env.tools();
    let list = tools.list(&langs());
    let (name, command, language, homepage) = ("shuck", "shuck", "Shell Script", "https://github.com/ewhauser/shuck");
    let info = find(&list, name);
    assert_eq!(info.command, command, "{name}");
    assert_eq!(info.languages, [language], "{name}");
    assert_eq!(info.homepage.as_deref(), Some(homepage), "{name}");
    assert_eq!(info.status, ToolStatus::Missing, "{name}");
    assert!(info.can_install, "{name}: {}", info.unavailable_reason.clone().unwrap_or_default());
    assert!(!info.alternatives.is_empty(), "{name}: the primary server it stands in for");
}

/// Asset rules stay honest: every rule picks a file the server actually publishes,
/// and platforms without a native build (shuck on x64 macOS) are not installable.
#[test]
fn rust_server_release_assets_match_published_builds() {
    let mac_arm = Platform { os: Os::Mac, arch: platform::Arch::Arm64 };
    let mac_x64 = Platform { os: Os::Mac, arch: platform::Arch::X64 };
    let linux_arm = Platform { os: Os::Linux, arch: platform::Arch::Arm64 };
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

    // shuck publishes no x64 macOS build: nothing must be selected there.
    assert_eq!(published("shuck", mac_x64), "");
    assert!(published("shuck", mac_arm).contains("shuck-cli-aarch64-apple-darwin.tar.xz"));
    assert!(published("shuck", linux_arm).contains("shuck-cli-aarch64-unknown-linux-gnu.tar.xz"));
    assert!(published("shuck", linux_x64).contains("shuck-cli-x86_64-unknown-linux-gnu.tar.xz"));
    assert!(published("shuck", win_x64).contains("shuck-cli-x86_64-pc-windows-msvc.zip"));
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

/// Install slots are per tool name and process-wide: tests installing marksman in their own
/// environments would otherwise join each other's installs.
#[cfg(unix)]
static MARKSMAN_INSTALL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// A `marksman` release `version` served by a fake `curl`, which fails offline.
#[cfg(unix)]
fn serve_marksman_release(env: &Env, version: &str, online: bool) {
    let fixtures = env.root.parent().unwrap().join("fixtures");
    fs::create_dir_all(&fixtures).unwrap();
    let binary = fixtures.join(format!("marksman-{version}"));
    fs::write(&binary, format!("#!/bin/sh\necho {version}\n")).unwrap();
    let digest = sources::sha256_file(&binary).unwrap();
    let size = fs::metadata(&binary).unwrap().len();
    let assets: Vec<String> = ["marksman-macos", "marksman-linux-x64", "marksman-linux-arm64"]
        .iter()
        .map(|s| {
            format!(
                r#"{{"name":"{s}","browser_download_url":"https://example.invalid/{s}","size":{size},"digest":"sha256:{digest}"}}"#
            )
        })
        .collect();
    let json = fixtures.join("release.json");
    fs::write(&json, format!(r#"{{"tag_name":"{version}","assets":[{}]}}"#, assets.join(","))).unwrap();
    let body = if online {
        format!(
            r#"out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -A|-H|--retry|--connect-timeout|--speed-limit|--speed-time) shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
case "$url" in
  https://api.github.com/*) /bin/cat '{json}';;
  *) [ -z "$out" ] || /bin/cp '{binary}' "$out";;
esac"#,
            json = json.display(),
            binary = binary.display()
        )
    } else {
        "exit 6".into()
    };
    env.script(&env.sys, "curl", &body);
}

/// An update downloaded ahead is not installed until the tool is installed again, which takes
/// the download, even offline.
#[cfg(unix)]
#[test]
fn a_downloaded_release_update_is_installed_by_the_next_install() {
    let _serial = MARKSMAN_INSTALL.lock();
    let env = Env::new();
    let cancel = CancellationToken::new();
    serve_marksman_release(&env, "2024-11-20", true);
    env.tools().install("marksman", &langs(), &cancel, &|_| {}).unwrap();
    let exe = env.root.join("marksman/bin/marksman");

    serve_marksman_release(&env, "2024-12-18", true);
    let update = ToolUpdate { name: "marksman".into(), current: "2024-11-20".into(), latest: "2024-12-18".into() };
    assert_eq!(env.tools().download_update("marksman", &cancel, &|_| {}).unwrap(), Some(update.clone()));
    let out = Command::new(&exe).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "2024-11-20", "downloading does not install");
    assert_eq!(env.tools().downloaded_updates(), vec![update]);

    serve_marksman_release(&env, "2024-12-18", false);
    let info = env.tools().install("marksman", &langs(), &cancel, &|_| {}).unwrap();
    assert_eq!(info.version.as_deref(), Some("2024-12-18"));
    let out = Command::new(&exe).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "2024-12-18");
    assert!(!env.root.join(".updates/marksman").exists());
    assert_eq!(env.tools().downloaded_updates(), vec![]);
}

/// A download older than what an install has put in place since is deleted, not offered.
#[cfg(unix)]
#[test]
fn a_stale_downloaded_update_is_dropped() {
    let _serial = MARKSMAN_INSTALL.lock();
    let env = Env::new();
    let cancel = CancellationToken::new();
    serve_marksman_release(&env, "2024-12-18", true);
    env.tools().install("marksman", &langs(), &cancel, &|_| {}).unwrap();
    let dir = env.root.join(".updates/marksman");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("download"), b"old").unwrap();
    fs::write(
        dir.join("pending.json"),
        r#"{"version":"2024-11-20","name":"a.tar.gz","url":"https://example.invalid/a"}"#,
    )
    .unwrap();
    let unknown = env.root.join(".updates/not-a-tool");
    fs::create_dir_all(&unknown).unwrap();
    assert_eq!(env.tools().downloaded_updates(), vec![]);
    assert!(!dir.exists() && !unknown.exists());
}

#[cfg(unix)]
#[test]
fn npm_updates_are_reported_but_only_installed_on_request() {
    let env = Env::new();
    let sdk = env._tmp.path().join("node-sdk/bin");
    let modules = env.root.join("node_modules");
    env.script(&modules.join(".bin"), "intelephense", "echo 1.12.6");
    fs::create_dir_all(modules.join("intelephense")).unwrap();
    fs::write(modules.join("intelephense/package.json"), r#"{"version":"1.12.6"}"#).unwrap();
    let log = env.root.parent().unwrap().join("npm-args.txt");
    env.script(&sdk, "node", "exit 0");
    env.script(
        &sdk,
        "npm",
        &format!(
            r#"[ "$1 $2 $3" = "view intelephense version" ] && echo 1.14.4 && exit 0
echo "$@" >> '{log}'
prefix=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done
/bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/intelephense"
printf '#!/bin/sh\necho 1.14.4\n' > "$prefix/node_modules/.bin/intelephense"
/bin/chmod +x "$prefix/node_modules/.bin/intelephense"
echo '{{"version":"1.14.4"}}' > "$prefix/node_modules/intelephense/package.json""#,
            log = log.display()
        ),
    );
    let tools = || env.tools().with_runtime(BTreeMap::from([("node".into(), sdk.join("node"))]), BTreeMap::new());
    let cancel = CancellationToken::new();
    let update = ToolUpdate { name: "intelephense".into(), current: "1.12.6".into(), latest: "1.14.4".into() };
    assert!(tools().updates(&cancel).unwrap().contains(&update));
    assert_eq!(tools().download_update("intelephense", &cancel, &|_| {}).unwrap(), None);
    assert!(!log.exists());
    assert_eq!(tools().npm_package_version("intelephense").as_deref(), Some("1.12.6"));
    let pending = env.root.join(".updates/intelephense");
    assert!(!pending.exists());

    // Ignore metadata left by a version that pre-fetched npm packages.
    fs::create_dir_all(&pending).unwrap();
    fs::write(pending.join("pending.json"), r#"{"version":"1.14.4","name":"","url":"","sha256":""}"#).unwrap();
    assert!(tools().downloaded_updates().is_empty());
    assert!(!pending.exists());

    let info = tools().install("intelephense", &langs(), &cancel, &|_| {}).unwrap();
    assert_eq!(info.version.as_deref(), Some("1.14.4"));
    let args = fs::read_to_string(&log).unwrap();
    let install = args.lines().last().unwrap();
    assert!(install.contains("intelephense@latest") && !install.contains("--prefer-offline"), "{install}");
    assert!(install.contains(&env.root.display().to_string()), "{install}");
    assert_eq!(tools().downloaded_updates(), vec![]);
}

#[cfg(unix)]
#[test]
fn a_window_cannot_clean_or_write_another_windows_partial_download() {
    let env = Env::new();
    let tools = env.tools();
    let dir = env.root.join(".updates/marksman");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("download"), b"in progress").unwrap();
    let _guard = tools.update_guard("marksman").unwrap();
    let other = env.tools();
    assert!(other.downloaded_updates().is_empty());
    assert!(other.download_update("marksman", &CancellationToken::new(), &|_| {}).is_err());
    assert_eq!(fs::read(dir.join("download")).unwrap(), b"in progress");
}

#[cfg(unix)]
#[test]
fn a_corrupt_download_leaves_the_installed_version_intact() {
    let _serial = MARKSMAN_INSTALL.lock();
    let env = Env::new();
    let cancel = CancellationToken::new();
    serve_marksman_release(&env, "2024-11-20", true);
    env.tools().install("marksman", &langs(), &cancel, &|_| {}).unwrap();
    serve_marksman_release(&env, "2024-12-18", true);
    env.tools().download_update("marksman", &cancel, &|_| {}).unwrap().unwrap();
    fs::write(env.root.join(".updates/marksman/download"), b"corrupt").unwrap();
    let error = env.tools().install("marksman", &langs(), &cancel, &|_| {}).unwrap_err();
    assert!(error.message.contains("checksum mismatch"));
    let out = Command::new(env.root.join("marksman/bin/marksman")).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "2024-11-20");
}

#[test]
fn requires_env_marks_server_missing_until_set() {
    let env = Env::new();
    env.script(&env.sys, "pwsh", "echo 7.5.0");
    let mut ls = langs();
    let ps_idx = ls.iter().position(|l| l.id.as_str() == "powershell").unwrap();
    assert_eq!(ls[ps_idx].language_servers[0].name, "powershell-editor-services");
    ls[ps_idx].language_servers[0].requires_env = vec!["OPENIDEA_TEST_PSES_BUNDLE_PATH_UNSET".into()];

    // Even when `pwsh` is on PATH, missing requires-env makes the server Missing (not OnPath).
    let list = env.tools().list(&ls);
    let info = find(&list, "powershell-editor-services");
    assert_eq!(info.status, ToolStatus::Missing);
    assert_eq!(info.path, None);
    assert!(!info.can_install);
    assert!(info.install_hint.as_deref().is_some_and(|h| h.contains("PSES_BUNDLE_PATH")));

    // A custom executable path alone does not satisfy requires-env.
    let custom_pwsh = env.sys.join(if cfg!(windows) { "pwsh.cmd" } else { "pwsh" });
    let with_custom = env.tools().with_custom_paths(BTreeMap::from([("pwsh".into(), custom_pwsh.clone())]));
    let list = with_custom.list(&ls);
    let info = find(&list, "powershell-editor-services");
    assert_eq!(info.status, ToolStatus::Missing);
    assert_eq!(info.path, None);

    // An empty value in server.env still counts as missing.
    ls[ps_idx].language_servers[0].env.insert("OPENIDEA_TEST_PSES_BUNDLE_PATH_UNSET".into(), String::new());
    let list = env.tools().list(&ls);
    let info = find(&list, "powershell-editor-services");
    assert_eq!(info.status, ToolStatus::Missing);
    assert_eq!(info.path, None);

    // Once the required env var is set in server.env, it resolves normally.
    ls[ps_idx].language_servers[0].env.insert("OPENIDEA_TEST_PSES_BUNDLE_PATH_UNSET".into(), "/opt/pses".into());
    let list = env.tools().list(&ls);
    let info = find(&list, "powershell-editor-services");
    assert_eq!(info.status, ToolStatus::OnPath);
    assert!(info.path.is_some());

    let list = with_custom.list(&ls);
    let info = find(&list, "powershell-editor-services");
    assert_eq!(info.status, ToolStatus::Custom);
    assert_eq!(info.path, Some(custom_pwsh.into()));
}

/// A tool the IDE installed earlier: a runnable `exe` that prints `old`, and its manifest.
#[cfg(unix)]
fn installed(env: &Env, name: &str, exe: &str) {
    let path = env.root.join(name).join(exe);
    env.script(path.parent().unwrap(), path.file_name().unwrap().to_str().unwrap(), "echo old");
    fs::write(env.root.join(name).join(MANIFEST), r#"{"version":"1.0.0-old","source":"x"}"#).unwrap();
}

#[cfg(unix)]
fn assert_old_copy_listed(env: &Env, tools: &Tools, name: &str) {
    assert_eq!(
        fs::read_to_string(env.root.join(name).join(MANIFEST)).unwrap(),
        r#"{"version":"1.0.0-old","source":"x"}"#
    );
    assert!(!env.root.join(format!(".previous-{name}")).exists());
    let info = tools.info(name, &langs()).unwrap();
    assert_eq!(info.status, ToolStatus::Installed);
    assert_eq!(info.version.as_deref(), Some("1.0.0-old"));
}

#[cfg(unix)]
fn assert_old_copy_works(env: &Env, tools: &Tools, name: &str, exe: &str) {
    let out = std::process::Command::new(env.root.join(name).join(exe)).output().expect("the old copy is gone");
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "old");
    assert_old_copy_listed(env, tools, name);
}

#[cfg(unix)]
fn reinstall_error(tools: &Tools, name: &str) -> IdeError {
    tools.install(name, &langs(), &CancellationToken::new(), &|_| {}).unwrap_err()
}

#[cfg(unix)]
#[test]
fn a_failed_reinstall_keeps_the_old_copy() {
    let _serial = (GOPLS_INSTALL.lock(), SOLARGRAPH_INSTALL.lock(), CSHARP_LS_INSTALL.lock(), DEBUGPY_INSTALL.lock());
    type Case = (&'static str, &'static str, fn(&Env));
    let cases: [Case; 7] = [
        ("gopls", "bin/gopls", |env| env.script(&env.sys, "go", "exit 1")),
        // The installer reports success and leaves nothing behind.
        ("gopls", "bin/gopls", |env| env.script(&env.sys, "go", "exit 0")),
        ("solargraph", "bin/solargraph", |env| {
            env.script(&env.sys, "gem", "exit 1");
            env.script(&env.sys, "ruby", "exit 0");
        }),
        ("csharp-ls", "bin/csharp-ls", |env| {
            dotnet_with_nuget(env, "11.0.100", "exit 1");
        }),
        // An SDK too old to even reach `dotnet tool install`.
        ("csharp-ls", "bin/csharp-ls", |env| {
            dotnet_with_nuget(env, "6.0.300", FAKE_TOOL_INSTALL);
        }),
        ("ty", "venv/bin/ty", |env| {
            env.script(&env.sys, "uv", r#"[ "$1" = venv ] && { /bin/mkdir -p "$2/bin"; exit 0; }; exit 1"#)
        }),
        ("debugpy", "lib/debugpy/__init__.py", |env| {
            env.script(&env.sys, "python3", r#"case "$*" in *"pip --version") exit 0 ;; esac; exit 1"#)
        }),
    ];
    for (name, exe, fail) in cases {
        let env = Env::new();
        installed(&env, name, exe);
        fail(&env);
        let tools = env.tools();
        let lines = Mutex::new(Vec::new());
        let result = tools.install(name, &langs(), &CancellationToken::new(), &|e| {
            if let InstallEvent::Line { text } = e {
                lines.lock().push(text);
            }
        });
        assert!(result.is_err(), "{name}");
        assert!(lines.lock().iter().any(|l| l.starts_with("Kept the previously installed")), "{:?}", lines.lock());
        assert_old_copy_works(&env, &tools, name, exe);
    }
}

/// A broken path in settings is still reported, but says nothing about the copy just installed.
#[cfg(unix)]
#[test]
fn a_missing_custom_path_does_not_discard_the_installed_copy() {
    let _serial = GOPLS_INSTALL.lock();
    let env = Env::new();
    env.script(
        &env.sys,
        "go",
        r#"[ "$1" = install ] && printf '#!/bin/sh\necho new\n' > "$GOBIN/gopls" && /bin/chmod +x "$GOBIN/gopls""#,
    );
    let tools = env.tools().with_custom_paths(BTreeMap::from([("gopls".into(), env.sys.join("no-such-gopls"))]));
    for attempt in ["first install", "reinstall"] {
        let error = reinstall_error(&tools, "gopls");
        assert_eq!(error.message, "installer finished but `gopls` was not found afterwards", "{attempt}");
        let out = std::process::Command::new(env.root.join("gopls/bin/gopls")).output().expect(attempt);
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "new", "{attempt}");
        assert!(!env.root.join(".previous-gopls").exists(), "{attempt}");
    }
}

#[cfg(unix)]
#[test]
fn a_cancelled_reinstall_keeps_the_old_copy() {
    let _serial = GOPLS_INSTALL.lock();
    let env = Env::new();
    installed(&env, "gopls", "bin/gopls");
    let marker = env._tmp.path().join("installing");
    env.script(&env.sys, "go", &format!(": > '{}'; exec /bin/sleep 30", marker.display()));
    let tools = env.tools();
    let cancel = CancellationToken::new();
    let err = std::thread::scope(|s| {
        s.spawn(|| {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while !marker.exists() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            cancel.cancel();
        });
        tools.install("gopls", &langs(), &cancel, &|_| {}).unwrap_err()
    });
    assert_eq!(err.kind, ErrorKind::Cancelled);
    assert_old_copy_works(&env, &tools, "gopls", "bin/gopls");
}

#[cfg(unix)]
#[test]
fn a_failed_first_install_leaves_nothing_behind() {
    let _serial = GOPLS_INSTALL.lock();
    let env = Env::new();
    env.script(&env.sys, "go", "exit 1");
    reinstall_error(&env.tools(), "gopls");
    assert!(!env.root.join("gopls").exists());
    assert!(!env.root.join(".previous-gopls").exists());
}

#[cfg(unix)]
#[test]
fn uninstalling_removes_an_interrupted_previous_copy() {
    let _serial = GOPLS_INSTALL.lock();
    let env = Env::new();
    installed(&env, "gopls", "bin/gopls");
    fs::rename(env.root.join("gopls"), env.root.join(".previous-gopls")).unwrap();
    installed(&env, "gopls", "bin/gopls");
    env.tools().uninstall("gopls", &langs()).unwrap();
    recover_interrupted_installs(&env.root);
    assert!(!env.root.join("gopls").exists());
    assert!(!env.root.join(".previous-gopls").exists());
}

#[cfg(unix)]
#[test]
fn another_process_installing_the_tool_is_left_alone() {
    let _serial = GOPLS_INSTALL.lock();
    let env = Env::new();
    installed(&env, "gopls", "bin/gopls");
    env.script(&env.sys, "go", "exit 1");
    let tools = env.tools();
    // A second open file holds the lock as another process would.
    let other = replace::lock_tool(&env.root, "gopls").unwrap();
    assert_eq!(reinstall_error(&tools, "gopls").kind, ErrorKind::AlreadyExists);
    assert_eq!(tools.uninstall("gopls", &langs()).unwrap_err().kind, ErrorKind::AlreadyExists);
    assert_old_copy_works(&env, &tools, "gopls", "bin/gopls");

    // Mid-install there: the old copy is aside and the new one has no manifest yet.
    let previous = env.root.join(".previous-gopls");
    fs::rename(env.root.join("gopls"), &previous).unwrap();
    fs::create_dir_all(env.root.join("gopls/bin")).unwrap();
    recover_interrupted_installs(&env.root);
    assert!(previous.exists() && !env.root.join("gopls/bin/gopls").exists());

    drop(other);
    recover_interrupted_installs(&env.root);
    assert_old_copy_works(&env, &tools, "gopls", "bin/gopls");
}

#[test]
fn recover_interrupted_installs_without_a_tools_folder_does_nothing() {
    let env = Env::new();
    recover_interrupted_installs(&env.root);
    assert!(!env.root.exists());
}

#[test]
fn recover_interrupted_installs_leaves_unknown_names_and_clears_removed_copies() {
    let env = Env::new();
    let unknown = env.root.join(".previous-not-a-tool");
    let removing = env.root.join(".removing-gopls-1-0");
    fs::create_dir_all(&unknown).unwrap();
    fs::create_dir_all(removing.join("bin")).unwrap();
    recover_interrupted_installs(&env.root);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while removing.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!removing.exists());
    assert!(unknown.exists() && !env.root.join("not-a-tool").exists());
}

#[cfg(unix)]
#[test]
fn a_tool_busy_in_another_process_keeps_its_downloaded_update() {
    let _serial = MARKSMAN_INSTALL.lock();
    let env = Env::new();
    let cancel = CancellationToken::new();
    serve_marksman_release(&env, "2024-11-20", true);
    env.tools().install("marksman", &langs(), &cancel, &|_| {}).unwrap();
    serve_marksman_release(&env, "2024-12-18", true);
    env.tools().download_update("marksman", &cancel, &|_| {}).unwrap().unwrap();
    let _other = replace::lock_tool(&env.root, "marksman").unwrap();
    assert_eq!(reinstall_error(&env.tools(), "marksman").kind, ErrorKind::AlreadyExists);
    assert!(env.root.join(".updates/marksman/download").is_file());
}

#[cfg(unix)]
#[test]
fn node_is_selected_per_tool_and_never_added_to_the_shared_path() {
    let env = Env::new();
    env.script(&env.sys, "node", "echo v22.11.0");
    env.script(&env.sys, "curl", "exit 1");
    env.script(&env.sys, "pnpm", "exit 0");
    let pyright = registry::find("pyright").unwrap();
    let cli = registry::find("devcontainer").unwrap();
    let tools = env.tools();
    assert!(tools.for_tool(pyright).node_download.is_none());
    assert!(tools.for_tool(cli).node_download.is_some());
    let managed = env.root.join("node-runtime/bin");
    env.script(&managed, "node", "echo v24.24.0");
    env.script(&managed, "npm", "exit 0");
    assert_eq!(tools.for_tool(cli).npm_manager().unwrap(), (managed.join("npm"), false));
    assert_eq!(tools.for_tool(pyright).npm_manager().unwrap(), (env.sys.join("pnpm"), true));
    let data = env.root.parent().unwrap();
    assert!(!tools_bin_dirs(data).contains(&managed));
    // With mise installed, its shims come before the test's folder: compare with the same path without managed tools.
    let plain =
        ide_core::version_managers::path_with_shims(&ide_core::version_managers::managers(), env.sys.as_os_str());
    assert_eq!(
        ide_core::tool_path::find_command("node", &path_with_tools(data, env.sys.as_os_str()), data),
        ide_core::tool_path::find_command("node", &plain, data)
    );
    let sdk = data.join("Selected SDK");
    env.script(&sdk, "node", "echo v22.12.0");
    env.script(&sdk, "npm", "exit 0");
    let pinned = tools.with_runtime(BTreeMap::from([("node".into(), sdk.join("node"))]), BTreeMap::new());
    assert_eq!(pinned.for_tool(cli).npm_manager().unwrap(), (sdk.join("npm"), false));
    let prefer = pinned.with_downloads(ToolDownloadSettings { prefer_managed_node: true, ..Default::default() });
    assert_eq!(prefer.for_tool(cli).npm_manager().unwrap(), (managed.join("npm"), false));
}

#[cfg(unix)]
#[test]
fn installed_node_tools_keep_their_interpreter_until_a_compatible_alternative_exists() {
    let env = Env::new();
    let data = env.root.parent().unwrap();
    let private = env.root.join("node-runtime/bin");
    let modules = env.root.join("node_modules");
    let yaml = "yaml-language-server";
    env.script(&env.sys, "node", "echo v20.19.0");
    env.script(&env.sys, "pnpm", "exit 0");
    env.script(&modules.join(".bin"), yaml, "exit 0");
    env.script(&modules.join(".bin"), "devcontainer", "exit 0");
    env.script(&env.sys, "custom-yaml", "exit 0");
    // Not path_with_tools, which puts the machine's mise shims, and their Node.js, ahead of the test's folder.
    let original = std::env::join_paths(tools_bin_dirs(data).into_iter().chain([env.sys.clone()])).unwrap();
    let configure = |command: &str, prefer_managed_node| {
        let mut cfg: ide_language::LanguageServerConfig = serde_json::from_value(serde_json::json!({
            "name":yaml, "command":command
        }))
        .unwrap();
        cfg.env.insert("PATH".into(), original.to_string_lossy().into_owned());
        let downloads = ToolDownloadSettings { prefer_managed_node, ..Default::default() };
        Tools::configure_node_server(data, &mut cfg, data, &downloads);
        assert_eq!(cfg.launch_error, None);
        std::env::split_paths(&cfg.env["PATH"]).next().unwrap()
    };
    let manifest = modules.join(yaml).join("package.json");
    fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    fs::write(&manifest, r#"{"engines":{"node":">=18"}}"#).unwrap();
    let first = modules.join(".bin");
    assert_eq!(configure(yaml, false), first);
    assert_eq!(configure(yaml, true), first);
    let cli = modules.join(".bin/devcontainer");
    assert_eq!(env.tools().devcontainer_command(&cli).unwrap().get_program(), cli);
    env.script(&private, "node", "echo v24.24.0");
    assert_eq!(configure(yaml, false), first);
    assert_eq!(configure(yaml, true), private);
    fs::write(&manifest, r#"{"engines":{"node":"^22.13 || >=24"}}"#).unwrap();
    assert_eq!(configure(yaml, false), private);
    assert_eq!(configure("custom-yaml", false), first);
    fs::write(&manifest, r#"{"engines":{"node":">=26"}}"#).unwrap();
    assert_eq!(configure(yaml, false), first);
}

#[cfg(unix)]
#[test]
fn formatter_does_not_probe_node_on_each_use_and_offers_a_missing_runtime() {
    let env = Env::new();
    let package = env.root.join("node_modules/prettier");
    env.script(&package, "prettier.cjs", "");
    fs::write(package.join("package.json"), r#"{"bin":"prettier.cjs","engines":{"node":">=14"}}"#).unwrap();
    let format = || env.tools().formatter_command("prettier", &env.root.join("sample.json"), None);
    let log = env.root.join("probes");
    env.script(&env.sys, "node", &format!("echo probe >> '{}'; echo v24.0.0", log.display()));
    for _ in 0..3 {
        assert_eq!(format().unwrap().get_program(), env.sys.join("node"));
    }
    assert!(!log.exists());
    let private = env.root.join("node-runtime/bin");
    env.script(&private, "node", "echo v24.24.0");
    for _ in 0..3 {
        assert_eq!(format().unwrap().get_program(), env.sys.join("node"));
    }
    assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 1);
    env.script(&env.sys, "node", &format!("echo probe >> '{}'; exit 1", log.display()));
    for _ in 0..3 {
        assert_eq!(format().unwrap().get_program(), env.sys.join("node"));
    }
    assert_eq!(fs::read_to_string(log).unwrap().lines().count(), 2);
    fs::remove_file(private.join("node")).unwrap();
    fs::remove_file(env.sys.join("node")).unwrap();
    assert_eq!(format().unwrap_err().data, IdeError::missing_tool("node-runtime").data);
}

#[cfg(unix)]
#[test]
fn a_pnpm_prefix_keeps_pnpm_when_upgrading_with_the_private_node() {
    let env = Env::new();
    let private = env.root.join("node-runtime/bin");
    env.script(&env.sys, "node", "echo v20.19.0");
    env.script(&env.sys, "pnpm", "exit 0");
    env.script(&private, "node", "echo v24.24.0");
    env.script(&private, "npm", "exit 1");
    fs::write(env.root.join("pnpm-lock.yaml"), "").unwrap();
    let tools = env.tools().for_tool(registry::find("yaml-language-server").unwrap());
    assert_eq!(tools.npm_manager().unwrap(), (env.sys.join("pnpm"), true));
    assert_eq!(std::env::split_paths(&tools.child_path).next().unwrap(), private);
}

#[cfg(unix)]
#[test]
fn only_installation_suggests_a_node_upgrade() {
    let env = Env::new();
    env.script(&env.sys, "node", "echo v20.19.0");
    env.script(&env.sys, "npm", "exit 0");
    let yaml = "yaml-language-server";
    let tools = env.tools();
    let info = || tools.info(yaml, &[]).unwrap();
    // A host that cannot download Node keeps the same install path.
    assert!(info().can_install && info().node_download.is_none());
    env.script(&env.sys, "curl", "exit 1");
    assert!(
        matches!(info().node_download, Some(NodeDownload::Upgrade { found, required }) if found == "20.19.0" && required == ">=22.13")
    );
    let spec = registry::find(yaml).unwrap();
    let removal = tools.for_operation(spec, false);
    assert!(removal.node_download.is_none());
    assert_eq!(removal.npm_manager().unwrap().0, env.sys.join("npm"));
    env.script(&env.sys, "node", "exit 1");
    assert!(env.tools().info(yaml, &[]).unwrap().node_download.is_none());
    fs::remove_file(env.sys.join("node")).unwrap();
    let private = env.root.join("node-runtime/bin");
    env.script(&private, "node", "echo v22.11.0");
    env.script(&private, "npm", "exit 0");
    assert!(matches!(info().node_download, Some(NodeDownload::Upgrade {found, ..}) if found == "22.11.0"));
}
