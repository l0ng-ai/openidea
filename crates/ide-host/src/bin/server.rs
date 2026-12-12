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
use std::path::PathBuf;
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
  --port <port>           Listen port (default: $OPENIDEA_PORT or 8080)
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

fn parse_web_args(args: &[String]) -> Result<ParsedWebArgs, String> {
    let mut host = std::env::var("OPENIDEA_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let mut port: u16 = match std::env::var("OPENIDEA_PORT") {
        Ok(raw) if !raw.trim().is_empty() => {
            raw.trim().parse::<u16>().map_err(|_| format!("invalid OPENIDEA_PORT value: {raw}"))?
        }
        _ => 8080,
    };
    let mut base_path = std::env::var("OPENIDEA_BASE_PATH").ok().filter(|s| !s.trim().is_empty());
    let mut web_dir = web_server::default_web_dir();
    let mut project = std::env::var_os("OPENIDEA_WORKSPACE_DIR")
        .or_else(|| std::env::var_os("OPENIDEA_PROJECT"))
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let mut trust_project = true;
    let mut no_auth = env_truthy("OPENIDEA_WEB_NO_AUTH");
    let mut auth_token = std::env::var("OPENIDEA_WEB_TOKEN").ok().filter(|s| !s.trim().is_empty());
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
            host = next_val(&mut i, "--host")?;
        } else if let Some(v) = arg.strip_prefix("--host=") {
            host = v.to_owned();
        } else if arg == "--port" || arg == "-p" {
            let v = next_val(&mut i, arg)?;
            port = v.parse::<u16>().map_err(|_| format!("invalid port: {v}"))?;
        } else if let Some(v) = arg.strip_prefix("--port=") {
            port = v.parse::<u16>().map_err(|_| format!("invalid port: {v}"))?;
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

    if no_auth {
        auth_token = None;
    } else if auth_token.is_none() || auth_token.as_deref() == Some("auto") {
        auth_token = Some(web_server::generate_token());
    }

    Ok(ParsedWebArgs {
        config: WebServerConfig { host, port, base_path, web_dir, project, trust_project, auth_token },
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
    let listen = args.iter().position(|a| a == "--listen").and_then(|i| args.get(i + 1)).map(|s| s.to_string());

    if args.iter().any(|a| a == "--web") {
        let parsed = match parse_web_args(&args) {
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

    if let Some(addr) = listen {
        // TCP gives the socket's client the whole host API — files, processes,
        // terminals. The per-launch secret (`OPENIDEA_LISTEN_SECRET` or the one
        // generated and printed to stderr) is the only thing between a connecting
        // client and remote code execution, so non-loopback binds need a warning.
        let parsed = addr.parse::<std::net::SocketAddr>().ok().or_else(|| {
            addr.rsplit_once(':').and_then(|(host, port)| {
                let ip: std::net::IpAddr = host.parse().ok()?;
                Some(std::net::SocketAddr::new(ip, port.parse().ok()?))
            })
        });
        match parsed {
            Some(a) if a.ip().is_loopback() => {}
            Some(a) => eprintln!(
                "warning: --listen {a} accepts connections from other machines; \
                 keep it behind an authenticated tunnel (SSH) — the protocol is plaintext"
            ),
            None => eprintln!("warning: cannot tell whether --listen {addr} is loopback; plaintext protocol"),
        }
        init_tracing();
        init_process_env(&base);
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
        let code = runtime.block_on(run_listen(base, addr));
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

/// The per-launch secret a TCP client must send in `initialize` before any other
/// request: `OPENIDEA_LISTEN_SECRET` when the launcher chose one, else a random
/// token printed to stderr (the launcher's channel back).
fn listen_secret() -> String {
    if let Ok(secret) = std::env::var("OPENIDEA_LISTEN_SECRET")
        && !secret.is_empty()
    {
        return secret;
    }
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("system randomness");
    let secret = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
    eprintln!("OPENIDEA_LISTEN_SECRET={secret}");
    secret
}

async fn run_listen(base: PathBuf, addr: String) -> i32 {
    let secret = listen_secret();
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
    let plugin_languages = RemotePluginLanguages::new(Some(&data_dir));
    languages.attach_plugins(plugin_languages.store().clone());
    // Every accepted connection gets its own `Peer`; events from all windows
    // broadcast to every connected client.
    let peers: Arc<parking_lot::Mutex<Vec<ide_jsonrpc::Peer>>> = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let sink_peers = peers.clone();
    let plugins_data = data_dir.clone();
    let host = Arc::new(Host::new(HostConfig {
        config_dir,
        local_data_dir: data_dir.clone(),
        data_dir,
        languages,
        syntax: Arc::default(),
        sink_for: Box::new(move |window| {
            let peers = sink_peers.clone();
            let window = window.to_owned();
            Arc::new(BroadcastSink { peers, window }) as ide_core::SharedSink
        }),
        owner: |w| w,
        runtime: tokio::runtime::Handle::current(),
        project_environment: true,
    }));
    let plugins = match RemotePlugins::start(&plugins_data, &host, Arc::new(OnceLock::new())) {
        Ok(p) => Some(p),
        Err(e) => {
            tracing::warn!("plugins are unavailable: {e}");
            None
        }
    };
    if let Some(root) = std::env::var_os(ide_host::trust::TRUSTED_ROOT_ENV)
        && let Err(e) = host.trust.inherit(std::path::Path::new(&root))
    {
        tracing::warn!("cannot trust {}: {e}", root.to_string_lossy());
    }
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("cannot listen on {addr}: {e}");
            return 1;
        }
    };
    let bound = listener.local_addr().map(|a| a.to_string()).unwrap_or_else(|_| addr.clone());
    tracing::info!("openidea-server {} listening on {bound}", env!("CARGO_PKG_VERSION"));
    let mut dispatcher = Dispatcher::standard();
    if let Some(plugins) = &plugins {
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
    loop {
        let (stream, client_addr) = match listener.accept().await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!("accept: {e}");
                continue;
            }
        };
        tracing::info!("client connected from {client_addr}");
        let host = host.clone();
        let dispatcher = dispatcher.clone();
        let peers = peers.clone();
        let secret = secret.clone();
        tokio::spawn(async move {
            let (reader, writer) = tokio::io::split(stream);
            let peer = Arc::new(OnceLock::new());
            let p = rpc::serve_listen(host, dispatcher, peer.clone(), reader, writer, secret).await;
            peers.lock().push(p.clone());
            p.closed().await;
            peers.lock().retain(|other| !std::ptr::eq(other, &p));
            tracing::info!("client {client_addr} disconnected");
        });
    }
}

/// Broadcasts window events to every connected client.
struct BroadcastSink {
    peers: Arc<parking_lot::Mutex<Vec<ide_jsonrpc::Peer>>>,
    window: String,
}

impl ide_core::EventSink for BroadcastSink {
    fn emit(&self, event: ide_core::IdeEvent) {
        let msg = rpc::EventMessage { window: Some(self.window.clone()), event };
        let peers = self.peers.lock();
        for peer in peers.iter() {
            let _ = peer.notify("event", msg.clone());
        }
    }
}
