//! Language server / debug adapter installer and JDK downloads (`ide-tools`).
use super::{blocking, blocking_value};
use crate::Host;
use crate::ops::Channel;
use ide_command::command;

use ide_core::{IdeError, IdeResult, RequestId, ServerId};
use ide_lsp::LspManager;
use ide_sdk::Sdk;
use ide_tools::jdk::{JdkReleases, JdkVendor};
use ide_tools::{InstallEvent, ToolCatalogEntry, ToolInfo, ToolUpdate, Tools};
use parking_lot::Mutex;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// Picks the Vue language-server release a workspace window should inspect and install.
///
/// Each workspace member runs its own `configure_vue_release` when launching LSP servers, so an
/// attached Vue 2 member needs `3.0.x` even when the primary project does not use Vue. Prefer a
/// member's non-`latest` release when it is missing (or when the primary project is not Vue),
/// so Settings and Install match what the member's server launches.
fn workspace_vue_release(
    config_dir: &std::path::Path,
    data_dir: &std::path::Path,
    root: &std::path::Path,
    settings: &ide_core::settings::Settings,
) -> Option<String> {
    if root.as_os_str().is_empty() {
        return None;
    }
    if ide_tools::vue::release(Some(root), &settings.tool_downloads.vue_language_server_version) != "latest" {
        return None;
    }
    let workspace = ide_workspace::workspace::Workspace::load(root).ok().flatten()?;
    let mut member_releases = Vec::new();
    for member in workspace.projects {
        if member == root {
            continue;
        }
        let effective = ide_workspace::SettingsStore::load(config_dir, Some(&member)).effective();
        let release = ide_tools::vue::release(Some(&member), &effective.tool_downloads.vue_language_server_version);
        if release != "latest" && !member_releases.iter().any(|r| r == release) {
            member_releases.push(release.to_owned());
        }
    }
    if let Some(missing) =
        member_releases.iter().find(|release| !ide_tools::vue::managed_command(data_dir, release).is_file())
    {
        return Some(missing.clone());
    }
    if ide_tools::vue::uses_vue_two(root).is_some() {
        return None;
    }
    member_releases.into_iter().next()
}

/// The installer, reporting the executables chosen in the window's settings.
fn tools(host: &Host, window: &str) -> IdeResult<Tools> {
    let data = host.local_data_dir.clone();
    // The folder of loose files isn't a project: nothing is taken from it.
    let project = host.project(window).ok().filter(|p| !p.light);
    if let Some(project) = &project {
        project.require_trust()?;
    }
    let (settings, root) = match project {
        Some(project) => (project.settings.effective(), project.root.clone()),
        None => (host.global_settings.effective(), Default::default()),
    };
    let mut downloads = settings.tool_downloads.clone();
    if let Some(release) = workspace_vue_release(&host.config_dir, &data, &root, &settings) {
        downloads.vue_language_server_version = release;
    }
    let mut custom: std::collections::BTreeMap<_, _> = settings
        .tools
        .iter()
        .filter_map(|(command, t)| Some((command.clone(), ide_sdk::apply::setting_path(&root, &t.path)?)))
        .collect();
    let langs = host.languages.all();
    custom.extend(ide_sdk::apply::server_command_paths(
        langs.iter().flat_map(|l| &l.language_servers),
        &root,
        &settings,
    ));
    // Godot and GitHub CLI can live in app bundles / MSI / Snap folders outside the search path.
    let mut found: std::collections::BTreeMap<_, _> =
        ide_sdk::godot::find(None).map(|p| (ide_sdk::godot::COMMAND.to_owned(), p)).into_iter().collect();
    if let Some(gh) = ide_core::tool_path::find_gh_outside_search_path() {
        found.insert("gh".to_owned(), gh);
    }
    let runtime = ide_sdk::apply::tool_install_environment(&root, &settings);
    // Debugging finds lldb-dap in Xcode's toolchain and as Debian's `lldb-dap-18`, off the PATH.
    let lookup_dir = if root.as_os_str().is_empty() { std::env::temp_dir() } else { root.clone() };
    let work_dir = (!root.as_os_str().is_empty()).then_some(root);
    Ok(Tools::new(&data)
        .with_downloads(downloads)
        .with_runtime(runtime.commands, runtime.env)
        .with_custom_paths(custom)
        .with_found_paths(found)
        .with_locator(move |command| {
            (command == "lldb-dap").then(|| ide_dap::adapter::resolve_binary(command, &lookup_dir)).flatten()
        })
        .with_work_dir(work_dir))
}

/// The language definitions plus the servers defined in the window's settings.
fn languages(host: &Host, window: &str) -> Vec<ide_language::LanguageConfig> {
    let settings = match host.project(window) {
        Ok(project) => project.settings.effective(),
        Err(_) => host.global_settings.effective(),
    };
    let mut langs = host.languages.all();
    ide_sdk::apply::with_custom_servers(&mut langs, &settings);
    for server in langs.iter_mut().flat_map(|l| &mut l.language_servers) {
        if let Some(ls) = settings.language_servers.get(&server.name) {
            server.env.extend(ls.env.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
    }
    langs
}

fn reconfigure_servers(host: &Host) {
    for project in host.projects() {
        let lsp = project.lsp.clone();
        host.runtime.spawn(async move { lsp.reconfigure().await });
    }
}

/// Status of every known language server / debug adapter and the languages using it; of `names`
/// only when given, which doesn't wait for the other tools' version checks.
#[command(trust = outside_project)]
pub async fn tools_list(host: &Host, window: &str, names: Option<Vec<String>>) -> IdeResult<Vec<ToolInfo>> {
    let tools = tools(host, window)?;
    let langs = languages(host, window);
    blocking_value(move || match names {
        Some(names) => tools.list_named(&names, &langs),
        None => tools.list(&langs),
    })
    .await
}

/// Static language and tool list for the Language Servers page, without executable probing.
#[command(trust = outside_project)]
pub fn tools_catalog(host: &Host, window: &str) -> IdeResult<Vec<ToolCatalogEntry>> {
    if let Some(project) = host.project(window).ok().filter(|p| !p.light) {
        project.require_trust()?;
    }
    let langs = languages(host, window);
    Ok(ide_tools::catalog(&langs))
}

/// A language server stopped for a tool install, in the project manager that runs it.
type StoppedServer = (Arc<LspManager>, ServerId);

/// Installs (or reinstalls) a tool into `<app-data>/tools`, streaming output through
/// `on_event`. Cancel with `cancel_request(request)`.
#[command(trust = outside_project)]
pub async fn tools_install(
    host: &Host,
    window: &str,
    name: String,
    request: RequestId,
    on_event: Channel<InstallEvent>,
) -> IdeResult<ToolInfo> {
    install_restarting_servers(host, window, Some(request), move |tools, langs, cancel| {
        tools.install(&name, langs, cancel, &|e| {
            let _ = on_event.send(e);
        })
    })
    .await
}

/// Runs `install` with the installer of `window`, stopping the language servers that use a tool
/// folder before it is replaced and starting them again afterwards.
async fn install_restarting_servers<T: Send + 'static>(
    host: &Host,
    window: &str,
    request: Option<RequestId>,
    install: impl FnOnce(&Tools, &[ide_language::LanguageConfig], &ide_core::CancellationToken) -> IdeResult<T>
    + Send
    + 'static,
) -> IdeResult<T> {
    // The servers running from the tool (or loading its files) stop just before it is replaced
    // and start again on the new version: Windows keeps a running program's files locked, and
    // elsewhere the old install is deleted under the server.
    let stopped: Arc<Mutex<Vec<StoppedServer>>> = Arc::default();
    let lsps: Vec<Arc<LspManager>> = host.projects().iter().map(|p| p.lsp.clone()).collect();
    let tools = tools(host, window)?.with_before_replace({
        let (stopped, runtime) = (stopped.clone(), host.runtime.clone());
        move |dir| {
            for lsp in &lsps {
                // On the install's blocking thread: waiting here is what keeps the files free.
                for id in runtime.block_on(lsp.stop_using(dir)) {
                    stopped.lock().push((lsp.clone(), id));
                }
            }
        }
    });
    let langs = languages(host, window);
    let cancel = request.map(|id| host.begin_request(id)).unwrap_or_default();
    let result = blocking(move || install(&tools, &langs, &cancel)).await;
    if let Some(id) = request {
        host.end_request(id);
    }
    // Language servers whose launch depends on installed tools (jdtls loads the
    // java-debug bundle) pick the change up.
    reconfigure_servers(host);
    for (lsp, id) in std::mem::take(&mut *stopped.lock()) {
        host.runtime.spawn(async move {
            if let Err(e) = lsp.restart(id).await {
                tracing::warn!("restarting language server {id} after a tool install: {e}");
            }
        });
    }
    result
}

/// Newer versions of the tools the IDE installed (release downloads and npm packages).
/// Cancel with `cancel_request(request)`.
#[command(trust = outside_restricted)]
pub async fn tools_updates(host: &Host, window: &str, request: RequestId) -> IdeResult<Vec<ToolUpdate>> {
    let tools = tools(host, window)?;
    let cancel = host.begin_request(request);
    let result = blocking(move || tools.updates(&cancel)).await;
    host.end_request(request);
    result
}

/// Downloads the newer version of the tool `name`, without installing it: it is installed the
/// next time the IDE starts ([`tools_install_downloaded_updates`]), or by the next install.
/// `None` when up to date or installed without a release archive. Cancel with `cancel_request(request)`.
#[command(trust = outside_restricted)]
pub async fn tools_download_update(
    host: &Host,
    window: &str,
    name: String,
    request: RequestId,
    on_event: Channel<InstallEvent>,
) -> IdeResult<Option<ToolUpdate>> {
    let tools = tools(host, window)?;
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        tools.download_update(&name, &cancel, &|e| {
            let _ = on_event.send(e);
        })
    })
    .await;
    host.end_request(request);
    result
}

/// Whether this process installed the downloaded updates already: they are installed once, at startup.
static DOWNLOADED_UPDATES_INSTALLED: AtomicBool = AtomicBool::new(false);

/// Installs the updates downloaded ahead, once per start of the IDE (the first window to ask;
/// later calls install nothing). Returns the updates installed; one that fails is reported
/// through `on_event` and left out. Cancel with `cancel_request(request)`.
#[command(trust = outside_restricted)]
pub async fn tools_install_downloaded_updates(
    host: &Host,
    window: &str,
    request: RequestId,
    on_event: Channel<InstallEvent>,
) -> IdeResult<Vec<ToolUpdate>> {
    let installer = tools(host, window)?;
    if DOWNLOADED_UPDATES_INSTALLED.swap(true, Ordering::SeqCst) {
        return Ok(Vec::new());
    }
    let pending = blocking_value(move || installer.downloaded_updates()).await?;
    if pending.is_empty() {
        return Ok(Vec::new());
    }
    install_restarting_servers(host, window, Some(request), move |tools, langs, cancel| {
        let emit = |e| {
            let _ = on_event.send(e);
        };
        let mut installed = Vec::new();
        for update in pending {
            if cancel.is_cancelled() {
                break;
            }
            match tools.install(&update.name, langs, cancel, &emit) {
                Ok(_) => installed.push(update),
                Err(e) => emit(InstallEvent::Line { text: format!("{}: {}", update.name, e.message) }),
            }
        }
        Ok(installed)
    })
    .await
}

/// Removes a tool the IDE installed.
#[command(trust = outside_restricted)]
pub async fn tools_uninstall(host: &Host, window: &str, name: String) -> IdeResult<ToolInfo> {
    install_restarting_servers(host, window, None, move |tools, langs, _| tools.uninstall(&name, langs)).await
}

/// JDK distributions Download JDK offers.
#[command(trust = always)]
pub fn jdk_download_vendors() -> Vec<JdkVendor> {
    ide_tools::jdk::vendors()
}

/// Java versions `vendor` publishes; cancellable with `cancel_request(request)`.
#[command(trust = always)]
pub async fn jdk_download_releases(host: &Host, vendor: String, request: RequestId) -> IdeResult<JdkReleases> {
    let tools = Tools::new(&host.local_data_dir);
    let cancel = host.begin_request(request);
    let result = blocking(move || tools.jdk_releases(&vendor, &cancel)).await;
    host.end_request(request);
    result
}

/// Where Download JDK puts JDKs unless told otherwise.
#[command(trust = always)]
pub fn jdk_download_location(host: &Host) -> IdeResult<ide_core::IpcPath> {
    Ok(ide_tools::jdk::jdks_dir(&host.local_data_dir).into())
}

/// Downloads the latest `vendor` JDK of Java `version` into `location` (default:
/// [`jdk_download_location`]), streaming progress through `on_event`; cancellable
/// with `cancel_request(request)`. The JDK is then detected like an installed one,
/// and language servers waiting for a JDK (jdtls) start on it.
#[command(trust = always)]
pub async fn jdk_download(
    host: &Host,
    vendor: String,
    version: u32,
    location: Option<PathBuf>,
    request: RequestId,
    on_event: Channel<InstallEvent>,
) -> IdeResult<Sdk> {
    let tools = Tools::new(&host.local_data_dir);
    let location = location.filter(|p| !p.as_os_str().is_empty());
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let jdk = tools.download_jdk(&vendor, version, location.as_deref(), &cancel, &|e| {
            let _ = on_event.send(e);
        })?;
        let home = jdk.home.into_path_buf();
        // A chosen location is scanned from now on too (the default one is from startup).
        if let Some(location) = &location {
            ide_sdk::java::add_jdk_root(location);
        }
        ide_sdk::java::rescan_jdks();
        let jdk = ide_sdk::java::jdk_at(&home)
            .ok_or_else(|| IdeError::internal(format!("{} is not a JDK home", home.display())))?;
        IdeResult::Ok(ide_sdk::jdk_sdk(&jdk))
    })
    .await;
    host.end_request(request);
    let sdk = result?;
    reconfigure_servers(host);
    Ok(sdk)
}

/// The Java version the window's jdtls needs; `None` while it isn't installed or doesn't tell.
#[command(trust = always)]
pub async fn jdtls_required_java(host: &Host, window: &str) -> IdeResult<Option<u32>> {
    let settings = match host.project(window) {
        Ok(project) => project.settings.effective(),
        Err(_) => host.global_settings.effective(),
    };
    let Some(mut cfg) =
        languages(host, window).into_iter().flat_map(|l| l.language_servers).find(|s| s.name == "jdtls")
    else {
        return Ok(None);
    };
    ide_sdk::apply::server_launch_overrides(&mut cfg, &settings);
    ide_sdk::apply::server_protocol_overrides(&mut cfg, &settings);
    blocking_value(move || ide_sdk::java::jdtls_required_java(&cfg)).await
}

ide_command::domain!(
    tools:
    jdk_download,
    jdk_download_location,
    jdk_download_releases,
    jdk_download_vendors,
    jdtls_required_java,
    tools_catalog,
    tools_download_update,
    tools_install,
    tools_install_downloaded_updates,
    tools_list,
    tools_uninstall,
    tools_updates,
);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use ide_tools::ToolStatus;

    fn write_managed_vue(root: &std::path::Path, version: &str) {
        let bin_name = if cfg!(windows) { "vue-language-server.cmd" } else { "vue-language-server" };
        let bin = root.join("node_modules/.bin").join(bin_name);
        let pkg = root.join("node_modules/@vue/language-server/package.json");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::create_dir_all(pkg.parent().unwrap()).unwrap();
        std::fs::write(&bin, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(&pkg, serde_json::json!({ "version": version }).to_string()).unwrap();
    }

    #[tokio::test]
    async fn workspace_vue_two_member_selects_legacy_vue_language_server() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let backend = base.join("backend");
        let frontend = base.join("mens-web");
        std::fs::create_dir_all(&backend).unwrap();
        std::fs::create_dir_all(&frontend).unwrap();
        std::fs::write(frontend.join("package.json"), r#"{"dependencies":{"vue":"^2.6.14"}}"#).unwrap();
        ide_workspace::workspace::Workspace::attach(&backend, "mens", vec![backend.clone(), frontend.clone()]).unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(base) });
        let tools_root = ide_tools::tools_dir(&host.local_data_dir);
        write_managed_vue(&tools_root, "3.4.3");

        host.trust.decide(&backend, true, false).unwrap();
        host.trust.decide(&frontend, true, false).unwrap();
        host.open_project("main", &backend).unwrap();
        let info = tools(&host, "main").unwrap().info(ide_tools::vue::SERVER, &host.languages.all()).unwrap();
        assert_eq!(info.status, ToolStatus::Missing, "Vue 2 member needs 3.0.x, not latest 3.4.3");

        write_managed_vue(&tools_root.join("vue-language-server-versions/3.0.x"), "3.0.11");
        let info = tools(&host, "main").unwrap().info(ide_tools::vue::SERVER, &host.languages.all()).unwrap();
        assert_eq!(info.status, ToolStatus::Installed);
        assert_eq!(info.version.as_deref(), Some("3.0.11"));
    }

    #[tokio::test]
    async fn workspace_vue_three_root_keeps_missing_latest_when_member_legacy_is_installed() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let vue3 = base.join("vue3-app");
        let vue2 = base.join("vue2-app");
        std::fs::create_dir_all(&vue3).unwrap();
        std::fs::create_dir_all(&vue2).unwrap();
        std::fs::write(vue3.join("package.json"), r#"{"dependencies":{"vue":"^3.4.0"}}"#).unwrap();
        std::fs::write(vue2.join("package.json"), r#"{"dependencies":{"vue":"^2.6.14"}}"#).unwrap();
        ide_workspace::workspace::Workspace::attach(&vue3, "vue-ws", vec![vue3.clone(), vue2.clone()]).unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(base) });
        let tools_root = ide_tools::tools_dir(&host.local_data_dir);
        write_managed_vue(&tools_root.join("vue-language-server-versions/3.0.x"), "3.0.11");

        host.trust.decide(&vue3, true, false).unwrap();
        host.trust.decide(&vue2, true, false).unwrap();
        host.open_project("main", &vue3).unwrap();
        let info = tools(&host, "main").unwrap().info(ide_tools::vue::SERVER, &host.languages.all()).unwrap();
        assert_eq!(info.status, ToolStatus::Missing, "Vue 3 root still needs latest even when 3.0.x is installed");
    }

    #[tokio::test]
    async fn tool_status_follows_the_ruff_formatter_path() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(base) });
        let ruff = base.join("custom-ruff");
        std::fs::write(&ruff, "").unwrap();
        host.global_settings
            .set(
                ide_workspace::settings::SettingsScope::Global,
                "languages.ruff.path",
                serde_json::json!(ruff.to_string_lossy()),
            )
            .unwrap();
        let info = tools(&host, "main").unwrap().info("ruff", &host.languages.all()).unwrap();
        assert_eq!(info.status, ToolStatus::Custom);
        assert_eq!(info.path.as_deref(), Some(ruff.as_path()));

        // Tools › Tools path wins when both are set.
        let general = base.join("general-ruff");
        std::fs::write(&general, "").unwrap();
        host.global_settings
            .set(
                ide_workspace::settings::SettingsScope::Global,
                "tools.ruff.path",
                serde_json::json!(general.to_string_lossy()),
            )
            .unwrap();
        let info = tools(&host, "main").unwrap().info("ruff", &host.languages.all()).unwrap();
        assert_eq!(info.status, ToolStatus::Custom);
        assert_eq!(info.path.as_deref(), Some(general.as_path()));
    }
}
