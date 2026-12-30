use crate::{Host, OpenedProject, Project};
use ide_command::command;
use ide_core::settings::{InspectionSettings, Settings};
use ide_core::{IdeEvent, IdeResult, RequestId, TaskId};
use ide_workspace::settings::{SettingsScope, SettingsWarning};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub trusted: bool,
    pub root: ide_core::IpcPath,
    pub name: String,
    #[serde(default)]
    pub display_name: String,
    pub is_git: bool,
    pub settings: Settings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<ide_workspace::workspace::Workspace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unity: Option<ide_workspace::unity::UnityProjectInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cocos: Option<ide_workspace::cocos::CocosProjectInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreal: Option<ide_workspace::unreal::UnrealProjectInfo>,
    /// Previous and new keys of the drafts carried by this open request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub carried_untitled: Option<BTreeMap<String, String>>,
}

#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LightEditInfo {
    settings: Settings,
    #[serde(skip_serializing_if = "Option::is_none")]
    carried_untitled: Option<BTreeMap<String, String>>,
}

impl From<OpenedProject> for LightEditInfo {
    fn from(opened: OpenedProject) -> Self {
        Self { settings: opened.project.settings.effective(), carried_untitled: opened.carried_untitled }
    }
}

/// The name File › Rename Project… stored in the settings of the project at `root`, read from its
/// own settings file alone (no merge or validation: this runs for window titles).
pub fn own_name(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(ide_core::project_dir::path(root, "settings.toml")).ok()?;
    let value: toml::Value = toml::from_str(&text).ok()?;
    let name = value.get("general")?.get("projectName")?.as_str()?.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

fn primary_name(root: &Path, project_name: &str) -> String {
    let custom = project_name.trim();
    if custom.is_empty() {
        root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    } else {
        custom.to_owned()
    }
}

/// The project title shown in window tabs and OS title bars, without running Unity/Unreal root
/// directory scans or cloning the full settings tree.
pub fn display_name(project: &Project) -> String {
    let primary = project.settings.read_effective(|s| primary_name(&project.root, &s.general.project_name));
    let workspace = ide_workspace::workspace::Workspace::load(&project.root).ok().flatten();
    workspace.as_ref().map(|w| w.display_name(&project.root, &primary, own_name)).unwrap_or(primary)
}

pub fn info(project: &Project) -> ProjectInfo {
    // What plugins contribute stays out of what the window shows and writes back.
    let settings = project.settings.own();
    let primary = primary_name(&project.root, &settings.general.project_name);
    let workspace = ide_workspace::workspace::Workspace::load(&project.root).ok().flatten();
    ProjectInfo {
        trusted: project.is_trusted(),
        display_name: workspace
            .as_ref()
            .map(|w| w.display_name(&project.root, &primary, own_name))
            .unwrap_or_else(|| primary.clone()),
        name: workspace.as_ref().filter(|w| w.is_container(&project.root)).map(|w| w.name.clone()).unwrap_or(primary),
        is_git: !project.repos.read().is_empty(),
        settings,
        root: project.root.clone().into(),
        workspace,
        unity: ide_workspace::unity::detect(&project.root),
        cocos: ide_workspace::cocos::detect(&project.root),
        unreal: ide_workspace::unreal::detect(&project.root),
        carried_untitled: None,
    }
}

pub fn opened_info(opened: OpenedProject) -> ProjectInfo {
    let mut info = info(&opened.project);
    info.carried_untitled = opened.carried_untitled;
    info
}

/// Opens `path` in `window` (off the async workers: it touches the disk).
pub async fn open(host: &Arc<Host>, window: &str, path: &Path) -> IdeResult<Arc<Project>> {
    Ok(open_with_untitled(host, window, path).await?.project)
}

pub(crate) async fn open_with_untitled(host: &Arc<Host>, window: &str, path: &Path) -> IdeResult<OpenedProject> {
    let (h, window, path) = (host.clone(), window.to_owned(), path.to_path_buf());
    host.blocking(move || h.open_project_with_untitled(&window, &path)).await
}

#[command(trust = always, desktop_body = async)]
pub async fn open_project(host: &Arc<Host>, window: &str, path: PathBuf) -> IdeResult<ProjectInfo> {
    Ok(opened_info(open_with_untitled(host, window, &path).await?))
}

/// The project open in this window (a settings window: its parent's), if any.
#[command(trust = always, desktop_body = sync)]
pub fn project_current(host: &Host, window: &str) -> Option<ProjectInfo> {
    host.project(window).ok().filter(|p| !p.light).map(|p| info(&p))
}

/// A local image in the project to use when no custom icon is set, as a data URL.
#[command(trust = always)]
pub async fn project_detect_icon(root: PathBuf) -> IdeResult<Option<String>> {
    super::blocking_value(move || ide_workspace::project_icon::detect(&root)).await
}

/// Whether another window (a desktop window, a paired phone) shows this window's project too:
/// leaving it then stops none of its processes or agent tasks.
#[command(trust = always)]
pub fn project_shared(host: &Host, window: &str) -> bool {
    let owner = host.owner_window(window);
    host.project(window).is_ok_and(|p| p.views.windows().iter().any(|w| w != owner))
}

#[command(trust = always, desktop_body = spawn)]
pub fn close_project(host: &Host, window: &str) {
    host.close_project(window);
}

/// Effective settings for the window's project, or global settings without one. What plugins
/// contribute (`project-structure.set`) is left out: the Settings dialog writes from these.
fn settings_for_window(host: &Host, window: &str) -> Settings {
    host.with_settings_sync_password(host.with_proxy_password(match host.project(window) {
        Ok(p) => p.settings.own(),
        Err(_) => host.global_settings.effective(),
    }))
}

/// Effective settings for the window's project, or global settings without one. What plugins
/// contribute (`project-structure.set`) is left out: the Settings dialog writes from these.
#[command(trust = always, desktop_body = async)]
pub async fn settings_get(host: &Arc<Host>, window: &str) -> Settings {
    let (h, window) = (host.clone(), window.to_owned());
    host.runtime
        .spawn_blocking(ide_ssh::secrets::for_caller(move || settings_for_window(&h, &window)))
        .await
        .expect("settings_get worker")
}

/// Defaults plus the global layer, without any project's values: what new
/// projects (and projects without their own value) get.
#[command(trust = always)]
pub async fn settings_get_global(host: &Arc<Host>) -> Settings {
    let h = host.clone();
    host.runtime
        .spawn_blocking(ide_ssh::secrets::for_caller(move || {
            h.with_settings_sync_password(h.with_proxy_password(h.global_settings.effective()))
        }))
        .await
        .expect("settings_get_global worker")
}

/// The current global and project deployment settings on disk, for the dialog’s Apply check.
#[command(trust = always)]
pub async fn settings_deployment_layers(
    host: &Arc<Host>,
    window: &str,
) -> IdeResult<[ide_core::remote_settings::DeploymentSettings; 2]> {
    let (h, project) = (host.clone(), host.project(window)?);
    host.blocking(move || {
        let (before, after) = project.settings.reload_checked()?;
        let global = h.global_settings.reload();
        // Apply can see an external edit before the watcher. Deliver the same changes once.
        if before != after {
            apply_file_changes(&h, &project, &before, &after);
        }
        Ok([global.deployment, after.deployment])
    })
    .await
}

/// The blocked agent commands the project's own settings file adds, without the user's and the
/// built-in ones it is merged with. Fails when the file can't be read, so that an unknown list
/// is never edited as an empty one.
#[command(trust = always)]
pub async fn settings_project_blocked_commands(host: &Arc<Host>, window: &str) -> IdeResult<Vec<String>> {
    let project = host.project(window)?;
    host.blocking(move || project.settings.project_blocked_commands()).await
}

/// Whether the project's own settings file sets `key`, also to the value the user's settings
/// have: the effective settings can't tell that from a project without its own.
#[command(trust = always)]
pub async fn settings_project_has(host: &Arc<Host>, window: &str, key: String) -> IdeResult<bool> {
    let project = host.project(window)?;
    host.blocking(move || project.settings.project_has(&key)).await
}

/// Read the same host-wide value for the close dialog and the idle timer: another project's
/// daemon may have edited the file since this host loaded its settings.
#[command(trust = always)]
pub async fn remote_idle_timeout_minutes(host: &Arc<Host>) -> IdeResult<u16> {
    let h = host.clone();
    host.blocking(move || Ok(h.global_settings.layer(SettingsScope::Global).remote_development.idle_timeout_minutes))
        .await
}

/// Claim the warnings for this window, once per settings file across all windows of this host.
#[command(trust = always)]
pub fn settings_take_warnings(host: &Host, window: &str) -> IdeResult<Vec<SettingsWarning>> {
    let mut warnings = match host.project(window) {
        Ok(p) => p.settings.warnings(),
        Err(_) => host.global_settings.warnings(),
    };
    let mut seen = host.warned_settings_files.lock();
    warnings.retain(|warning| seen.insert(warning.file.clone()));
    Ok(warnings)
}

/// The removed built-in theme id a settings file of this window still names, if any:
/// `settings_get` reports the built-in that stands in for it, so the notice about
/// a theme that moved to a plugin can address the installs it concerns.
#[command(trust = always, desktop_body = sync)]
pub fn settings_removed_theme(host: &Host, window: &str) -> Option<String> {
    match host.project(window) {
        Ok(p) => p.settings.named_removed_theme().or_else(|| host.global_settings.named_removed_theme()),
        Err(_) => host.global_settings.named_removed_theme(),
    }
}

/// What a changed setting `key` starts or stops right away. Both `settings_set` commands (this
/// crate's and the desktop's) call it after writing the value.
pub fn apply_setting(host: &Arc<Host>, window: &str, key: &str) {
    if key == "mcpServer" || key.starts_with("mcpServer.") {
        host.mcp.apply(host);
    }
    if key == "agents" || key == "agents.automations" || key.starts_with("agents.automations.") {
        let h = host.clone();
        host.runtime.spawn_blocking(move || {
            h.automations.sync_boot_service(&h);
            h.automations.broadcast_changed(&h);
        });
    }
    if key == "terminal" || key.starts_with("terminal.") {
        super::term::apply_output_rate(host, window);
    }
    if "agents.reviewEdits".starts_with(key) {
        // Before the reply: what an agent writes from here on follows the new choice. Turns
        // under way compare the disk by the old one first.
        host.projects().iter().for_each(|p| p.agents.review_setting_changed());
    }
    if "languages.typescript.watchProblems".starts_with(key)
        && let Some(watch) = host.project(window).ok().and_then(|p| p.tsc_watch.clone())
    {
        watch.apply(&host.runtime);
    }
    if key == "files" || key.starts_with("files.localHistory") {
        for p in host.projects() {
            p.history.set_retention(crate::project::history_retention(&p.settings.effective()));
        }
    }
}

/// `value` is JSON text, e.g. `14` or `"dark"`. Every window (for a project
/// value: that project's windows) is told (`IdeEvent::SettingsChanged`) so it
/// re-reads its effective settings.
#[command(trust = always, desktop_body = async)]
pub async fn settings_set(
    host: &Arc<Host>,
    window: &str,
    scope: SettingsScope,
    key: String,
    value: String,
) -> IdeResult<Settings> {
    let (h, window) = (host.clone(), window.to_owned());
    host.blocking(move || {
        let applied = set_settings(&h, &window, scope, &key, &value)?;
        apply_setting(&h, &window, &key);
        let sink = h.window_sink(&window);
        sink.emit(IdeEvent::SettingsChanged { key });
        if let Some(root) = applied.roots_changed {
            sink.emit(IdeEvent::ProjectRootsChanged { root });
        }
        Ok(applied.settings)
    })
    .await
}

/// Effective source / test / resource / excluded roots of the window's project:
/// auto-detected from build files, overridden by Settings › Project Structure.
/// Off the UI thread: Gradle source roots may walk the project for builds, slow on a share.
#[command(trust = always, desktop_body = spawn)]
pub fn project_roots(host: &Host, window: &str) -> IdeResult<ide_workspace::ProjectRoots> {
    let project = host.project(window)?;
    let mut roots = project.roots();
    roots.linked_modules = project.linked_modules().into_iter().map(ide_core::IpcPath::from).collect();
    Ok(roots)
}

/// A project attached to the window's project, with its own Project Structure.
#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMember {
    pub root: ide_core::IpcPath,
    /// Its project settings' Project Structure (not merged with the user settings).
    pub structure: ide_core::settings::ProjectStructureSettings,
    /// Roots detected from its build files.
    pub detected: Vec<ide_workspace::SourceFolder>,
    /// The name File › Rename Project… gave it, if any (else its folder name is shown).
    pub name: Option<String>,
}

/// The workspace projects outside the window's project folder, for Mark Directory as there.
/// Each member's `for_project().layer(Project)` re-parses both settings layers and validates the
/// merged tree against `Settings`; that stack-hungry work must not run on the IPC (main) thread,
/// whose 1 MiB stack overflows on project open (STATUS_STACK_OVERFLOW).
#[command(trust = always, desktop_body = spawn)]
pub fn project_workspace_members(host: &Host, window: &str) -> IdeResult<Vec<WorkspaceMember>> {
    let project = host.project(window)?;
    Ok(project
        .attached_roots()
        .into_iter()
        .map(|root| {
            let settings = project.settings.for_project(&root).layer(SettingsScope::Project);
            let name = settings.general.project_name.trim();
            WorkspaceMember {
                name: (!name.is_empty()).then(|| name.to_owned()),
                structure: settings.project_structure,
                detected: ide_workspace::roots::detect(&root),
                root: root.into(),
            }
        })
        .collect())
}

/// Sets a `projectStructure.*` key in the settings of `root`, a project attached to the window's
/// project (Mark Directory as there). Every open window holding that project follows.
/// Like `project_workspace_members`, its `for_project` settings re-parse runs off the IPC thread.
#[command(trust = always, desktop_body = spawn)]
pub fn project_workspace_member_set(
    host: &Arc<Host>,
    window: &str,
    root: PathBuf,
    key: String,
    value: String,
) -> IdeResult<()> {
    let project = host.project(window)?;
    if !project.attached_roots().contains(&root) {
        return Err(ide_core::IdeError::invalid("Not a project attached to this one"));
    }
    if !key.starts_with("projectStructure.") {
        return Err(ide_core::IdeError::invalid(format!("{key} is not a Project Structure setting")));
    }
    let value: serde_json::Value =
        serde_json::from_str(&value).map_err(|e| ide_core::IdeError::invalid(e.to_string()))?;
    project.settings.for_project(&root).set(SettingsScope::Project, &key, value)?;
    let affected: Vec<_> = host
        .projects()
        .into_iter()
        .filter(|p| p.root == root || p.member_excludes.read().contains_key(&root))
        .collect();
    host.runtime.spawn_blocking(move || {
        for p in affected {
            if p.root == root {
                p.settings.reload();
                p.sink.emit(IdeEvent::SettingsChanged { key: key.clone() });
            }
            p.invalidate_scans();
            p.refresh_index_scope();
            p.sink.emit(IdeEvent::ProjectRootsChanged { root: p.root.clone().into() });
        }
    });
    Ok(())
}

#[command(trust = always)]
pub fn cancel_request(host: &Host, id: RequestId) {
    host.cancel_request(id);
}

/// Stops a background task the backend reported with `cancellable` set; false when it
/// has ended or can't be cancelled.
#[command(trust = always)]
pub fn cancel_task(id: TaskId) -> bool {
    ide_core::task::cancel(id)
}

/// Snapshot of running host-level background tasks for newly opened windows.
#[command(trust = always)]
pub fn active_tasks(host: &Host) -> Vec<crate::clone::ActiveTask> {
    host.active_tasks()
}

#[command(trust = always)]
pub fn project_trust_status(host: &Host, path: PathBuf) -> IdeResult<crate::trust::TrustStatus> {
    host.trust.status(&path)
}

#[command(trust = always)]
pub fn project_trust_list(host: &Host) -> IdeResult<crate::trust::TrustDecisions> {
    host.trust.decisions()
}

#[command(trust = always, desktop_body = async)]
pub async fn project_trust_set(host: &Host, path: PathBuf, trusted: bool, folder: bool) -> IdeResult<()> {
    host.set_project_trust(&path, trusted, folder).await
}

#[command(trust = always, desktop_body = async)]
pub async fn project_trust_remove_location(host: &Host, path: PathBuf) -> IdeResult<()> {
    host.trust.remove_location(&path)?;
    host.refresh_project_trust().await
}

/// Whether file `path`, open without a project, may use language servers and external formatters.
#[command(trust = always)]
pub fn file_trust_status(host: &Host, path: PathBuf) -> bool {
    host.trust.file_trusted(&path)
}

/// Trusts file `path` (with `folder`, its whole folder) or takes that trust back.
#[command(trust = always)]
pub async fn file_trust_set(host: &Host, path: PathBuf, trusted: bool, folder: bool) -> IdeResult<()> {
    host.set_file_trust(&path, trusted, folder).await
}

pub fn save_workspace(host: &Host, window: &str, name: &str, paths: Vec<std::path::PathBuf>) -> IdeResult<ProjectInfo> {
    let project = host.project(window)?;
    let previous = ide_workspace::workspace::Workspace::load(&project.root)?
        .ok_or_else(|| ide_core::IdeError::invalid("This folder is not a workspace"))?;
    let added: Vec<PathBuf> = paths.iter().filter(|p| !previous.projects.contains(p)).cloned().collect();
    for path in &added {
        require_attachment_trust(host, path)?;
    }
    if !previous.is_container(&project.root) && paths.first() != Some(&project.root) {
        return Err(ide_core::IdeError::invalid("The primary project cannot be detached"));
    }
    if !previous.is_container(&project.root) && paths == [project.root.clone()] {
        std::fs::remove_file(project.root.join(ide_workspace::workspace::FILE))?;
        host.trust.attach(&project.root, &[], &[])?;
    } else {
        let workspace = ide_workspace::workspace::Workspace::save(&project.root, name, paths, false)?;
        host.trust.attach(&project.root, &workspace.projects, &canonical(&added))?;
        keep_attachment_private(&project.root, &workspace)?;
    }
    project.invalidate_scans();
    refresh_workspace(&project);
    Ok(info(&project))
}

fn create_workspace(
    host: &Host,
    path: &Path,
    name: &str,
    projects: Vec<PathBuf>,
    replace: bool,
) -> IdeResult<WorkspaceCreated> {
    // `save` reports a relative location; looking it up here would use the working directory.
    let root = if path.is_absolute() && path.exists() { Some(ide_core::canonicalize(path)?) } else { None };
    // A window opening the folder meanwhile is seen below, or opens what is written here.
    let opening = root.as_ref().map(|root| host.opening(&format!("root:{}", root.display())));
    let _opening = opening.as_ref().map(|lock| lock.lock());
    let existing = root.as_deref().map(existing_workspace).transpose()?.flatten();
    if let (Some(root), Some(workspace)) = (&root, &existing) {
        let open = !host.windows_for_root(root).is_empty();
        if open || !replace {
            return Ok(WorkspaceCreated::Exists { root: root.clone().into(), workspace: workspace.clone(), open });
        }
    }
    // Trusting the workspace's folder lets its projects run code, so each one it gains needs trust.
    let known = |p: &&PathBuf| existing.as_ref().is_some_and(|w| w.projects.contains(p));
    let added: Vec<PathBuf> = projects.iter().filter(|p| !known(p)).cloned().collect();
    for project in &added {
        require_attachment_trust(host, project)?;
    }
    let workspace = ide_workspace::workspace::Workspace::save(path, name, projects, existing.is_none())?;
    let root = ide_core::canonicalize(path)?;
    host.trust.attach(&root, &workspace.projects, &canonical(&added))?;
    // An agent or a phone can have it loaded without a window, or an agent's call be loading it.
    host.mcp_background.wait_for_open();
    for project in host.projects().iter().filter(|p| p.root == root) {
        project.invalidate_scans();
        refresh_workspace(project);
    }
    Ok(WorkspaceCreated::Created(root.into()))
}

/// The workspace stored in folder `root`. A project with attached projects, or a workspace file
/// that cannot be read, is an error: neither may be replaced.
fn existing_workspace(root: &Path) -> IdeResult<Option<ide_workspace::workspace::Workspace>> {
    let file = root.join(ide_workspace::workspace::FILE);
    let workspace = ide_workspace::workspace::Workspace::load(root).map_err(|mut e| {
        e.message =
            format!("Cannot read the workspace file {}. Choose another location. {}", file.display(), e.message);
        e
    })?;
    if workspace.as_ref().is_some_and(|w| !w.is_container(root)) {
        return Err(ide_core::IdeError::invalid(
            "This folder is a project with attached projects. Choose another location for the workspace.",
        ));
    }
    Ok(workspace)
}

/// `paths` as the workspace file has them.
fn canonical(paths: &[PathBuf]) -> Vec<PathBuf> {
    paths.iter().map(|p| ide_core::canonicalize(p).unwrap_or_else(|_| p.clone())).collect()
}

fn require_attachment_trust(host: &Host, path: &Path) -> IdeResult<()> {
    if !host.trust.trusted(path)? {
        return Err(ide_core::IdeError::invalid("Trust the project before attaching it"));
    }
    Ok(())
}

fn keep_attachment_private(root: &Path, workspace: &ide_workspace::workspace::Workspace) -> IdeResult<()> {
    if !workspace.is_container(root) {
        ide_vcs::changelists::ensure_ignored(&root.join(".openidea"), &["/workspace.json"])?;
    }
    Ok(())
}

fn refresh_workspace(project: &Project) {
    project.settings.reload();
    project.refresh_index_scope();
    project.refresh_repositories();
    project.sink.emit(ide_core::IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
}

/// Records `project` in `recent` (its branch, unless attached to a workspace, and display name).
pub fn record_recent(recent: &ide_workspace::RecentProjects, project: &Project) -> IdeResult<()> {
    let info = info(project);
    let attached = info.workspace.as_ref().is_some_and(|w| !w.is_container(&project.root));
    let branch = if attached {
        None
    } else {
        project.repos.read().primary().and_then(|r| r.branch_info().ok()).and_then(|b| b.head)
    };
    recent.touch(&project.root, branch)?;
    recent.rename(&project.root, Some(&info.display_name))?;
    Ok(())
}

/// The display name of `window`'s project; an empty `name` restores the
/// folder name. A workspace container renames the workspace, else it is stored in project settings.
pub fn rename(host: &Host, window: &str, name: &str) -> IdeResult<Arc<Project>> {
    let project = host.project(window)?;
    let name = name.trim();
    if let Some(workspace) = ide_workspace::workspace::Workspace::load(&project.root)?
        && workspace.is_container(&project.root)
    {
        save_workspace(host, window, name, workspace.projects)?;
    } else {
        let value = if name.is_empty() { serde_json::Value::Null } else { serde_json::Value::String(name.to_owned()) };
        project.settings.set(SettingsScope::Project, "general.projectName", value)?;
    }
    Ok(project)
}

/// Attaches a trusted folder without replacing the current project.
pub fn attach_workspace(host: &Host, window: &str, path: &Path) -> IdeResult<ide_core::IpcPath> {
    let project = host.project(window)?;
    let path = ide_core::canonicalize(path)?;
    if project.light {
        return Err(ide_core::IdeError::invalid("Open a project before attaching a folder"));
    }
    if path == project.root {
        return Ok(project.root.clone().into());
    }
    require_attachment_trust(host, &path)?;
    if let Some(mut workspace) = ide_workspace::workspace::Workspace::load(&project.root)? {
        if !workspace.projects.contains(&path) {
            workspace.projects.push(path);
            save_workspace(host, window, &workspace.name, workspace.projects)?;
        }
    } else {
        let workspace = ide_workspace::workspace::Workspace::attach(
            &project.root,
            &info(&project).name,
            vec![project.root.clone(), path.clone()],
        )?;
        host.trust.attach(&project.root, &workspace.projects, &[path])?;
        keep_attachment_private(&project.root, &workspace)?;
        refresh_workspace(&project);
    }
    Ok(project.root.clone().into())
}

/// What [`set_settings`] changed; the caller tells the windows.
pub struct SettingsApplied {
    pub settings: Settings,
    /// A project value (else a global one).
    pub project_scope: bool,
    /// The project's root, when its content roots changed.
    pub roots_changed: Option<ide_core::IpcPath>,
}

/// Sets `key` to `value` (JSON text, e.g. `14` or `"dark"`) for the window's
/// project or globally, and applies it to the open projects: file defaults,
/// file types, language servers, index scope, SSH configurations and the HTTP proxy
/// (whose password goes to the saved passwords, not the settings file).
pub fn set_settings(
    host: &Host,
    window: &str,
    scope: SettingsScope,
    key: &str,
    value: &str,
) -> IdeResult<SettingsApplied> {
    let value: serde_json::Value =
        serde_json::from_str(value).map_err(|e| ide_core::IdeError::invalid(e.to_string()))?;
    let current = host.project(window).ok();
    // A LightEdit window has no project layer: its values are global.
    let project_scope = matches!(scope, SettingsScope::Project) && current.as_ref().is_some_and(|p| !p.light);
    let Some(value) = host.take_proxy_password(key, value)? else {
        host.apply_proxy();
        return Ok(SettingsApplied { settings: settings_for_window(host, window), project_scope, roots_changed: None });
    };
    let Some(mut value) = host.take_settings_sync_password(key, value)? else {
        return Ok(SettingsApplied { settings: settings_for_window(host, window), project_scope, roots_changed: None });
    };
    // One canonical spelling per linked POM, including a project outside the opened root.
    if project_scope
        && key == "languages.java.maven.linkedProjects"
        && let Some(project) = current.as_ref()
        && let Some(list) = value.as_array()
    {
        let poms: Vec<String> = list.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect();
        if poms.len() == list.len() {
            value = serde_json::json!(ide_build::maven::normalize_linked_poms(&project.root, &poms));
        }
    }
    // Each project's selected Android build variants before the write: a global value changes only
    // the projects that don't override it.
    let variants_before: Vec<(std::path::PathBuf, std::collections::BTreeMap<String, String>)> =
        if crate::android_env::affects_setting(key, "languages.android.buildVariants") {
            let projects = if project_scope { current.iter().cloned().collect() } else { host.projects() };
            projects.iter().map(|p| (p.root.clone(), p.settings.effective().languages.android.build_variants)).collect()
        } else {
            Vec::new()
        };
    // The current project's effective inspections before the write: profile names and
    // descriptions are metadata and do not reach language servers.
    let inspections_before = current
        .as_ref()
        .filter(|_| key == "inspections" || key.starts_with("inspections."))
        .map(|p| p.settings.read_effective(|s| s.inspections.clone()));
    let settings = match &current {
        Some(p) if project_scope => p.settings.set(scope, key, value)?,
        Some(p) => {
            host.global_settings.set(SettingsScope::Global, key, value)?;
            p.settings.reload()
        }
        None => host.global_settings.set(SettingsScope::Global, key, value)?,
    };
    Ok(apply_written(host, current, project_scope, key, settings, variants_before, inspections_before))
}

/// Each project's selected Android build variants: what [`apply_written`] compares them with.
type VariantsBefore = Vec<(std::path::PathBuf, std::collections::BTreeMap<String, String>)>;

/// Applies `key`, just written to `current`'s project file (`project_scope`) or the user file,
/// to the open projects; `settings` are the effective settings of `current` (else the global ones).
fn apply_written(
    host: &Host,
    current: Option<Arc<Project>>,
    project_scope: bool,
    key: &str,
    settings: Settings,
    variants_before: VariantsBefore,
    inspections_before: Option<InspectionSettings>,
) -> SettingsApplied {
    let is_proxy = key == "proxy" || key.starts_with("proxy.");
    let inspection_key = key == "inspections" || key.starts_with("inspections.");
    // Projects whose effective inspection overrides changed. Profile names and descriptions are
    // Settings-only metadata, so a write that only edits them does not reconfigure servers.
    let mut inspections_changed: Vec<Arc<Project>> = Vec::new();
    if inspection_key
        && let (Some(project), Some(before)) = (current.as_ref(), inspections_before.as_ref())
        && !before.same_server_settings(&settings.inspections)
    {
        inspections_changed.push(project.clone());
    }
    if let Some(p) = &current {
        p.documents.set_settings_defaults(ide_workspace::FileDefaults::from_settings(&settings, Some(&p.root)));
    }
    // A global value reaches every other open project too.
    if !project_scope {
        for project in host.projects() {
            if current.as_ref().is_some_and(|c| Arc::ptr_eq(c, &project)) {
                continue;
            }
            let before = inspection_key.then(|| project.settings.read_effective(|s| s.inspections.clone()));
            let effective = project.settings.reload();
            if let Some(before) = before
                && !before.same_server_settings(&effective.inspections)
            {
                inspections_changed.push(project.clone());
            }
            project
                .documents
                .set_settings_defaults(ide_workspace::FileDefaults::from_settings(&effective, Some(&project.root)));
        }
    }
    let affected = || if project_scope { current.iter().cloned().collect() } else { host.projects() };
    for project in affected() {
        project.invalidate_scans();
    }
    if key == "editor" || key == "editor.encodings" || key == "editor.encodings.nativeToAscii" {
        let affected = affected();
        host.runtime.spawn_blocking(move || {
            for project in affected {
                project.documents.reload_properties();
            }
        });
    }
    // File type associations re-detect open documents (off the command thread).
    if key == "files" || key.starts_with("files.fileType") || key.starts_with("files.customFileTypes") {
        let affected = affected();
        host.runtime.spawn_blocking(move || {
            for project in affected {
                project.apply_file_types(&project.settings.effective());
            }
        });
    }
    // Directory Mappings and Enable Git integration change which repositories the project has.
    if key == "vcs"
        || key == "vcs.mappings"
        || key.starts_with("vcs.mappings.")
        || key == "vcs.git"
        || key == "vcs.git.enabled"
    {
        let affected = affected();
        host.runtime.spawn_blocking(move || {
            for project in affected {
                project.refresh_repositories();
            }
        });
    }
    if key == "ssh" || key.starts_with("ssh.") {
        host.ssh.set_configs(host.global_settings.effective().ssh.configs);
    }
    if key == "languages" || key == "languages.java" || key.starts_with("languages.java.addedJdks") {
        host.apply_added_jdks();
    }
    if key == "vcs" || key == "vcs.git" || key == "vcs.git.executable" {
        host.apply_git_executable();
    }
    if key == "vcs" || key == "vcs.github" || key.starts_with("vcs.github.") {
        let affected = affected();
        host.runtime.spawn_blocking(move || {
            for project in affected {
                crate::github_auth::apply_to_project(&project);
            }
        });
    }
    if ["languages", "languages.swift", "languages.swift.xcode"].contains(&key) {
        // An untrusted project keeps no Xcode of its own (see `xcode_env`).
        for project in affected().into_iter().filter(|p| p.is_trusted()) {
            host.runtime.spawn(async move { crate::xcode_env::apply_and_restart(&project).await });
        }
    }
    // A trusted project's Android SDK reaches its children through the project environment; a new
    // build variant changes the source sets kotlin-lsp / jdtls import.
    if crate::android_env::is_sdk_key(key) || !variants_before.is_empty() {
        for project in affected() {
            let before = variants_before.iter().find(|(root, _)| *root == project.root).map(|(_, v)| v.clone());
            let key = key.to_owned();
            host.runtime.spawn(async move {
                let changed = before.is_some_and(|before| {
                    let after = project.settings.reload().languages.android.build_variants;
                    crate::android_env::variants_changed(&key, Some(&before), &after)
                });
                if crate::android_env::apply(&project) || changed {
                    crate::android_env::restart_servers(&project).await;
                }
            });
        }
    }
    // `flutter daemon` and DevTools run on the Flutter SDK; the next request starts DevTools again.
    if ["languages", "languages.flutter", "languages.flutter.sdk"].contains(&key) {
        for project in affected() {
            project.flutter.sdk_changed();
            project.devtools.stop();
        }
    }
    if is_proxy {
        host.apply_proxy();
    }
    if !project_scope && (key == "agents" || key == "agents.idleReleaseMinutes") {
        host.notify_agent_idle_release_changed();
    }
    if key == "agents" || key == "agents.mcpServers" || key.starts_with("agents.mcpServers.") {
        for project in affected() {
            project.agents.notify_mcp_servers_changed();
        }
    }
    // A skill, memory, or agent-plugin policy change re-resolves the modes; an idle session restarts to pick them up.
    if key == "agents"
        || key == "agents.skills"
        || key.starts_with("agents.skills.")
        || key == "agents.memory"
        || key.starts_with("agents.memory.")
        || key == "agents.plugins"
        || key.starts_with("agents.plugins.")
    {
        for project in affected() {
            project.agents.notify_mcp_servers_changed();
        }
    }
    // A new interpreter / toolchain / server executable restarts the language servers it affects.
    // Inspections reach servers through their profile overrides (`ide-sdk` `configure_java_compiler`),
    // so only projects whose effective overrides changed are reconfigured.
    let code_style = key == "editor"
        || key == "editor.codeStyle"
        || key.starts_with("editor.codeStyle.")
        || key == "editor.inlay"
        || key.starts_with("editor.inlay.")
        // The project encoding is java-analyzer's `encoding`.
        || key == "editor.encodings"
        || key == "editor.encodings.project"
        || key == "files"
        || key == "files.composeFileOverrides"
        || key.starts_with("files.composeFileOverrides.")
        // JSON Schema Mappings reach the JSON and YAML servers as settings.
        || key == "jsonSchemas"
        || key.starts_with("jsonSchemas.");
    let toolchain = ["languages", "tools", "languageServers", "projectStructure"]
        .iter()
        .any(|k| key == *k || key.starts_with(&format!("{k}.")));
    // Changing the UI language restarts running language servers so they re-initialize with the new locale.
    let appearance_locale = key == "appearance" || key == "appearance.locale";
    // A run target chosen as the Python interpreter (or changed) needs a snapshot of its libraries.
    if ["languages", "languages.python", "languages.python.interpreter", "runTargets"].contains(&key) {
        for project in affected() {
            crate::ops::sdk::container_python::ensure(host, &project);
        }
    }
    // Code style only reaches servers as settings (e.g. jdtls' formatter profile); builds don't depend on it.
    let reconfigure_all = code_style || toolchain || appearance_locale;
    if reconfigure_all || !inspections_changed.is_empty() {
        for project in affected() {
            if !reconfigure_all && !inspections_changed.iter().any(|changed| Arc::ptr_eq(changed, &project)) {
                continue;
            }
            if (toolchain || appearance_locale)
                && let Some(bridge) = &project.kotlin_bridge
            {
                bridge.schedule();
            }
            let lsp = project.lsp.clone();
            host.runtime.spawn(async move { lsp.reconfigure().await });
        }
    }
    let roots_changed = key == "projectStructure"
        || key.starts_with("projectStructure.")
        || "languages.java.maven.autoDiscover".starts_with(key)
        || "languages.java.maven.unlinkedProjects".starts_with(key)
        || "languages.java.maven.linkedProjects".starts_with(key)
        || "languages.java.gradle.linkedProjects".starts_with(key)
        // The selected Android build variants decide which source sets are roots.
        || crate::android_env::affects_setting(key, "languages.android.buildVariants")
        // The linked sbt builds decide the index scope and the watchers.
        || "languages.sbt.linkedProjects".starts_with(key);
    // Content roots and excludes (files.exclude, ignored names, excluded folders) reach the
    // index and the watchers without reopening the project (the rescan runs in the background).
    if roots_changed || key == "files" || key.starts_with("files.") {
        let affected = affected();
        // A workspace open in another window may hold this project: its excluded folders apply there,
        // and that window hears of it only through this event (as when a member is attached).
        let holders: Vec<_> = match &current {
            Some(own) if roots_changed && project_scope => {
                host.projects().into_iter().filter(|p| p.member_excludes.read().contains_key(&own.root)).collect()
            }
            _ => Vec::new(),
        };
        // A global value reaches every project, and no project's settings_set answer reports it.
        let notify = roots_changed && !project_scope;
        host.runtime.spawn_blocking(move || {
            for project in affected {
                project.refresh_index_scope();
                // An added content root or linked module may be a repository of its own.
                if roots_changed {
                    project.refresh_repositories();
                }
                if notify {
                    project.sink.emit(IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
                }
            }
            for project in holders {
                project.invalidate_scans();
                project.refresh_index_scope();
                project.sink.emit(IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
            }
        });
    }
    if (key == "plugins" || key.starts_with("plugins."))
        && let Some(plugins) = host.plugin_host()
    {
        plugins.mcp_settings_changed(current.as_ref().filter(|_| project_scope).map(|p| p.root.as_path()));
    }
    let roots_changed = current.as_ref().filter(|_| roots_changed && project_scope).map(|p| p.root.clone().into());
    let settings = current.as_ref().map_or(settings, |p| p.settings.own());
    SettingsApplied {
        settings: host.with_settings_sync_password(host.with_proxy_password(settings)),
        project_scope,
        roots_changed,
    }
}

/// The project at `root` may have a new `.openidea/settings.toml`, changed outside the Settings
/// UI: by hand, by a `git pull` or by a tool. Applies it off the watcher's thread.
pub(crate) fn project_settings_file_changed(host: &Arc<Host>, root: &Path) {
    let (h, root) = (host.clone(), root.to_path_buf());
    host.runtime.spawn_blocking(move || {
        if let Some(project) = h.projects().into_iter().find(|p| p.root == root && !p.light) {
            apply_project_settings_file(&h, &project);
        }
    });
}

/// Applies each top-level key that changed in the project's settings file as `settings_set`
/// does (pushed to the language servers, a server restarted for a new environment, roots
/// refreshed), and tells the project's windows. The Settings UI's own writes are already in
/// effect; a file that isn't valid is logged and the settings in effect stay.
fn apply_project_settings_file(host: &Arc<Host>, project: &Arc<Project>) {
    let (before, after) = match project.settings.reload_project_file() {
        Ok(Some(change)) => change,
        Ok(None) => return,
        Err(e) => {
            tracing::warn!("{e}");
            return;
        }
    };
    apply_file_changes(host, project, &before, &after);
}

fn apply_file_changes(host: &Arc<Host>, project: &Arc<Project>, before: &Settings, after: &Settings) {
    let targets = |settings: &Settings| {
        if settings.deployment.auto_upload == ide_core::remote_settings::AutoUpload::Never {
            return Vec::new();
        }
        ide_remote::default_targets(settings)
            .iter()
            .filter_map(|id| ide_remote::service::server(settings, Some(id)).ok())
            .map(|mut server| {
                server.name.clear();
                server.web_url.clear();
                for mapping in &mut server.mappings {
                    mapping.web.clear();
                }
                server
            })
            .collect()
    };
    if targets(before) != targets(after) {
        project.sink.emit(IdeEvent::Notify {
            level: ide_core::event::NotifyLevel::Warning,
            title: "Automatic upload targets changed".into(),
            body: Some("Settings changed on disk. Check the default server and groups in Deployment settings.".into()),
        });
    }
    let (Ok(serde_json::Value::Object(old)), Ok(serde_json::Value::Object(new))) =
        (serde_json::to_value(before), serde_json::to_value(after))
    else {
        return;
    };
    let changed: Vec<&String> =
        new.iter().filter(|(key, value)| old.get(*key) != Some(value)).map(|(k, _)| k).collect();
    for key in changed {
        let variants_before = if crate::android_env::affects_setting(key, "languages.android.buildVariants") {
            vec![(project.root.clone(), before.languages.android.build_variants.clone())]
        } else {
            Vec::new()
        };
        let inspections_before =
            (key == "inspections" || key.starts_with("inspections.")).then(|| before.inspections.clone());
        let applied =
            apply_written(host, Some(project.clone()), true, key, after.clone(), variants_before, inspections_before);
        if let Some(window) = project.views.windows().first() {
            apply_setting(host, window, key);
        }
        project.sink.emit(IdeEvent::SettingsChanged { key: key.clone() });
        if let Some(root) = applied.roots_changed {
            project.sink.emit(IdeEvent::ProjectRootsChanged { root });
        }
    }
}

/// Applies a changed Project Structure no settings file holds (what plugins contribute) as
/// `settings_set` applies `projectStructure`: language servers, index scope, the windows' roots.
pub(crate) fn apply_contributed_structure(host: &Host, project: &Arc<Project>) {
    project.invalidate_scans();
    if let Some(bridge) = &project.kotlin_bridge {
        bridge.schedule();
    }
    let lsp = project.lsp.clone();
    host.runtime.spawn(async move { lsp.reconfigure().await });
    let project = project.clone();
    host.runtime.spawn_blocking(move || {
        project.refresh_index_scope();
        project.sink.emit(IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
    });
}

/// Reads the GitHub CLI (`gh`) keyring accounts and which account applies to `window`'s project.
#[command(trust = outside_restricted)]
pub async fn gh_project_account_status(
    host: &Arc<Host>,
    window: &str,
) -> IdeResult<crate::github_auth::GhProjectAccountStatus> {
    host.require_trust_if_project(window)?;
    let current = host.project(window).ok().filter(|p| !p.light);
    let global_account = host.global_settings.effective().vcs.github.account;
    host.blocking(move || match current {
        Some(project) => Ok(crate::github_auth::project_status(&project)),
        None => Ok(crate::github_auth::global_status(global_account)),
    })
    .await
}

/// Sets `vcs.github.account` for `window`'s project (or globally when no project is open),
/// updates the project's `GH_TOKEN` environment immediately, and returns the updated status.
#[command(trust = outside_restricted)]
pub async fn gh_set_project_account(
    host: &Arc<Host>,
    window: &str,
    account: String,
) -> IdeResult<crate::github_auth::GhProjectAccountStatus> {
    host.require_trust_if_project(window)?;
    let trimmed = account.trim().to_owned();
    if !trimmed.is_empty() && !crate::github_auth::is_valid_github_login(&trimmed) {
        return Err(ide_core::IdeError::invalid(format!("invalid GitHub account login: {trimmed}")));
    }
    let current = host.project(window).ok().filter(|p| !p.light);
    let scope = if current.is_some() { SettingsScope::Project } else { SettingsScope::Global };
    let json = serde_json::to_string(&trimmed).map_err(|e| ide_core::IdeError::internal(e.to_string()))?;
    set_settings(host, window, scope, "vcs.github.account", &json)?;
    let sink = host.window_sink(window);
    sink.emit(IdeEvent::SettingsChanged { key: "vcs.github.account".into() });
    let global_account = host.global_settings.effective().vcs.github.account;
    host.blocking(move || match current {
        Some(project) => Ok(crate::github_auth::project_status(&project)),
        None => Ok(crate::github_auth::global_status(global_account)),
    })
    .await
}

/// The projects in `folders` (Build tool files, solutions, Cargo / Go / Node manifests…), for the
/// workspace dialog's Add Projects. On the host the window's commands run on, so a remote window
/// lists the remote machine's folders. Cancel with `cancel_request(request)`.
#[command(trust = always)]
pub async fn workspace_discover_projects(
    host: &Host,
    request: RequestId,
    folders: Vec<PathBuf>,
) -> IdeResult<ide_workspace::project_discovery::ProjectDiscovery> {
    let cancel = host.begin_request(request);
    let result = host.blocking(move || ide_workspace::project_discovery::discover(folders, &cancel)).await;
    host.end_request(request);
    result
}

/// How New Workspace… ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(untagged)]
pub enum WorkspaceCreated {
    /// `workspace` is already stored there and was left as it is. `open`: a window has it, so it
    /// cannot be replaced.
    Exists { root: ide_core::IpcPath, workspace: ide_workspace::workspace::Workspace, open: bool },
    /// Keep the path result understood by older remote clients and returned by older hosts.
    Created(ide_core::IpcPath),
}

/// New Workspace…: writes a workspace of `projects` named `name` at `path`. One that is already
/// there is reported; with `replace` it gets the new name and projects unless a window has it.
#[command(trust = always)]
pub async fn workspace_create(
    host: &Arc<Host>,
    path: PathBuf,
    name: String,
    projects: Vec<PathBuf>,
    replace: Option<bool>,
) -> IdeResult<WorkspaceCreated> {
    let h = host.clone();
    host.blocking(move || {
        let result = create_workspace(&h, &path, &name, projects, replace.unwrap_or(false))?;
        // Clients that omit the argument expect an error for an existing workspace.
        if replace.is_none() && matches!(result, WorkspaceCreated::Exists { .. }) {
            return Err(ide_core::IdeError::invalid("This folder already contains a workspace"));
        }
        Ok(result)
    })
    .await
}

/// File › Rename Project…: the project's display name (title bar, recent projects); an empty
/// `name` restores the folder name.
#[command(trust = always, desktop_body = async)]
pub async fn project_rename(host: &Arc<Host>, window: &str, name: String) -> IdeResult<ProjectInfo> {
    let (h, window) = (host.clone(), window.to_owned());
    host.blocking(move || rename(&h, &window, &name).map(|project| info(&project))).await
}

/// Manage Workspace: renames the window's workspace and sets its projects.
#[command(trust = always, desktop_body = async)]
pub async fn workspace_update(
    host: &Arc<Host>,
    window: &str,
    name: String,
    projects: Vec<PathBuf>,
) -> IdeResult<ProjectInfo> {
    let (h, window) = (host.clone(), window.to_owned());
    host.blocking(move || save_workspace(&h, &window, &name, projects)).await
}

/// Attaches the trusted folder `path` to the window's project as a workspace member.
#[command(trust = always, desktop_body = async)]
pub async fn workspace_attach(host: &Arc<Host>, window: &str, path: PathBuf) -> IdeResult<ide_core::IpcPath> {
    let (h, window) = (host.clone(), window.to_owned());
    host.blocking(move || attach_workspace(&h, &window, &path)).await
}

ide_command::domain!(
    project:
    active_tasks,
    cancel_request,
    cancel_task,
    close_project,
    file_trust_set,
    file_trust_status,
    gh_project_account_status,
    gh_set_project_account,
    open_project,
    project_current,
    project_detect_icon,
    project_rename,
    project_roots,
    project_shared,
    project_trust_list,
    project_trust_remove_location,
    project_trust_set,
    project_trust_status,
    project_workspace_member_set,
    project_workspace_members,
    remote_idle_timeout_minutes,
    settings_get,
    settings_get_global,
    settings_deployment_layers,
    settings_project_blocked_commands,
    settings_project_has,
    settings_removed_theme,
    settings_set,
    settings_take_warnings,
    workspace_attach,
    workspace_create,
    workspace_discover_projects,
    workspace_update,
);

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn settings_warnings_are_claimed_once_across_windows() {
        let tmp = tempfile::tempdir().unwrap();
        let config = crate::HostConfig::for_test(tmp.path());
        std::fs::create_dir_all(&config.config_dir).unwrap();
        std::fs::write(config.config_dir.join("settings.toml"), "terminal.maxFps = 30").unwrap();
        let host = Arc::new(Host::new(config));
        assert_eq!(settings_take_warnings(&host, "main").unwrap().len(), 1);
        assert!(settings_take_warnings(&host, "other").unwrap().is_empty());
        for name in ["one", "two"] {
            let root = tmp.path().join(name);
            std::fs::create_dir_all(root.join(".openidea")).unwrap();
            std::fs::write(root.join(".openidea/settings.toml"), "editor.tabSize = false").unwrap();
            open_project(&host, "main", root).await.unwrap();
            let warnings = settings_take_warnings(&host, "main").unwrap();
            assert_eq!(warnings.len(), 1);
            assert_eq!(warnings[0].scope, SettingsScope::Project);
            assert!(settings_take_warnings(&host, "main").unwrap().is_empty());
            close_project(&host, "main");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn agent_idle_release_setting_updates_project_agents_and_is_global_only() {
        let tmp = tempfile::tempdir().unwrap();
        let config = crate::HostConfig::for_test(tmp.path());
        std::fs::create_dir_all(&config.config_dir).unwrap();
        let root1 = tmp.path().join("proj1");
        let root2 = tmp.path().join("proj2");
        std::fs::create_dir_all(&root1).unwrap();
        std::fs::create_dir_all(&root2).unwrap();
        let host = Arc::new(Host::new(config));
        open_project(&host, "main", root1.clone()).await.unwrap();
        open_project(&host, "second", root2).await.unwrap();

        let project1 = host.project("main").unwrap();
        let project2 = host.project("second").unwrap();
        assert_eq!(project1.agents.idle_release_delay(), Some(std::time::Duration::from_secs(5 * 60)));
        assert_eq!(project2.agents.idle_release_delay(), Some(std::time::Duration::from_secs(5 * 60)));

        // Project scope is rejected (USER_ONLY).
        assert!(
            settings_set(&host, "main", SettingsScope::Project, "agents.idleReleaseMinutes".into(), "0".into())
                .await
                .is_err()
        );
        assert_eq!(project1.agents.idle_release_delay(), Some(std::time::Duration::from_secs(5 * 60)));

        // Global scope updates every open project window immediately, including 0 (off) and clamping.
        settings_set(&host, "main", SettingsScope::Global, "agents.idleReleaseMinutes".into(), "0".into())
            .await
            .unwrap();
        assert_eq!(project1.agents.idle_release_delay(), None);
        assert_eq!(project2.agents.idle_release_delay(), None);

        settings_set(&host, "main", SettingsScope::Global, "agents.idleReleaseMinutes".into(), "30".into())
            .await
            .unwrap();
        assert_eq!(project1.agents.idle_release_delay(), Some(std::time::Duration::from_secs(30 * 60)));
        assert_eq!(project2.agents.idle_release_delay(), Some(std::time::Duration::from_secs(30 * 60)));

        settings_set(&host, "main", SettingsScope::Global, "agents.idleReleaseMinutes".into(), "5000".into())
            .await
            .unwrap();
        assert_eq!(project1.agents.idle_release_delay(), Some(std::time::Duration::from_secs(1440 * 60)));
        assert_eq!(project2.agents.idle_release_delay(), Some(std::time::Duration::from_secs(1440 * 60)));

        // Headless and chat automation managers also pick up global changes and survive adoption into a window.
        let headless_root = tmp.path().join("headless");
        std::fs::create_dir_all(&headless_root).unwrap();
        let headless_mgr = host.automations.test_headless_agents(&host, &headless_root).unwrap();
        let chat_mgr = host.automations.test_chat_agents(&host).unwrap();
        assert_eq!(headless_mgr.idle_release_delay(), Some(std::time::Duration::from_secs(1440 * 60)));
        assert_eq!(chat_mgr.idle_release_delay(), Some(std::time::Duration::from_secs(1440 * 60)));
        settings_set(&host, "main", SettingsScope::Global, "agents.idleReleaseMinutes".into(), "15".into())
            .await
            .unwrap();
        assert_eq!(headless_mgr.idle_release_delay(), Some(std::time::Duration::from_secs(15 * 60)));
        assert_eq!(chat_mgr.idle_release_delay(), Some(std::time::Duration::from_secs(15 * 60)));

        open_project(&host, "third", headless_root).await.unwrap();
        let project3 = host.project("third").unwrap();
        assert_eq!(project3.agents.idle_release_delay(), Some(std::time::Duration::from_secs(15 * 60)));
        settings_set(&host, "main", SettingsScope::Global, "agents.idleReleaseMinutes".into(), "0".into())
            .await
            .unwrap();
        assert_eq!(project3.agents.idle_release_delay(), None);

        close_project(&host, "third");
        close_project(&host, "second");
        close_project(&host, "main");
    }
}
