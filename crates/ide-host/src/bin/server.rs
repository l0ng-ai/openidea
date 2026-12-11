//! `openidea-server`: the headless IDE backend.
//!
//! * `--stdio`: JSON-RPC over stdin/stdout for SSH / remote development clients.
//! * `--attach <project>`: the host's persistent remote development daemon, serving `<project>`.
//! * `--web`: HTTP + WebSocket server exposing the full OpenIDEA web interface on a configurable port.
//! * `--mcp-stdio`: MCP stdio bridge.
//! * `--connect <host> <port>`: TCP relay over stdin/stdout.

use ide_host::catalogue::TrustClass;
use ide_host::plugins::remote::{RemotePluginLanguages, SYNC_COMMAND};
use ide_host::plugins::remote_host::RemotePlugins;
use ide_host::rpc::{self, Dispatcher};
use ide_host::web_server::{self, WebServerConfig};
use ide_host::{Host, HostConfig};
use ide_language::LanguageRegistry;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

enum Mode {
    Stdio,
    Scheduler,
    #[cfg(unix)]
    Daemon(PathBuf, ide_host::daemon::BuildId),
}

fn print_usage() {
    eprintln!(
        "\
usage:
  openidea-server --web [options] [<project>]
  openidea-server --stdio
  openidea-server --attach <project-path>
  openidea-server --scheduler
  openidea-server --mcp-stdio [--project <path>]
  openidea-server --connect <host> <port>
  openidea-server --version

web mode options:
  --host <addr>           Bind address (default: $OPENIDEA_HOST or 127.0.0.1)
  --port <port>           Listen port (default: $OPENIDEA_PORT or 8787)
  --base-path <prefix>    Optional reverse-proxy URL prefix (default: $OPENIDEA_BASE_PATH)
  --web-dir <dir>         Built frontend directory (default: $OPENIDEA_WEB_DIR or auto-detected dist/)
  --project <path>        Workspace directory to open on startup (default: $OPENIDEA_WORKSPACE_DIR)
  --home <dir>            Persistent config/data directory (default: $OPENIDEA_SERVER_HOME or ~/.openidea)
  --token <secret|auto>   Access token ($OPENIDEA_WEB_TOKEN; default: auto-generated random token)
  --no-auth               Disable token auth ($OPENIDEA_WEB_NO_AUTH=1; use only behind an authenticating proxy)
  --no-trust-project      Prompt before trusting --project instead of trusting it automatically"
    );
}

struct ParsedWebArgs {
    config: WebServerConfig,
    home_override: Option<PathBuf>,
}

fn env_truthy(name: &str) -> bool {
    std::env::var(name).ok().is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

fn parse_web_args(args: &[String], default_home: &Path) -> Result<ParsedWebArgs, String> {
    let mut host = std::env::var("OPENIDEA_HOST").ok().filter(|s| !s.trim().is_empty());
    let mut port: Option<u16> = match std::env::var("OPENIDEA_PORT") {
        Ok(raw) if !raw.trim().is_empty() => {
            Some(raw.trim().parse::<u16>().map_err(|_| format!("invalid OPENIDEA_PORT value: {raw}"))?)
        }
        _ => None,
    };
    let mut base_path = std::env::var("OPENIDEA_BASE_PATH").ok().filter(|s| !s.trim().is_empty());
    let mut web_dir = web_server::default_web_dir();
    let mut project = std::env::var_os("OPENIDEA_WORKSPACE_DIR")
        .or_else(|| std::env::var_os("OPENIDEA_PROJECT"))
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let mut trust_project = true;
    let mut no_auth = env_truthy("OPENIDEA_WEB_NO_AUTH");
    // `--no-auth` (or `OPENIDEA_WEB_NO_AUTH`) turns token auth off entirely: a token supplied
    // through the environment must not silently turn it back on, so it is only read when
    // auth is on. A later `--token` still re-enables it.
    let mut auth_token = if no_auth {
        None
    } else {
        std::env::var("OPENIDEA_WEB_TOKEN").ok().filter(|s| !s.trim().is_empty())
    };
    let mut home_override: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        let next_val = |i: &mut usize, flag: &str| -> Result<String, String> {
            *i += 1;
            args.get(*i).cloned().ok_or_else(|| format!("missing value for {flag}"))
        };
        if arg == "--web" {
            i += 1;
            continue;
        } else if arg == "--host" {
            host = Some(next_val(&mut i, "--host")?);
        } else if let Some(v) = arg.strip_prefix("--host=") {
            host = Some(v.to_owned());
        } else if arg == "--port" || arg == "-p" {
            let v = next_val(&mut i, arg)?;
            port = Some(v.parse::<u16>().map_err(|_| format!("invalid port: {v}"))?);
        } else if let Some(v) = arg.strip_prefix("--port=") {
            port = Some(v.parse::<u16>().map_err(|_| format!("invalid port: {v}"))?);
        } else if arg == "--base-path" {
            base_path = Some(next_val(&mut i, "--base-path")?);
        } else if let Some(v) = arg.strip_prefix("--base-path=") {
            base_path = Some(v.to_owned());
        } else if arg == "--web-dir" {
            web_dir = PathBuf::from(next_val(&mut i, "--web-dir")?);
        } else if let Some(v) = arg.strip_prefix("--web-dir=") {
            web_dir = PathBuf::from(v);
        } else if arg == "--project" || arg == "--workspace" {
            project = Some(PathBuf::from(next_val(&mut i, arg)?));
        } else if let Some(v) = arg.strip_prefix("--project=").or_else(|| arg.strip_prefix("--workspace=")) {
            project = Some(PathBuf::from(v));
        } else if arg == "--home" {
            home_override = Some(PathBuf::from(next_val(&mut i, "--home")?));
        } else if let Some(v) = arg.strip_prefix("--home=") {
            home_override = Some(PathBuf::from(v));
        } else if arg == "--token" {
            auth_token = Some(next_val(&mut i, "--token")?);
            no_auth = false;
        } else if let Some(v) = arg.strip_prefix("--token=") {
            auth_token = Some(v.to_owned());
            no_auth = false;
        } else if arg == "--no-auth" {
            auth_token = None;
            no_auth = true;
        } else if arg == "--no-trust-project" {
            trust_project = false;
        } else if arg.starts_with('-') {
            return Err(format!("unknown option: {arg}"));
        } else if project.is_none() {
            project = Some(PathBuf::from(arg));
        } else {
            return Err(format!("unexpected positional argument: {arg}"));
        }
        i += 1;
    }

    let config_dir = home_override.as_deref().unwrap_or(default_home).join("config");
    let web_settings = ide_workspace::SettingsStore::load(&config_dir, project.as_deref()).effective().web_server;
    let port = port.or(web_settings.port).unwrap_or(ide_core::settings::WebServerSettings::DEFAULT_PORT);
    let host = host
        .or(web_settings.host.clone())
        .unwrap_or_else(|| ide_core::settings::WebServerSettings::DEFAULT_HOST.to_owned());

    // Settings only apply when nothing stronger supplied a token; `auto` remains the fallback.
    if !no_auth {
        if auth_token.as_deref() == Some("auto") {
            auth_token = None;
        }
        if auth_token.is_none() && !web_settings.token.is_empty() {
            auth_token = Some(web_settings.token.clone());
        }
        if auth_token.is_none() {
            auth_token = Some(web_server::generate_token());
        }
    }
    let credentials = web_server::WebCredentials {
        username: web_settings.username_or_default().to_owned(),
        password: web_settings.password_or_default().to_owned(),
    };

    Ok(ParsedWebArgs {
        config: WebServerConfig { host, port, base_path, web_dir, project, trust_project, auth_token, credentials },
        home_override,
    })
}

fn main() {
    let raw_args: Vec<String> = std::env::args().collect();
    if raw_args.get(1).map(String::as_str) == Some(ide_mcp::SWARM_STDIO_FLAG) {
        std::process::exit(ide_mcp::stdio::run_swarm());
    }
    if let Some(project) = ide_mcp::stdio_request(&raw_args) {
        let base = server_home();
        std::process::exit(ide_mcp::stdio::run(&ide_mcp::discovery_path(&base.join("data")), project));
    }
    let args: Vec<String> = raw_args.into_iter().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("openidea-server {} (protocol {})", env!("CARGO_PKG_VERSION"), rpc::PROTOCOL_VERSION);
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_usage();
        return;
    }
    if args.first().is_some_and(|a| a == "--connect") {
        // One forwarded connection (see `ide_host::relay`): stdout carries its bytes.
        let code = match ide_host::relay::parse_args(&args[1..]).and_then(|(host, port)| {
            ide_host::relay::relay(&host, port, std::io::stdin(), std::io::stdout().lock())
                .map_err(|e| format!("cannot connect to {host}:{port}: {e}"))
        }) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("{e}");
                1
            }
        };
        std::process::exit(code);
    }

    let base = server_home();
    #[cfg(unix)]
    if args.first().is_some_and(|a| a == "--attach") {
        let Some(project_path) = args.get(1).filter(|p| !p.is_empty()) else {
            eprintln!("usage: openidea-server --attach <project-path> [--replace]");
            std::process::exit(2);
        };
        // `--replace`: stop another build's backend that still holds the project.
        let replace = args.get(2).is_some_and(|a| a == "--replace");
        let home = dirs::home_dir().unwrap_or_default();
        let code = match ide_host::daemon::attach(
            &base,
            &home,
            project_path,
            replace,
            std::io::stdin(),
            std::io::stdout().lock(),
        ) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("{e}");
                1
            }
        };
        std::process::exit(code);
    }

    if args.iter().any(|a| a == "--web") {
        let parsed = match parse_web_args(&args, &base) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("error: {e}");
                print_usage();
                std::process::exit(2);
            }
        };
        init_tracing();
        let base = parsed.home_override.unwrap_or(base);
        init_process_env(&base);
        let worker_threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(2, 8);
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(worker_threads)
            .max_blocking_threads(32)
            .enable_all()
            .build()
            .expect("tokio runtime");
        let code = runtime.block_on(web_server::run(parsed.config, base));
        std::process::exit(code);
    }

    let mode = match args.as_slice() {
        #[cfg(unix)]
        [flag, sock, build] if flag == "--daemon" => {
            let Ok(build) = build.as_bytes().try_into() else {
                eprintln!("invalid daemon build identifier");
                std::process::exit(2);
            };
            Mode::Daemon(PathBuf::from(sock), build)
        }
        #[cfg(not(unix))]
        [flag, _] if flag == "--attach" => Mode::Stdio,
        _ if args.iter().any(|a| a == "--scheduler") => Mode::Scheduler,
        _ if args.iter().any(|a| a == "--stdio") => Mode::Stdio,
        _ => {
            print_usage();
            std::process::exit(2);
        }
    };
    init_tracing();
    init_process_env(&base);
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
    let code = runtime.block_on(run(base, mode));
    std::process::exit(code);
}

fn init_tracing() {
    // stdout carries the protocol in --stdio mode: logs always go to stderr.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_env("OPENIDEA_LOG").unwrap_or_else(|_| "info".into()))
        .init();
    ide_core::process::raise_open_file_limit();
}

fn init_process_env(base: &std::path::Path) {
    // An SSH exec channel or container entrypoint gets a minimal environment: inherit login shell
    // env plus IDE-managed tools before any other thread starts.
    ide_host::shell_env::inherit_login_shell_env("openidea-server");
    let data_dir = base.join("data");
    ide_tools::extend_process_path(&data_dir);
    ide_dap::adapter::set_tools_root(ide_tools::tools_dir(&data_dir));
    ide_sdk::java::add_jdk_root(&ide_tools::jdk::jdks_dir(&data_dir));
}

fn server_home() -> PathBuf {
    let home = dirs::home_dir().unwrap_or_default();
    std::env::var_os("OPENIDEA_SERVER_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".openidea"))
}

async fn run(base: PathBuf, mode: Mode) -> i32 {
    let (config_dir, data_dir) = (base.join("config"), base.join("data"));
    for dir in [&config_dir, &data_dir] {
        if let Err(e) = std::fs::create_dir_all(dir) {
            eprintln!("cannot create {}: {e}", dir.display());
            return 1;
        }
    }
    let languages = match LanguageRegistry::load(Some(&config_dir.join("languages"))) {
        Ok(l) => Arc::new(l),
        Err(e) => {
            eprintln!("language definitions: {e}");
            return 1;
        }
    };
    // The desktop's plugin languages (`plugin_sync_languages`); programs pinned on this machine.
    let plugin_languages = RemotePluginLanguages::new(Some(&data_dir));
    languages.attach_plugins(plugin_languages.store().clone());
    match mode {
        Mode::Stdio => {
            let peer = Arc::new(OnceLock::new());
            let sink_peer = peer.clone();
            let plugins_data = data_dir.clone();
            let host = Arc::new(
                Host::new(HostConfig {
                    config_dir,
                    local_data_dir: data_dir.clone(),
                    data_dir,
                    languages,
                    syntax: Arc::default(),
                    sink_for: Box::new(move |window| rpc::event_sink(sink_peer.clone(), Some(window.to_owned()))),
                    owner: |w| w,
                    runtime: tokio::runtime::Handle::current(),
                    project_environment: true,
                })
                // The client answers no svn prompts here: svn runs non-interactively.
                .with_subversion(false),
            );
            start_mcp(&host, &base);
            let plugins = start_plugins(&plugins_data, &host, peer.clone());
            inherit_trust(&host);
            tracing::info!("openidea-server {} ready", env!("CARGO_PKG_VERSION"));
            let dispatcher = build_dispatcher(&plugins, plugin_languages);
            rpc::serve(host.clone(), dispatcher, peer, tokio::io::stdin(), tokio::io::stdout()).await;
            shutdown_all(&host, plugins.as_ref()).await;
            0
        }
        Mode::Scheduler => {
            let host = Arc::new(Host::new(HostConfig {
                config_dir,
                local_data_dir: data_dir.clone(),
                data_dir,
                languages,
                syntax: Arc::default(),
                sink_for: Box::new(|_| Arc::new(ide_core::NullSink)),
                owner: |w| w,
                runtime: tokio::runtime::Handle::current(),
                project_environment: true,
            }));
            start_mcp(&host, &base);
            inherit_trust(&host);
            host.automations.set_headless_worker_mode(true);
            host.automations.start(&host);
            tracing::info!("openidea-server {} headless scheduler started", env!("CARGO_PKG_VERSION"));
            let mut idle_ticks = 0u32;
            let mut check = tokio::time::interval(std::time::Duration::from_secs(5));
            #[cfg(unix)]
            let mut terminate =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM listener");
            loop {
                #[cfg(unix)]
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => break,
                    _ = terminate.recv() => break,
                    _ = check.tick() => {}
                }
                #[cfg(not(unix))]
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => break,
                    _ = check.tick() => {}
                }
                let service_enabled = ide_workspace::SettingsStore::load(&host.config_dir, None)
                    .effective()
                    .agents
                    .automations
                    .auto_start_service;
                let running = host.automations.has_running_runs();
                if host.automations.worker_stop_requested() || !service_enabled {
                    if !running {
                        tracing::info!("headless scheduler login service disabled; exiting");
                        break;
                    }
                } else if host.automations.has_enabled_schedules() || running {
                    idle_ticks = 0;
                } else {
                    idle_ticks += 1;
                    if idle_ticks >= 3 {
                        tracing::info!("no enabled automations remain; headless scheduler exiting");
                        break;
                    }
                }
            }
            shutdown_all(&host, None).await;
            0
        }
        #[cfg(unix)]
        Mode::Daemon(socket, build) => {
            let clients = Arc::new(ide_host::clients::Clients::default());
            let sink_clients = clients.clone();
            let plugins_data = data_dir.clone();
            let phones = ide_host::phones::HostPhones::new(&config_dir, &data_dir);
            let recent = Arc::new(ide_workspace::RecentProjects::load(&config_dir));
            let host = Arc::new(
                Host::new(HostConfig {
                    config_dir,
                    local_data_dir: data_dir.clone(),
                    data_dir,
                    languages,
                    syntax: Arc::default(),
                    sink_for: Box::new(move |window| sink_clients.sink(window.to_owned())),
                    owner: |w| w,
                    runtime: tokio::runtime::Handle::current(),
                    project_environment: true,
                })
                // The client answers no svn prompts here: svn runs non-interactively.
                .with_subversion(false),
            );
            start_mcp(&host, &base);
            let plugins = start_plugins(&plugins_data, &host, clients.clone());
            inherit_trust(&host);
            tracing::info!("openidea-server {} daemon ready at {}", env!("CARGO_PKG_VERSION"), socket.display());
            let mut dispatcher = build_dispatcher(&plugins, plugin_languages);
            add_daemon_commands(&mut dispatcher, &phones, &recent);
            let shutdown = ide_core::CancellationToken::new();
            phones.serve(&host, dispatcher.clone(), clients.clone(), shutdown.clone(), ide_host::daemon::idle_policy());
            let result = ide_host::daemon::serve(
                &socket,
                build,
                host.clone(),
                dispatcher,
                clients,
                shutdown,
                shutdown_all(&host, plugins.as_ref()),
            )
            .await;
            match result {
                Ok(()) => 0,
                Err(e) => {
                    eprintln!("daemon error: {e}");
                    1
                }
            }
        }
    }
}

/// What a daemon answers besides the project commands: the projects opened on this host, and
/// the paired phones a desktop lets connect here directly.
#[cfg(unix)]
fn add_daemon_commands(
    dispatcher: &mut Dispatcher,
    phones: &Arc<ide_host::phones::HostPhones>,
    recent: &Arc<ide_workspace::RecentProjects>,
) {
    use ide_core::IdeError;
    let denied = || IdeError::new(ide_core::error::ErrorKind::PermissionDenied, "a phone cannot do this");
    let allowing = phones.clone();
    dispatcher.add("phone_allow", TrustClass::Always, move |c| {
        let phones = allowing.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let device: String = c.arg("device")?;
            let name: String = c.arg("name")?;
            phones.allow(&device, &name).await
        }
    });
    let revoking = phones.clone();
    dispatcher.add("phone_revoke", TrustClass::Always, move |c| {
        let phones = revoking.clone();
        async move {
            let device: String = c.arg("device")?;
            // A phone forgets this host for itself only.
            if ide_pair::scope_of(&c.window).is_some_and(|scope| scope != ide_pair::scope_for(&device)) {
                return Err(denied());
            }
            phones.revoke(&device)
        }
    });
    let listing = recent.clone();
    dispatcher.add("recent_projects", TrustClass::Always, move |_| {
        let recent = listing.clone();
        async move {
            tokio::task::spawn_blocking(move || recent.list_live()).await.map_err(|e| IdeError::internal(e.to_string()))
        }
    });
    let recording = recent.clone();
    dispatcher.after("open_project", move |host, window| {
        if let Ok(project) = host.project(window)
            && !project.light
            && let Err(e) = ide_host::ops::project::record_recent(&recording, &project)
        {
            tracing::warn!("cannot record {}: {}", project.root.display(), e.message);
        }
    });
    if dispatcher.trust("languages").is_none() {
        dispatcher.add("languages", TrustClass::Always, |c| async move {
            Ok(c.host.languages.all().iter().map(ide_language::LanguageInfo::from).collect::<Vec<_>>())
        });
    }
}

fn start_mcp(host: &Arc<Host>, base: &std::path::Path) {
    host.mcp.set_stdio_link(base.join("bin").join("openidea-server"));
    host.mcp_background.serve_none();
    host.mcp.apply(host);
}

fn start_plugins<P: rpc::PeerHandle>(
    plugins_data: &std::path::Path,
    host: &Arc<Host>,
    peer: Arc<P>,
) -> Option<Arc<RemotePlugins>> {
    match RemotePlugins::start(plugins_data, host, peer) {
        Ok(p) => Some(p),
        Err(e) => {
            tracing::warn!("plugins are unavailable: {e}");
            None
        }
    }
}

fn inherit_trust(host: &Host) {
    if let Some(root) = std::env::var_os(ide_host::trust::TRUSTED_ROOT_ENV)
        && let Err(e) = host.trust.inherit(std::path::Path::new(&root))
    {
        tracing::warn!("cannot trust {}: {e}", root.to_string_lossy());
    }
}

fn build_dispatcher(plugins: &Option<Arc<RemotePlugins>>, plugin_languages: Arc<RemotePluginLanguages>) -> Dispatcher {
    let mut dispatcher = Dispatcher::standard();
    if let Some(plugins) = plugins {
        plugins.register(&mut dispatcher);
    }
    dispatcher.add(SYNC_COMMAND, TrustClass::Trusted, move |c| {
        let remote = plugin_languages.clone();
        async move {
            let report = remote.sync(c.arg("languages")?);
            c.host.plugin_languages_changed();
            Ok(report)
        }
    });
    dispatcher
}

async fn shutdown_all(host: &Host, plugins: Option<&Arc<RemotePlugins>>) {
    host.mcp.stop(host);
    if let Some(plugins) = plugins {
        plugins.host().shutdown();
    }
    host.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn web_port_host_precedence_cli_env_settings_default() {
        let tmp = tempfile::tempdir().unwrap();
        let default_home = tmp.path().join("home");

        // No CLI, no env, no settings: built-in defaults.
        std::fs::create_dir_all(default_home.join("config")).unwrap();
        let parsed = parse_web_args(&args(&["--web"]), &default_home).unwrap();
        assert_eq!(parsed.config.port, 8787);
        assert_eq!(parsed.config.host, "127.0.0.1");

        // Settings apply when CLI and env are absent.
        std::fs::write(
            default_home.join("config").join("settings.toml"),
            "[webServer]\nport = 9091\nhost = \"0.0.0.0\"\n",
        )
        .unwrap();
        let parsed = parse_web_args(&args(&["--web"]), &default_home).unwrap();
        assert_eq!(parsed.config.port, 9091);
        assert_eq!(parsed.config.host, "0.0.0.0");

        // The CLI flag beats settings.
        let parsed = parse_web_args(&args(&["--web", "--port", "9099"]), &default_home).unwrap();
        assert_eq!(parsed.config.port, 9099);
    }

    #[test]
    fn web_settings_token_applies_on_default_start() {
        let tmp = tempfile::tempdir().unwrap();
        let default_home = tmp.path().join("home");
        std::fs::create_dir_all(default_home.join("config")).unwrap();
        std::fs::write(default_home.join("config").join("settings.toml"), "[webServer]\ntoken = \"fixed-token\"\n")
            .unwrap();
        let parsed = parse_web_args(&args(&["--web"]), &default_home).unwrap();
        assert_eq!(parsed.config.auth_token.as_deref(), Some("fixed-token"));
    }
}
