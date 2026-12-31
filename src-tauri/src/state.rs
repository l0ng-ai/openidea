use crate::events::TauriSink;
use ide_core::{EventSink, IdeEvent, IdeResult, SharedSink};
use ide_host::OpenedProject;
use ide_host::coalesce::coalescing_sink;
use ide_language::{LanguageRegistry, Syntax};
use ide_workspace::RecentProjects;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};

pub use ide_host::{Host, Project};

/// Process-wide state shared by all windows: the backend [`Host`] (reachable
/// through `Deref`) plus what only the desktop shell has.
pub struct AppState {
    pub app: AppHandle,
    pub host: Arc<Host>,
    pub startup: Startup,
    pub updates: crate::updates::Updates,
    /// The OpenIDEA account (`None`: this build has no account service).
    pub account: Option<Arc<ide_account::Account>>,
    pub recent: RecentProjects,
    /// Plugins (`ide_host::plugins`), shared by all windows.
    pub plugins: Arc<ide_host::plugins::PluginHost>,
    /// Credential prompts of `ssh` / `git` child processes (`None` if it failed to start).
    pub askpass: Option<ide_ssh::askpass::AskpassServer>,
    /// Remote development connections, by window label.
    pub remote_dev: crate::remote_dev::Connections,
    /// Passwords saved in remote windows of hosts without a credential store.
    pub host_secrets: ide_host::client_secrets::HostSecrets,
    pub new_project_hosts: crate::remote_dev::NewProjectHosts,
    pub typed_folders: ide_ssh::folders::TypedFolders,
    /// Paired remote hosts reachable over iroh P2P.
    pub iroh: Arc<crate::remote_iroh::RemoteIroh>,
    /// Phones paired with this desktop, and their connections.
    pub mobile: Arc<crate::mobile::Mobile>,
    /// Built-in loopback HTTP `/api/file/<path>:<line>` server.
    pub built_in_server: crate::built_in_server::BuiltInServer,
    /// The embedded web IDE server (`Settings › Tools › Web Server`).
    pub web_server: crate::web_server::DesktopWebServer,
    /// Listeners for sign-ins in the web browser.
    pub oauth_callbacks: crate::commands::oauth::OauthCallbacks,
    /// Broadcasts to every window.
    pub sink: SharedSink,
}

impl std::ops::Deref for AppState {
    type Target = Host;
    fn deref(&self) -> &Host {
        &self.host
    }
}

/// Start-up timings (`app_metrics`).
#[derive(Debug)]
pub struct Startup {
    /// Process start → `main` (exec, code-signature scan, dynamic loading).
    pub process_to_main: Option<Duration>,
    /// Process start → `AppState::new` (Tauri / WebView boot before our code).
    pub process_to_setup: Option<Duration>,
    /// Time spent in `AppState::new`.
    pub setup: Duration,
    /// Process start → first IPC call that reached [`AppState::note_ipc`].
    pub first_ipc: OnceLock<Duration>,
}

impl AppState {
    pub fn new(app: AppHandle, local_data_dir: std::path::PathBuf) -> Result<Self, Box<dyn std::error::Error>> {
        ide_workspace::process::mark_start();
        let process_to_main = ide_workspace::process::before_main();
        let process_to_setup = ide_workspace::process::process_age();
        let started = std::time::Instant::now();
        // Grammar set-up is not needed for the first paint: build it off the main thread.
        let syntax: Arc<OnceLock<Arc<Syntax>>> = Arc::default();
        {
            let syntax = syntax.clone();
            std::thread::Builder::new().name("openidea-syntax-init".into()).spawn(move || {
                syntax.get_or_init(|| Arc::new(Syntax::new()));
            })?;
        }
        // `OPENIDEA_CONFIG_DIR` / `OPENIDEA_DATA_DIR` move these; an unusable value fails the start.
        let config_dir = ide_host::data_dirs::config_dir(&app.config().identifier)?;
        let data_dir = ide_host::data_dirs::data_dir(&app.config().identifier)?;
        std::fs::create_dir_all(&config_dir)?;
        std::fs::create_dir_all(&data_dir)?;
        if let Err(error) = std::fs::create_dir_all(&local_data_dir) {
            tracing::warn!(?local_data_dir, %error, "cannot create local data directory");
        }
        tracing::info!(?data_dir, ?local_data_dir, "application data directories");
        // Saved git HTTPS credentials (askpass answers them silently).
        ide_ssh::git_creds::init(data_dir.join("git-credentials.json"));
        // A newly chosen local-data directory from Settings › System Settings ›
        // Caches: the previous tree moves first, so a pending invalidation still
        // wipes what was just moved.
        let identifier = app.config().identifier.clone();
        // Windows: the WebView2 profile follows the local data directory too, and must be in
        // place before the first window opens (the scheduled move below runs before them too).
        #[cfg(windows)]
        ide_host::data_dirs::adopt_webview_profile(&identifier, &local_data_dir);
        ide_host::data_dirs::apply_custom_migration(&identifier, &local_data_dir);
        // File › Invalidate Caches… requested at the last run.
        let removed = ide_workspace::caches::apply_pending(&data_dir, &local_data_dir);
        if !removed.is_empty() {
            tracing::info!("invalidated caches: {removed:?}");
        }
        ide_host::data_dirs::migrate(&data_dir, &local_data_dir);
        if let Err(error) = ide_workspace::settings::initialize_global_locale(&config_dir, system_ui_language) {
            tracing::warn!(%error, "cannot initialize the UI language");
        }
        let runtime = tauri::async_runtime::handle().inner().clone();
        let tray_refresh = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let global_sink = with_tray_sync(
            app.clone(),
            coalescing_sink(Arc::new(TauriSink { app: app.clone(), window: None }), runtime.clone()),
            tray_refresh.clone(),
        );
        let languages = Arc::new(LanguageRegistry::load(Some(&config_dir.join("languages")))?);
        let sink_app = app.clone();
        let sink_runtime = runtime.clone();
        let mobile = Arc::new(crate::mobile::Mobile::new(&config_dir, &data_dir));
        let sink_mobile = mobile.clone();
        let host = Host::new(ide_host::HostConfig {
            config_dir: config_dir.clone(),
            data_dir: data_dir.clone(),
            local_data_dir,
            languages: languages.clone(),
            syntax,
            sink_for: Box::new(move |window| {
                if let Some(sink) = sink_mobile.sink(window) {
                    return sink;
                }
                with_tray_sync(
                    sink_app.clone(),
                    coalescing_sink(
                        Arc::new(TauriSink { app: sink_app.clone(), window: Some(window.to_owned()) }),
                        sink_runtime.clone(),
                    ),
                    tray_refresh.clone(),
                )
            }),
            owner: Self::owner_window,
            runtime,
            project_environment: false,
        })
        .with_local_desktop()
        .with_local_database_tunnels()
        .with_subversion(true)
        .with_vcs_provider(ide_host::ops::vcs::p4::provider())
        .with_global_sink(global_sink.clone())
        .shared();
        let announce = global_sink.clone();
        host.set_background_projects_observer(Arc::new(move || announce.emit(IdeEvent::McpBackgroundProjectsChanged)));
        host.start_background_sweeper();
        host.automations.start(&host);
        let askpass = start_askpass(&app);
        if let Some(server) = &askpass {
            // An encrypted SSH key's passphrase is asked for in the same dialog as `ssh`'s.
            host.ssh.set_auth_prompt(server.prompter());
        }
        let iroh = Arc::new(crate::remote_iroh::RemoteIroh::new(&config_dir, &data_dir));
        let iroh_fs = iroh.clone();
        host.remote.set_iroh_fs(Arc::new(move |host_id: &str| {
            let iroh = iroh_fs.clone();
            let host_id = host_id.to_owned();
            Box::pin(async move { iroh.open_fs(&host_id).await })
        }));
        Ok(Self {
            recent: RecentProjects::load(&config_dir),
            updates: Default::default(),
            account: ide_account::service_url()
                .map(|url| Arc::new(ide_account::Account::new(url, data_dir.join("account.json")))),
            askpass,
            sink: global_sink,
            plugins: crate::commands::plugin::create_host(&app, &data_dir, &host)?,
            remote_dev: crate::remote_dev::Connections::default(),
            host_secrets: ide_host::client_secrets::HostSecrets::new(&data_dir),
            new_project_hosts: Default::default(),
            typed_folders: Default::default(),
            iroh,
            mobile,
            built_in_server: crate::built_in_server::BuiltInServer::default(),
            web_server: crate::web_server::DesktopWebServer::default(),
            oauth_callbacks: Default::default(),
            host,
            startup: Startup {
                process_to_main,
                process_to_setup,
                setup: started.elapsed(),
                first_ipc: OnceLock::new(),
            },
            app,
        })
    }

    /// Records the first IPC call for the start-up metric.
    pub fn note_ipc(&self) {
        self.startup.first_ipc.get_or_init(|| {
            let age = ide_workspace::process::process_age().unwrap_or_else(ide_workspace::process::uptime);
            let ms = |d: Option<Duration>| d.map_or(f64::NAN, |d| d.as_secs_f64() * 1000.0);
            tracing::info!(
                "startup: first IPC {:.0} ms after process start (main {:.0} ms, setup at {:.0} ms, took {:.1} ms)",
                age.as_secs_f64() * 1000.0,
                ms(self.startup.process_to_main),
                ms(self.startup.process_to_setup),
                self.startup.setup.as_secs_f64() * 1000.0
            );
            age
        });
    }

    /// The window that owns what `window` starts: a settings window's parent, else `window`.
    pub fn owner_window(window: &str) -> &str {
        crate::windows::auxiliary_parent(window).unwrap_or(window)
    }

    /// Opens `root` in `window` and records it in the recent projects.
    pub fn open_project(&self, window: &str, root: &Path) -> IdeResult<OpenedProject> {
        let opened = self.host.open_project_with_untitled(window, root)?;
        if let Err(error) = self.record_project(&opened.project) {
            tracing::warn!(%error, "cannot record the opened project in recent projects");
        }
        // Drop the remote connection only once the local project is actually open.
        // A failed open leaves the window on the host it is still routing to.
        self.remote_dev.disconnect(window);
        self.mobile.projects_changed();
        Ok(opened)
    }

    /// Applies Settings › General › Project › recent projects limit (0 = the default cap),
    /// trimming the stored list when the cap went down.
    pub fn sync_recent_limit(&self) -> IdeResult<()> {
        let limit = self.host.global_settings.effective().general.recent_projects_limit;
        self.recent.set_max(if limit == 0 { ide_workspace::recent::MAX_RECENT_PROJECTS } else { limit as usize })
    }

    pub fn record_project(&self, project: &Project) -> IdeResult<()> {
        self.sync_recent_limit()?;
        ide_host::ops::project::record_recent(&self.recent, project)?;
        crate::jump_list::refresh(&self.app, self.recent.list());
        Ok(())
    }

    /// Opens `window` in LightEdit, optionally with a loose file.
    pub fn open_light(&self, window: &str, file: Option<&Path>) -> IdeResult<OpenedProject> {
        let opened = self.host.open_light_with_untitled(window, file)?;
        self.remote_dev.disconnect(window);
        self.mobile.projects_changed();
        Ok(opened)
    }

    /// Called on the event-loop thread (window destruction, the `close_project`
    /// command), so it must not wait for the project's workers to shut down.
    pub fn close_project(&self, window: &str) {
        self.close_project_with(window, ide_agent::AgentShutdownReason::WindowClose);
    }

    pub fn close_project_with(&self, window: &str, reason: ide_agent::AgentShutdownReason) {
        crate::system_notifications::clear_window(window);
        self.remote_dev.disconnect(window);
        self.host.close_project_detached_with(window, reason);
        self.mobile.projects_changed();
    }
}

/// Emits through `sink`, then refreshes the tray when automations changed: a run that
/// ends in the background flips `keep_alive` with no window event to sync the icon. The
/// refresh runs on a blocking thread, never inside the emit (the emitter may hold locks
/// the refresh takes), and one refresh covers a burst of events.
fn with_tray_sync(app: AppHandle, sink: SharedSink, pending: Arc<std::sync::atomic::AtomicBool>) -> SharedSink {
    Arc::new(move |event| {
        let automations_changed = matches!(event, IdeEvent::AutomationsChanged);
        sink.emit(event);
        if automations_changed && !pending.swap(true, std::sync::atomic::Ordering::SeqCst) {
            let (app, pending) = (app.clone(), pending.clone());
            tauri::async_runtime::spawn_blocking(move || {
                pending.store(false, std::sync::atomic::Ordering::SeqCst);
                refresh_background(&app);
            });
        }
    })
}

/// Recomputes whether the app runs on without windows, as the last window's close does in
/// `lib.rs`, and shows or hides the tray to match.
fn refresh_background(app: &AppHandle) {
    if let (Some(state), Some(windows)) = (app.try_state::<AppState>(), app.try_state::<crate::windows::WindowsState>())
    {
        let keep = !crate::windows::project_window_labels(app).is_empty()
            || state.host.automations.keeps_local_host_alive(&state.host)
            || state.web_server.is_running()
            || (cfg!(target_os = "macos") && state.host.global_settings.effective().general.close_without_welcome);
        if !keep {
            windows.keep_alive.store(false, std::sync::atomic::Ordering::SeqCst);
        }
    }
    crate::tray::sync(app);
}

/// The OS's preferred UI language as a BCP 47 / POSIX locale tag.
#[cfg(windows)]
fn system_ui_language() -> Option<String> {
    use windows_sys::Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};

    let mut count = 0;
    let mut length = 0;
    if unsafe { GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, std::ptr::null_mut(), &mut length) } == 0
        || length == 0
    {
        return None;
    }
    let mut languages = vec![0; length as usize];
    if unsafe { GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, languages.as_mut_ptr(), &mut length) } == 0 {
        return None;
    }
    String::from_utf16(languages.split(|&unit| unit == 0).next()?).ok()
}

#[cfg(target_os = "macos")]
fn system_ui_language() -> Option<String> {
    objc2_foundation::NSLocale::preferredLanguages().firstObject().map(|language| language.to_string())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn system_ui_language() -> Option<String> {
    ["LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .filter_map(|key| std::env::var(key).ok())
        .find(|value| !value.is_empty())
}

/// The window that shows a credential prompt asked while `focused` has focus. Settings (Test
/// Connection asks for a key's passphrase) and the Clone and New Project windows show it
/// themselves: they stay above their project window, which would hide the prompt. Other
/// auxiliary windows hand it to their project window.
fn askpass_window(focused: &str) -> String {
    use crate::windows::AuxKind;
    match crate::windows::auxiliary(focused) {
        Some((AuxKind::Settings | AuxKind::Clone | AuxKind::NewProject, _)) => focused.to_owned(),
        _ => AppState::owner_window(focused).to_owned(),
    }
}

/// Serves askpass prompts to the focused window and routes `git`'s prompts there.
fn start_askpass(app: &AppHandle) -> Option<ide_ssh::askpass::AskpassServer> {
    let exe = std::env::current_exe().ok()?;
    let handle = app.clone();
    let on_prompt = Arc::new(move |p: ide_ssh::askpass::AskpassPrompt| {
        let window = crate::windows::target_window(&handle).map(|w| askpass_window(w.label()));
        TauriSink { app: handle.clone(), window }.emit(IdeEvent::Askpass {
            id: p.id,
            prompt: p.prompt,
            kind: p.kind,
            remember: p.remember,
        });
    });
    match ide_ssh::askpass::AskpassServer::start(exe, on_prompt) {
        Ok(server) => {
            ide_vcs::set_git_command_observer(
                ide_ssh::askpass::COMMAND_ENV,
                Arc::new(|id, success, stderr| {
                    if let Some(store) = ide_ssh::git_creds::get() {
                        store.command_finished(id, success, stderr);
                    }
                }),
            );
            ide_vcs::set_askpass_env(server.env());
            Some(server)
        }
        Err(e) => {
            tracing::warn!("askpass unavailable: {}", e.message);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn credential_prompts_show_in_settings_and_get_from_vcs_windows() {
        assert_eq!(super::askpass_window("main"), "main");
        assert_eq!(super::askpass_window("settings-main"), "settings-main");
        assert_eq!(super::askpass_window("clone-project-2"), "clone-project-2");
        assert_eq!(super::askpass_window("new-project-main"), "new-project-main");
    }
}
