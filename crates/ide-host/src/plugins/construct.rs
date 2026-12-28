//! Construction of [`PluginHost`]: the wiring sequence and the lifecycle
//! thread every shell runs, parameterised by [`PluginHostConfig`]. The desktop
//! adapter (`src-tauri/src/commands/plugin.rs::create_host`) and the GPUI shell
//! pass their own sink, secret store and workspace impls and get the same
//! start-up behaviour (sequence moved verbatim from that adapter).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ide_plugin::Limits;

use super::{PluginEventSink, PluginHost, PluginWorkspace, SecretStore};
use crate::IdeResult;

/// Timing of the lifecycle thread [`construct`] spawns; the defaults are the
/// adapter's constants before this move (`src-tauri/src/commands/plugin.rs`,
/// `EVENT_FLUSH`, `TICKS_PER_SUPERVISION`, `MARKET_REFRESH`,
/// `STARTUP_FINISHED_DELAY`).
#[derive(Clone, Debug)]
pub struct PluginHostTiming {
    /// `on-startup-finished` fires this long after the installed plugins loaded.
    pub startup_delay: Duration,
    /// Maximum wait between event flushes. Notifications can wake the pump early.
    /// Supervision uses the wall-clock interval `event_flush * supervision_every`.
    pub event_flush: Duration,
    pub supervision_every: u32,
    /// How often the marketplace index is read again (revocations).
    pub market_refresh: Duration,
}

impl Default for PluginHostTiming {
    fn default() -> Self {
        Self {
            startup_delay: Duration::from_millis(1500),
            event_flush: Duration::from_millis(250),
            supervision_every: 20,
            market_refresh: Duration::from_secs(24 * 60 * 60),
        }
    }
}

/// One field per seam the host wires (trait objects) plus the optional project
/// host driving the language/run/java-agent hooks.
pub struct PluginHostConfig {
    pub plugins_dir: PathBuf,
    pub sink: Arc<dyn PluginEventSink>,
    /// Set by the adapter to `HostWorkspace` (the trait impl over [`crate::Host`]).
    pub workspace: Option<Arc<dyn PluginWorkspace>>,
    /// `None` → the `FileSecretStore` default `PluginHost::new` already installs.
    pub secret_store: Option<Arc<dyn SecretStore>>,
    /// `true` → `use_credential_store` (Secret Service / Windows Credential
    /// Manager) instead of a passed store.
    pub use_credential_store: bool,
    /// The official index listed until the user picks another one.
    pub default_market_url: Option<String>,
    pub downloads: Option<ide_core::settings::ToolDownloadSettings>,
    /// Whether project plugins may load (project trust).
    pub project_policy: Option<super::ProjectPolicy>,
    /// When set: `set_plugin_host`, `attach_plugins` and the external
    /// syntax/run/java-agent hooks are wired to this host.
    pub host_wiring: Option<Arc<crate::Host>>,
    pub limits: Limits,
    pub timing: PluginHostTiming,
}

impl PluginHostConfig {
    /// Test shorthand: the shared defaults.
    #[cfg(test)]
    pub(super) fn with_defaults(plugins_dir: PathBuf, sink: Arc<dyn PluginEventSink>) -> Self {
        Self {
            plugins_dir,
            sink,
            workspace: None,
            secret_store: None,
            use_credential_store: false,
            default_market_url: None,
            downloads: None,
            project_policy: None,
            host_wiring: None,
            limits: Limits::default(),
            timing: PluginHostTiming::default(),
        }
    }
}

/// Builds the host, runs the wiring sequence and spawns the lifecycle thread
/// (`plugin-load` → `startup_finished` → flush/tick/market loop).
pub fn construct(config: PluginHostConfig) -> IdeResult<Arc<PluginHost>> {
    let PluginHostConfig {
        plugins_dir,
        sink,
        workspace,
        secret_store,
        use_credential_store,
        default_market_url,
        downloads,
        project_policy,
        host_wiring,
        limits,
        timing,
    } = config;
    let host = Arc::new(PluginHost::new(plugins_dir, sink, limits)?);
    if let Some(project_host) = &host_wiring {
        project_host.set_plugin_host(&host);
        // Plugin languages join detection, LSP and DAP of every project (forks
        // share the store), and the syntax of the ones without a built-in
        // grammar comes from their plugin.
        project_host.languages.attach_plugins(host.language_store().clone());
        ide_language::set_external_syntax(Some(host.syntax_provider()));
        ide_run::set_external_detection(Some(host.run_detection()));
        // Java agents load only on this machine: `openidea-server` installs no source.
        ide_run::java_agent::set_java_agent_source(Some(host.java_agents()));
    }
    host.connect_plugins();
    host.set_workspace(workspace);
    if let Some(url) = default_market_url {
        host.set_default_market_url(Some(url));
    }
    if let Some(downloads) = downloads {
        host.set_downloads(downloads);
    }
    if use_credential_store {
        host.use_credential_store();
    } else if let Some(store) = secret_store {
        host.set_secret_store(store);
    }
    super::set_editor_providers(Some(&host));
    host.set_project_policy(project_policy.unwrap_or_else(|| Arc::new(|_| false)));
    let project_host = host_wiring.as_ref().map(Arc::downgrade);
    let requests_blocked =
        move || project_host.as_ref().and_then(|h| h.upgrade()).is_some_and(|h| h.background_requests_blocked());
    let loader = Arc::downgrade(&host);
    let PluginHostTiming { startup_delay, event_flush, supervision_every, market_refresh } = timing;
    std::thread::Builder::new().name("plugin-load".into()).spawn(move || {
        let Some(host) = loader.upgrade() else { return };
        host.load_all();
        drop(host);
        std::thread::sleep(startup_delay);
        let Some(host) = loader.upgrade() else { return };
        host.startup_finished();
        host.warm_component_cache();
        let wake = host.event_wake();
        drop(host);
        // Event delivery; supervision (crash reports, idle reclaim, `on-schedule`);
        // the daily marketplace check (revocations).
        let mut market_due = Instant::now() + market_refresh.min(Duration::from_secs(60));
        let supervision_period = event_flush * supervision_every;
        let mut tick_due = Instant::now() + supervision_period;
        loop {
            wake.wait(event_flush.min(tick_due.saturating_duration_since(Instant::now())));
            let Some(host) = loader.upgrade() else { return };
            host.flush_events();
            if Instant::now() >= tick_due {
                tick_due = Instant::now() + supervision_period;
                host.tick();
            }
            if Instant::now() >= market_due && !requests_blocked() {
                market_due = Instant::now() + market_refresh;
                // A slow index fetch must not stall the editor event pump.
                if host.market_url().is_some() {
                    std::thread::spawn(move || {
                        if let Err(e) = host.refresh_market() {
                            tracing::info!("plugin marketplace: {e}");
                        }
                    });
                }
            }
        }
    })?;
    super::run_metrics::spawn_run_metrics_worker(&host)?;
    Ok(host)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::time::Duration;

    use super::super::PluginEvent;
    use super::*;

    /// Records change events (`CommandsChanged`, `LanguagesChanged`); shared
    /// out so assertions can read what the host emitted.
    #[derive(Clone, Default)]
    struct RecordingSink(Arc<Mutex<Vec<String>>>);

    impl super::PluginEventSink for RecordingSink {
        fn emit(&self, _client: Option<&str>, event: PluginEvent) {
            if matches!(event, PluginEvent::CommandsChanged | PluginEvent::LanguagesChanged) {
                self.0.lock().unwrap().push(format!("{:?}", event));
            }
        }
    }

    /// The sink is wired before the lifecycle thread spawns, and the thread
    /// ran its first pass: `wait_initial_load` flips only when `load_all`
    /// (mod.rs:639) returns, and an empty dir emits no change events.
    #[test]
    fn construct_runs_lifecycle_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let sink = RecordingSink::default();
        let seen = sink.0.clone();
        let host = construct(PluginHostConfig {
            timing: PluginHostTiming {
                // Keep the test fast.
                event_flush: Duration::from_millis(1),
                startup_delay: Duration::from_millis(1),
                ..PluginHostTiming::default()
            },
            ..PluginHostConfig::with_defaults(dir.path().join("plugins"), Arc::new(sink))
        })
        .unwrap();
        // The wiring sequence completed synchronously (construct returned) and
        // the lifecycle thread ran `load_all`. `load_all` sets the done flag
        // (mod.rs:642) BEFORE its trailing `changed()` (mod.rs:644) emits
        // `CommandsChanged`, so `wait_initial_load` can return while the emit
        // is still in flight: poll the sink, not the flag. With the fast test
        // timing the thread also reaches its first `tick()` inside the poll
        // window (refresh_pins → `LanguagesChanged`, mod.rs:3412-3413), so the
        // assertion is "CommandsChanged arrived"; the recording itself proves
        // the sink was wired before the thread (an unwired host would have
        // panicked).
        assert!(host.wait_initial_load(Duration::from_millis(2000)));
        let deadline = std::time::Instant::now() + Duration::from_millis(2000);
        loop {
            let recorded = seen.lock().unwrap().clone();
            if recorded.iter().any(|e| e.contains("CommandsChanged")) {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "CommandsChanged never reached the sink");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_desktop_input_mode_event_is_delivered_before_the_periodic_flush() {
        let dir = tempfile::tempdir().unwrap();
        let host = construct(PluginHostConfig {
            timing: PluginHostTiming {
                startup_delay: Duration::ZERO,
                // A periodic flush cannot account for delivery within the test deadline.
                event_flush: Duration::from_secs(60),
                ..PluginHostTiming::default()
            },
            ..PluginHostConfig::with_defaults(dir.path().join("plugins"), Arc::new(RecordingSink::default()))
        })
        .unwrap();
        assert!(host.wait_initial_load(Duration::from_secs(5)));
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/api14");
        host.install_from_dir(&fixture, &super::super::Consent::all()).unwrap();
        // Warm the guest outside the deadline; observe the real event handler, never drive the pump ourselves.
        host.run_command("api14", "events", None, Default::default()).unwrap();
        assert_input_delivered(&host);
        let wake = host.event_wake();
        drop(host);
        wake.notify(); // Don't leave the test's lifecycle thread asleep for a minute.
    }

    #[test]
    fn slow_marketplace_does_not_block_input_events() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let host = construct(PluginHostConfig {
            default_market_url: Some(format!("http://{}/index.json", listener.local_addr().unwrap())),
            timing: PluginHostTiming {
                startup_delay: Duration::ZERO,
                event_flush: Duration::from_millis(10),
                market_refresh: Duration::from_secs(1),
                ..PluginHostTiming::default()
            },
            ..PluginHostConfig::with_defaults(dir.path().join("plugins"), Arc::new(RecordingSink::default()))
        })
        .unwrap();
        assert!(host.wait_initial_load(Duration::from_secs(5)));
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/api14");
        host.install_from_dir(&fixture, &super::super::Consent::all()).unwrap();
        host.run_command("api14", "events", None, Default::default()).unwrap();
        // Keep the HTTP request open until the guest receives the input event.
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(listener.accept().unwrap().0);
        });
        let _connection = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_input_delivered(&host);
    }

    fn assert_input_delivered(host: &PluginHost) {
        let received = || host.run_command("api14", "events", None, Default::default()).unwrap();
        host.post_window_events(
            "main",
            vec![ide_plugin::WorkbenchEvent::InputModeChanged(ide_plugin::InputMode {
                path: "/project/example.rs".into(),
                mode: "insert".into(),
                sub: None,
            })],
            None,
        );
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let data = received();
            let events: Vec<serde_json::Value> = serde_json::from_str(data.as_deref().unwrap_or("[]")).unwrap();
            assert!(Instant::now() < deadline, "input event delivery stalled");
            if events.iter().any(|e| e["kind"] == "input-mode-changed") {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// `market_url` is `None` until a default is configured, and the default
    /// reaches the host: the same line the adapter ran.
    #[test]
    fn construct_sets_default_market_url() {
        let dir = tempfile::tempdir().unwrap();
        let host = construct(PluginHostConfig {
            default_market_url: Some(super::super::OFFICIAL_MARKET_INDEX.into()),
            ..PluginHostConfig::with_defaults(
                dir.path().join("plugins"),
                Arc::new(|_: Option<&str>, _: PluginEvent| {}),
            )
        })
        .unwrap();
        assert_eq!(host.market_url().as_deref(), Some(super::super::OFFICIAL_MARKET_INDEX));
    }
}
