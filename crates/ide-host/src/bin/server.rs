//! `openidea-server`: the headless IDE backend.
//!
//! * `--stdio`: JSON-RPC over stdin/stdout for SSH / remote development clients.
//! * `--mobile-stdio`: phone-only SSH bridge to the local daemon, never a desktop client.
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
    Daemon(PathBuf, ide_host::daemon::BuildId, bool),
}

fn print_usage() {
    eprintln!(
        "\
usage:
  openidea-server --serve [--replace]
  openidea-server pair [--timeout <sec>] [--no-qr]
  openidea-server devices [list | revoke <device-id>]
  openidea-server --web [options] [<project>]
  openidea-server --stdio
  openidea-server --mobile-stdio
  openidea-server --attach <project-path>
  openidea-server --scheduler
  openidea-server --mcp-stdio [--project <path>]
  openidea-server --devcontainer <request>
  openidea-server --connect <host> <port> | <socket>
  openidea-server --version

web mode options:
  --host <addr>           Bind address (default: $OPENIDEA_HOST or 127.0.0.1)
  --port <port>           Listen port (default: $OPENIDEA_PORT or 8080)
  --base-path <prefix>    Optional reverse-proxy URL prefix (default: $OPENIDEA_BASE_PATH)
  --web-dir <dir>         Built frontend directory (default: $OPENIDEA_WEB_DIR or auto-detected dist/)
  --project <path>        Workspace directory to open on startup (default: $OPENIDEA_WORKSPACE_DIR)
  --home <dir>            Persistent config/data directory (default: $OPENIDEA_SERVER_HOME or ~/.openidea)
  --token <secret|auto>   Access token ($OPENIDEA_WEB_TOKEN; default: auto-generated random token)
  --no-auth               Disable token auth ($OPENIDEA_WEB_NO_AUTH=1; use only behind an authenticating proxy)
  --allowed-host <name>   With --no-auth, host name to accept besides localhost and IP addresses; repeatable
                          or comma-separated ($OPENIDEA_WEB_ALLOWED_HOSTS)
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
    let mut auth_token =
        if no_auth { None } else { std::env::var("OPENIDEA_WEB_TOKEN").ok().filter(|s| !s.trim().is_empty()) };
    let mut home_override: Option<PathBuf> = None;
    let mut allowed_hosts = match std::env::var("OPENIDEA_WEB_ALLOWED_HOSTS") {
        Ok(raw) if !raw.trim().is_empty() => web_server::parse_allowed_hosts(&raw)?,
        _ => Vec::new(),
    };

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
            let token = next_val(&mut i, "--token")?;
            if token.trim().is_empty() {
                return Err("--token cannot be empty; use --no-auth to disable authentication".to_owned());
            }
            auth_token = Some(token);
            no_auth = false;
        } else if let Some(v) = arg.strip_prefix("--token=") {
            if v.trim().is_empty() {
                return Err("--token cannot be empty; use --no-auth to disable authentication".to_owned());
            }
            auth_token = Some(v.to_owned());
            no_auth = false;
        } else if arg == "--no-auth" {
            auth_token = None;
            no_auth = true;
        } else if arg == "--allowed-host" {
            allowed_hosts.extend(web_server::parse_allowed_hosts(&next_val(&mut i, "--allowed-host")?)?);
        } else if let Some(v) = arg.strip_prefix("--allowed-host=") {
            allowed_hosts.extend(web_server::parse_allowed_hosts(v)?);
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
    let port = port.unwrap_or_else(|| web_settings.port_or_default());
    let host = host.unwrap_or_else(|| web_settings.host_or_default().to_owned());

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
    let credentials =
        web_settings.credentials().map(|(username, password)| web_server::WebCredentials { username, password });

    Ok(ParsedWebArgs {
        config: WebServerConfig {
            host,
            port,
            base_path,
            web_dir,
            project,
            trust_project,
            auth_token,
            credentials,
            allowed_hosts,
        },
        home_override,
    })
}

fn main() {
    #[cfg(unix)]
    if let Some(code) = ide_host::git_logins::run_askpass() {
        std::process::exit(code);
    }
    if let Some(code) = ide_core::elevated::run_helper() {
        std::process::exit(code);
    }
    #[cfg(windows)]
    if let Some(code) = ide_run::run_interrupt_helper() {
        std::process::exit(code);
    }
    let raw_args: Vec<String> = std::env::args().collect();
    if raw_args.get(1).map(String::as_str) == Some(ide_mcp::SWARM_STDIO_FLAG) {
        std::process::exit(ide_mcp::stdio::run_swarm());
    }
    if let Some(project) = ide_mcp::stdio_request(&raw_args) {
        let base = server_home();
        std::process::exit(ide_mcp::stdio::run(&ide_mcp::discovery_path(&base.join("data")), project, None));
    }
    let args: Vec<String> = raw_args.into_iter().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("openidea-server {} (protocol {})", env!("CARGO_PKG_VERSION"), rpc::PROTOCOL_VERSION);
        // The build id line `openidea --cli --version` prints, so both report the same build.
        println!("Build #{}", option_env!("OPENIDEA_BUILD").unwrap_or("dev"));
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_usage();
        return;
    }
    #[cfg(target_os = "linux")]
    if let [mode, socket] = args.as_slice()
        && mode == "--connect"
    {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("tokio runtime");
        let joined = runtime.block_on(ide_host::forward_socket::join(socket));
        // Not waiting for a read of stdin that may never return.
        std::process::exit(i32::from(joined.is_err()));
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
    if let [mode, request] = args.as_slice()
        && mode == ide_host::devcontainer_ssh::MODE
    {
        init_process_env(&base);
        ide_host::devcontainer_ssh::run(&base, request);
        std::process::exit(1);
    }
    if args.first().is_some_and(|a| a == "--mobile-stdio") {
        let ok = args.len() == 1 && mobile_stdio(&base).is_ok();
        std::process::exit(if ok { 0 } else { 1 });
    }
    if args.first().is_some_and(|a| a == "pair" || a == "--pair") {
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
        let code = runtime.block_on(run_pair_cli(&base, &args[1..]));
        std::process::exit(code);
    }
    if args.first().is_some_and(|a| a == "devices") {
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
        let code = runtime.block_on(run_devices_cli(&base, &args[1..]));
        std::process::exit(code);
    }
    if args.first().is_some_and(|a| a == "--attach") {
        ide_host::daemon::merge_stderr();
        let Some(project_path) = args.get(1).filter(|p| !p.is_empty()) else {
            eprintln!("usage: openidea-server --attach <project-path> [--replace]");
            std::process::exit(2);
        };
        // `--replace`: stop another build's backend that still holds the project.
        let replace = args.get(2).is_some_and(|a| a == "--replace");
        let home = dirs::home_dir().unwrap_or_default();
        let code =
            match ide_host::daemon::attach(&base, &home, project_path, replace, std::io::stdin(), std::io::stdout()) {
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
        [flag, sock, build] if flag == "--daemon" => {
            let Ok(build) = build.as_bytes().try_into() else {
                eprintln!("invalid daemon build identifier");
                std::process::exit(2);
            };
            ide_host::daemon::redirect_log();
            Mode::Daemon(PathBuf::from(sock), build, false)
        }
        _ if args.first().is_some_and(|a| a == "--serve") => {
            let replace = args.iter().any(|a| a == "--replace");
            match ide_host::daemon::prepare_foreground_socket(&base, replace) {
                Ok((sock, build)) => Mode::Daemon(sock, build, true),
                Err(e) => {
                    eprintln!("error: {e}");
                    std::process::exit(1);
                }
            }
        }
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
    let outcome = runtime.block_on(run(base, mode));
    if let Some(upgrade) = outcome.upgrade {
        // Bounded: a blocking task that never returns must not keep the old server alive.
        runtime.shutdown_timeout(std::time::Duration::from_secs(2));
        ide_host::upgrade::exec_replacement(&upgrade);
    }
    std::process::exit(outcome.code);
}

struct RunOutcome {
    code: i32,
    upgrade: Option<ide_host::upgrade::UpgradeExec>,
}

impl RunOutcome {
    fn exit(code: i32) -> Self {
        Self { code, upgrade: None }
    }
}

/// A single-byte request follows version negotiation. Neither the normal attach path nor
/// an old client can accidentally request startup, an upgrade, or another client's windows.
fn mobile_stdio(base: &std::path::Path) -> std::io::Result<()> {
    use ide_pair::ssh;
    use std::io::{self, Read, Write};
    let (mut input, mut output) = (io::stdin(), io::stdout());
    output.write_all(ssh::server_banner(rpc::PROTOCOL_VERSION).as_bytes())?;
    output.flush()?;
    let mut action = [0];
    input.read_exact(&mut action)?;
    let start = match action[0] {
        ssh::ATTACH => false,
        ssh::START => true,
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    };
    let status = match ide_host::daemon::connect_mobile_host(base, start) {
        Ok(Some(stream)) => return ide_host::daemon::bridge(stream, input, output),
        Ok(None) => ssh::STOPPED,
        Err(_) => ssh::INCOMPATIBLE,
    };
    output.write_all(&[status])?;
    output.flush()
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
    #[cfg(unix)]
    ide_host::git_logins::set_up(base);
}

fn server_home() -> PathBuf {
    let home = dirs::home_dir().unwrap_or_default();
    std::env::var_os("OPENIDEA_SERVER_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".openidea"))
}

async fn run(base: PathBuf, mode: Mode) -> RunOutcome {
    let (config_dir, data_dir) = (base.join("config"), base.join("data"));
    for dir in [&config_dir, &data_dir] {
        if let Err(e) = std::fs::create_dir_all(dir) {
            eprintln!("cannot create {}: {e}", dir.display());
            return RunOutcome::exit(1);
        }
    }
    let languages = match LanguageRegistry::load(Some(&config_dir.join("languages"))) {
        Ok(l) => Arc::new(l),
        Err(e) => {
            eprintln!("language definitions: {e}");
            return RunOutcome::exit(1);
        }
    };
    // The desktop's plugin languages (`plugin_sync_languages`); programs pinned on this machine.
    let plugin_languages = RemotePluginLanguages::new(Some(&data_dir));
    languages.attach_plugins(plugin_languages.store().clone());
    match mode {
        Mode::Stdio => {
            let peer = Arc::new(OnceLock::new());
            let sinks = rpc::window_sinks(peer.clone(), tokio::runtime::Handle::current());
            let plugins_data = data_dir.clone();
            let host = Host::new(HostConfig {
                config_dir,
                local_data_dir: data_dir.clone(),
                data_dir,
                languages,
                syntax: Arc::default(),
                sink_for: Box::new(move |window| sinks.sink(window)),
                owner: |w| w,
                runtime: tokio::runtime::Handle::current(),
                project_environment: true,
            })
            // The client answers no svn prompts here: svn runs non-interactively.
            .with_subversion(false)
            .with_vcs_provider(ide_host::ops::vcs::p4::provider())
            .shared();
            start_mcp(&host, &base);
            ide_host::client_secrets::keep_on_desktop(peer.clone());
            #[cfg(unix)]
            ide_host::git_logins::serve(&base, host.clone(), peer.clone());
            let plugins = start_plugins(&plugins_data, &host, peer.clone());
            inherit_trust(&host);
            tracing::info!("openidea-server {} ready", env!("CARGO_PKG_VERSION"));
            let dispatcher = build_dispatcher(&plugins, plugin_languages);
            rpc::serve(host.clone(), dispatcher, peer, tokio::io::stdin(), tokio::io::stdout()).await;
            shutdown_all(&host, plugins.as_ref()).await;
            RunOutcome::exit(0)
        }
        Mode::Scheduler => {
            let host = Host::new(HostConfig {
                config_dir,
                local_data_dir: data_dir.clone(),
                data_dir,
                languages,
                syntax: Arc::default(),
                sink_for: Box::new(|_| Arc::new(ide_core::NullSink)),
                owner: |w| w,
                runtime: tokio::runtime::Handle::current(),
                project_environment: true,
            })
            .shared();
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
            RunOutcome::exit(0)
        }
        Mode::Daemon(socket, build, serve_mode) => {
            let clients = Arc::new(ide_host::clients::Clients::default());
            let sinks = ide_host::clients::Clients::window_sinks(&clients, tokio::runtime::Handle::current());
            let plugins_data = data_dir.clone();
            let upgrade_data = data_dir.clone();
            let phones = ide_host::phones::HostPhones::new(&config_dir, &data_dir);
            if serve_mode {
                phones.enable_serve_mode();
            }
            let recent = Arc::new(ide_workspace::RecentProjects::load(&config_dir));
            let host = Host::new(HostConfig {
                config_dir,
                local_data_dir: data_dir.clone(),
                data_dir,
                languages,
                syntax: Arc::default(),
                sink_for: Box::new(move |window| sinks.sink(window)),
                owner: |w| w,
                runtime: tokio::runtime::Handle::current(),
                project_environment: true,
            })
            // The client answers no svn prompts here: svn runs non-interactively.
            .with_subversion(false)
            .with_vcs_provider(ide_host::ops::vcs::p4::provider())
            .shared();
            start_mcp(&host, &base);
            ide_host::client_secrets::keep_on_desktop(clients.clone());
            #[cfg(unix)]
            ide_host::git_logins::serve(&base, host.clone(), clients.clone());
            let plugins = start_plugins(&plugins_data, &host, clients.clone());
            inherit_trust(&host);
            tracing::info!("openidea-server {} daemon ready at {}", env!("CARGO_PKG_VERSION"), socket.display());
            let shutdown = ide_core::CancellationToken::new();
            let upgrade = ide_host::upgrade::HostUpgrade::new(
                &base,
                &upgrade_data,
                &socket,
                serve_mode,
                shutdown.clone(),
                Arc::downgrade(&host),
            );
            let mut dispatcher = build_dispatcher(&plugins, plugin_languages);
            add_daemon_commands(&mut dispatcher, &phones, &recent, &upgrade);
            if serve_mode {
                let stop = shutdown.clone();
                tokio::spawn(async move {
                    let terminated = async {
                        #[cfg(unix)]
                        if let Ok(mut signal) =
                            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                        {
                            signal.recv().await;
                            return;
                        }
                        std::future::pending::<()>().await;
                    };
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => {}
                        _ = terminated => {}
                    }
                    stop.cancel();
                });
            }
            phones.serve(&host, dispatcher.clone(), clients.clone(), shutdown.clone(), ide_host::daemon::idle_policy());
            let cleanup_phones = phones.clone();
            let result = ide_host::daemon::serve(&socket, build, host.clone(), dispatcher, clients, shutdown, async {
                shutdown_all(&host, plugins.as_ref()).await;
                cleanup_phones.close().await;
            })
            .await;
            let pending_upgrade = upgrade.take_pending_exec();
            match result {
                Ok(()) => RunOutcome { code: 0, upgrade: pending_upgrade },
                Err(e) => {
                    eprintln!("daemon error: {e}");
                    RunOutcome { code: 1, upgrade: None }
                }
            }
        }
    }
}

/// What a daemon answers besides the project commands: the projects opened on this host,
/// remote directory browsing, and iroh P2P peer pairing / device management.
fn add_daemon_commands(
    dispatcher: &mut Dispatcher,
    phones: &Arc<ide_host::phones::HostPhones>,
    recent: &Arc<ide_workspace::RecentProjects>,
    upgrade: &Arc<ide_host::upgrade::HostUpgrade>,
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
    let mobile = phones.clone();
    dispatcher.add("pair_mobile_start", TrustClass::OutsideRestricted, move |c| {
        let phones = mobile.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let listener = phones.listener().await?;
            let (ticket, left, request_id) = listener
                .mobile_ticket(std::time::Duration::from_secs(300))
                .await
                .map_err(|e| IdeError::unavailable(e.to_string()))?;
            let text = ticket.encode();
            let qr = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::L)
                .map_err(|e| IdeError::internal(e.to_string()))?;
            let svg = qr.render::<qrcode::render::svg::Color>().quiet_zone(true).min_dimensions(240, 240).build();
            Ok(serde_json::json!({
                "requestId": request_id, "ticket": text, "qrSvg": svg,
                "expiresInSecs": left.as_secs(), "desktop": ticket.desktop,
            }))
        }
    });
    let cancelling = phones.clone();
    dispatcher.add("pair_mobile_cancel", TrustClass::Always, move |c| {
        let phones = cancelling.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let request_id = c.arg("requestId")?;
            phones.listener().await?.cancel_mobile_ticket(request_id);
            Ok(())
        }
    });
    let pairing = phones.clone();
    dispatcher.add("pair_start", TrustClass::Always, move |c| {
        let phones = pairing.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let secs = c.args.get("timeoutSecs").and_then(|v| v.as_u64()).unwrap_or(300).clamp(30, 900);
            phones.start_pairing(std::time::Duration::from_secs(secs)).await
        }
    });
    let results = phones.clone();
    dispatcher.add("pair_result", TrustClass::Always, move |c| {
        let phones = results.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            Ok(phones.paired_device(c.arg("requestId")?))
        }
    });
    let cancelling = phones.clone();
    dispatcher.add("pair_cancel", TrustClass::Always, move |c| {
        let phones = cancelling.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            phones.cancel_pairing();
            Ok(())
        }
    });
    let peer_list = phones.clone();
    dispatcher.add("pair_devices", TrustClass::Always, move |c| {
        let phones = peer_list.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            Ok(phones.devices())
        }
    });
    dispatcher.add("host_list_dir", TrustClass::Always, move |c| async move {
        let path: String = c.arg("path").unwrap_or_else(|_| "~".into());
        let home = dirs::home_dir().unwrap_or_default();
        tokio::task::spawn_blocking(move || ide_host::phones::list_host_dir(&path, &home))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?
    });
    let instance = uuid::Uuid::new_v4().to_string();
    dispatcher.add("host_instance", TrustClass::Always, move |_| {
        let instance = instance.clone();
        async move { Ok(instance) }
    });
    let up = upgrade.clone();
    dispatcher.add("host_upgrade_release", TrustClass::Always, move |c| {
        let upgrade = up.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let version: String = c.arg("version")?;
            let prefer_mirror = c.args.get("preferMirror").and_then(|v| v.as_bool()).unwrap_or(false);
            let updater_pubkey = c.args.get("updaterPubkey").and_then(|v| v.as_str()).map(str::to_owned);
            upgrade.upgrade_release(version, prefer_mirror, updater_pubkey).await
        }
    });
    let up = upgrade.clone();
    dispatcher.add("host_upgrade_begin", TrustClass::Always, move |c| {
        let upgrade = up.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let version: String = c.arg("version")?;
            let expected_build: String = c.arg("expectedBuild")?;
            let compressed = c.args.get("compressed").and_then(|v| v.as_bool()).unwrap_or(true);
            upgrade.upload_begin(version, expected_build, compressed)
        }
    });
    let up = upgrade.clone();
    dispatcher.add("host_upgrade_chunk", TrustClass::Always, move |c| {
        let upgrade = up.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let upload_id: u64 = c.arg("uploadId")?;
            let data: String = c.arg("data")?;
            upgrade.upload_chunk(upload_id, data).await
        }
    });
    let up = upgrade.clone();
    dispatcher.add("host_upgrade_apply", TrustClass::Always, move |c| {
        let upgrade = up.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let upload_id: u64 = c.arg("uploadId")?;
            upgrade.upload_apply(upload_id).await
        }
    });
    let up = upgrade.clone();
    dispatcher.add("host_upgrade_cancel", TrustClass::Always, move |c| {
        let upgrade = up.clone();
        async move {
            if ide_pair::scope_of(&c.window).is_some() {
                return Err(denied());
            }
            let upload_id: u64 = c.arg("uploadId")?;
            upgrade.upload_cancel(upload_id);
            Ok(())
        }
    });
    let listing = recent.clone();
    dispatcher.add("recent_projects", TrustClass::Always, move |_| {
        let recent = listing.clone();
        async move {
            tokio::task::spawn_blocking(move || recent.list_live()).await.map_err(|e| IdeError::internal(e.to_string()))
        }
    });
    let menu = recent.clone();
    dispatcher.add("menu_model", TrustClass::Always, move |_| {
        let recent = menu.clone();
        async move { Ok(ide_host::menu::served_model(&recent.list(), &[])) }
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

struct CliPeerHandler;

impl ide_jsonrpc::Handler for CliPeerHandler {
    fn on_notification(&self, _: &str, _: serde_json::Value) {}
    fn on_request(&self, method: &str, _: serde_json::Value) -> Result<serde_json::Value, (i64, String)> {
        Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, format!("cli does not handle {method}")))
    }
}

async fn connect_daemon_rpc(stream: ide_host::daemon::Stream, client: &str) -> Result<ide_jsonrpc::Peer, String> {
    stream.set_nonblocking(true).map_err(|e| e.to_string())?;
    let stream = ide_host::daemon::AsyncStream::from_std(stream).map_err(|e| e.to_string())?;
    let (r, w) = stream.into_split();
    let peer = ide_jsonrpc::Peer::connect(r, w, Arc::new(CliPeerHandler));
    let _: serde_json::Value = peer
        .request(
            "initialize",
            serde_json::json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": client }),
            None,
        )
        .await
        .map_err(|e| format!("daemon handshake failed: {e}"))?;
    Ok(peer)
}

async fn run_pair_cli(base: &std::path::Path, args: &[String]) -> i32 {
    let mut timeout_secs: u64 = 300;
    let mut show_qr = true;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--timeout" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<u64>() {
                    timeout_secs = v.clamp(30, 900);
                }
                i += 2;
            }
            "--no-qr" => {
                show_qr = false;
                i += 1;
            }
            _ => i += 1,
        }
    }
    let stream = match ide_host::daemon::connect_or_spawn_host(base, false) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: {e}");
            return 1;
        }
    };
    let peer = match connect_daemon_rpc(stream, "cli-pair").await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("error: {e}");
            return 1;
        }
    };
    let ticket: ide_host::phones::HostPairingTicket = match peer
        .request(
            "invoke",
            serde_json::json!({ "window": "cli", "cmd": "pair_start", "args": { "timeoutSecs": timeout_secs } }),
            None,
        )
        .await
    {
        Ok(t) => t,
        Err(e) => {
            eprintln!("error starting pairing: {e}");
            return 1;
        }
    };

    println!("Host:        {}", ticket.host);
    println!("Endpoint ID: {}", ticket.endpoint_id);
    println!("Expires in:  {}s (one-time code)\n", ticket.expires_in_secs);
    if show_qr && let Some(qr) = ide_host::phones::render_terminal_qr(&ticket.ticket) {
        println!("{qr}");
    }
    println!("Pairing code (paste in OpenIDEA Desktop › Remote Development › P2P, or scan on Mobile):\n");
    println!("{}\n", ticket.ticket);
    println!(
        "Note: paired desktops receive IDE access and TCP port forwarding to any host:port reachable from this machine (like SSH)."
    );
    println!("Waiting for a device to pair (Ctrl+C to cancel)...");

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(ticket.expires_in_secs);
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                let _ = peer
                    .request::<_, serde_json::Value>(
                        "invoke",
                        serde_json::json!({ "window": "cli", "cmd": "pair_cancel", "args": {} }),
                        None,
                    )
                    .await;
                println!("\nPairing cancelled.");
                peer.kill();
                return 130;
            }
            _ = tick.tick() => {
                let result = peer.request::<_, Option<ide_pair::Device>>("invoke", serde_json::json!({
                    "window": "cli", "cmd": "pair_result", "args": { "requestId": ticket.request_id }
                }), None).await;
                let current = match result {
                    Ok(device) => device,
                    Err(error) => {
                        eprintln!("error waiting for pairing: {error:?}");
                        return 1;
                    }
                };
                if let Some(new_dev) = current {
                    println!("Paired '{}' ({:?}, id: {}).", new_dev.name, new_dev.role, new_dev.id);
                    peer.kill();
                    return 0;
                }
                if tokio::time::Instant::now() >= deadline {
                    println!("Pairing code expired.");
                    peer.kill();
                    return 1;
                }
            }
        }
    }
}

async fn run_devices_cli(base: &std::path::Path, args: &[String]) -> i32 {
    let sub = args.first().map(String::as_str).unwrap_or("list");
    let devices_file = base.join("config").join("mobile-devices.json");
    match sub {
        "list" => {
            let list: Vec<ide_host::phones::PairedPeerInfo> = match ide_host::daemon::connect_existing_host(base) {
                Ok(Some(stream)) => match connect_daemon_rpc(stream, "cli-devices").await {
                    Ok(peer) => {
                        let out = peer
                            .request(
                                "invoke",
                                serde_json::json!({ "window": "cli", "cmd": "pair_devices", "args": {} }),
                                None,
                            )
                            .await
                            .unwrap_or_default();
                        peer.kill();
                        out
                    }
                    Err(_) => Vec::new(),
                },
                _ => ide_pair::DeviceStore::load(&devices_file)
                    .list()
                    .into_iter()
                    .map(|d| ide_host::phones::PairedPeerInfo {
                        id: d.id,
                        name: d.name,
                        role: d.role,
                        paired_at: d.paired_at,
                        online: false,
                    })
                    .collect(),
            };
            if list.is_empty() {
                println!("No paired P2P devices.");
            } else {
                for d in list {
                    let status = if d.online { "online" } else { "offline" };
                    println!("{}\t{:?}\t{}\t{}", d.id, d.role, status, d.name);
                }
            }
            0
        }
        "revoke" => {
            let Some(id) = args.get(1).filter(|s| !s.is_empty()) else {
                eprintln!("usage: openidea-server devices revoke <device-id>");
                return 2;
            };
            let removed = match ide_host::daemon::connect_existing_host(base) {
                Ok(Some(stream)) => match connect_daemon_rpc(stream, "cli-devices").await {
                    Ok(peer) => {
                        let res: Result<bool, _> = peer
                            .request(
                                "invoke",
                                serde_json::json!({ "window": "cli", "cmd": "phone_revoke", "args": { "device": id } }),
                                None,
                            )
                            .await;
                        peer.kill();
                        match res {
                            Ok(removed) => removed,
                            Err(e) => {
                                eprintln!("error: live daemon failed to revoke device {id}: {e}");
                                return 1;
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("error: cannot communicate with running daemon to revoke device {id}: {e}");
                        return 1;
                    }
                },
                Ok(None) => match ide_pair::DeviceStore::load(&devices_file).remove(id) {
                    Ok(removed) => removed,
                    Err(e) => {
                        eprintln!("error: failed to update paired device store: {e}");
                        return 1;
                    }
                },
                Err(e) => {
                    eprintln!("error: cannot reach running openidea-server daemon to revoke device {id}: {e}");
                    return 1;
                }
            };
            if removed {
                println!("Revoked device {id}.");
                0
            } else {
                eprintln!("Device {id} not found.");
                1
            }
        }
        _ => {
            eprintln!("usage: openidea-server devices [list | revoke <device-id>]");
            2
        }
    }
}

fn start_mcp(host: &Arc<Host>, base: &std::path::Path) {
    host.mcp.set_stdio_link(base.join("bin").join("openidea-server"));
    host.mcp_background.serve_none();
    host.claude_ide.enable(host);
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
            let report = remote.sync(c.arg("languages")?, c.arg::<Option<_>>("servers")?.unwrap_or_default());
            c.host.plugin_languages_changed();
            // The desktop that keeps the proxy password answers only once its window is open.
            let host = c.host.clone();
            ide_host::ops::blocking(move || {
                host.apply_proxy();
                Ok(())
            })
            .await?;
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
        assert_eq!(parsed.config.port, 8080);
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
    fn web_allowed_hosts_can_be_repeated_or_listed() {
        let tmp = tempfile::tempdir().unwrap();
        let parse = |list: &[&str]| parse_web_args(&args(list), tmp.path());
        let parsed =
            parse(&["--web", "--no-auth", "--allowed-host", "ide.example.com,box", "--allowed-host=Proxy:443"])
                .unwrap();
        assert_eq!(parsed.config.allowed_hosts, ["ide.example.com", "box", "proxy"]);
        assert!(parse(&["--web", "--allowed-host", "https://ide.example.com"]).is_err());
        assert!(parse(&["--web", "--allowed-host"]).is_err());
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
