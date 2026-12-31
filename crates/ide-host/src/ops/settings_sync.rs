//! Settings › Settings Sync › Sync Now: merges this machine's IDE settings with the ones in the
//! user's settings repository, pushes the result and applies it here.

use crate::Host;
use crate::settings_webdav::{WebdavRemote, WebdavStore};
use ide_core::error::ErrorKind;
use ide_core::settings::SettingsSyncBackend;
use ide_core::{IdeError, IdeResult};
use ide_vcs::settings_repo::{SettingsBranch, SettingsRepo};
use ide_workspace::settings_sync::{self as sync, CATEGORIES, STORAGE_CATEGORIES};
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use specta::Type;
use std::collections::BTreeMap;

/// How the first sync with a repository that already holds settings treats them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SettingsSyncMode {
    Merge,
    /// The repository's settings replace this machine's.
    ReplaceLocal,
    /// This machine's settings replace the repository's.
    ReplaceRemote,
}

/// The user's answer to [`SettingsSyncResult::needs_choice`], or an overwrite chosen in
/// Settings Sync, and the repository it is about.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSyncAnswer {
    pub mode: SettingsSyncMode,
    /// [`SettingsSyncResult::target`] of the question; empty names the repository configured
    /// now, as an overwrite chosen against the current settings does.
    pub target: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSyncResult {
    /// The repository holds settings this machine never synced with: sync again with a mode.
    pub needs_choice: bool,
    /// With [`Self::needs_choice`]: which repository was asked about, for the answer to name.
    pub target: Option<String>,
    /// Settings both sides changed, where this machine's value replaced the repository's.
    pub overwritten: Vec<String>,
    /// This machine's global settings changed.
    pub settings_changed: bool,
    /// Frontend storage categories that changed here: category → all its entries now.
    pub storage: BTreeMap<String, BTreeMap<String, String>>,
    /// Plugins other computers have and this one does not: id → name.
    pub plugins_elsewhere: BTreeMap<String, String>,
}

type Storage = BTreeMap<String, BTreeMap<String, String>>;

/// One sync at a time, whichever window asks: they share the clone and the settings file.
static RUNNING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The store the settings repository lives in: a Git repository or a WebDAV collection.
/// Both read and write only the files Settings Sync owns, and report a repository that
/// moved on since the fetch as `OutOfSync`.
enum Backend {
    Git(SettingsRepo),
    Webdav(WebdavStore),
}

/// What a fetch read: the files, and the version a publish must still match.
struct Remote {
    files: BTreeMap<String, String>,
    version: Version,
}

enum Version {
    Git(SettingsBranch),
    Webdav(WebdavRemote),
}

impl Backend {
    fn fetch(&self, names: &[String]) -> IdeResult<Remote> {
        match self {
            Self::Git(repo) => {
                let branch = repo.fetch()?;
                let files = match &branch.commit {
                    Some(commit) => repo.files(commit, names)?,
                    None => BTreeMap::new(),
                };
                Ok(Remote { files, version: Version::Git(branch) })
            }
            Self::Webdav(store) => {
                let remote = store.fetch(names)?;
                Ok(Remote { files: remote.files.clone(), version: Version::Webdav(remote) })
            }
        }
    }

    /// The files this machine last synced with: the base of the three-way merge.
    fn base_files(&self, names: &[String]) -> IdeResult<Option<BTreeMap<String, String>>> {
        match self {
            Self::Git(repo) => repo.synced().map(|commit| repo.files(&commit, names)).transpose(),
            Self::Webdav(store) => Ok(store.base()),
        }
    }

    /// Writes `files` and records them as the merge base.
    fn publish(&self, remote: &Remote, files: &BTreeMap<String, String>) -> IdeResult<()> {
        match (self, &remote.version) {
            (Self::Git(repo), Version::Git(branch)) => repo.publish(branch, files, "Sync settings").map(drop),
            (Self::Webdav(store), Version::Webdav(state)) => store.publish(state, files),
            _ => Err(IdeError::internal("settings sync backend mismatch")),
        }
    }

    /// Records the fetched files as the merge base without writing anything.
    fn mark_synced(&self, remote: &Remote) -> IdeResult<()> {
        match (self, &remote.version) {
            (Self::Git(repo), Version::Git(branch)) => match &branch.commit {
                Some(commit) => repo.mark_synced(commit),
                None => Ok(()),
            },
            (Self::Webdav(store), Version::Webdav(_)) => store.mark_synced(&remote.files),
            _ => Err(IdeError::internal("settings sync backend mismatch")),
        }
    }

    /// Settings › Settings Sync › Test Connection. Git reads the repository; WebDAV creates
    /// its `openidea/` folder, so a server that refuses the write is reported here too.
    fn test_connection(&self, names: &[String]) -> IdeResult<()> {
        match self {
            Self::Git(_) => self.fetch(names).map(drop),
            Self::Webdav(store) => store.test_connection(),
        }
    }
}

/// The repository of the settings, the categories that sync, and which repository it is (see
/// [`SettingsSyncResult::target`]).
fn repository(host: &Host, prompts: bool) -> IdeResult<Option<(Backend, Vec<&'static str>, String)>> {
    let config = host.global_settings.effective().settings_sync;
    let (backend, target) = match config.backend {
        SettingsSyncBackend::Git => {
            let url = config.repository.trim();
            if url.is_empty() {
                return Ok(None);
            }
            let folder = ide_vcs::settings_repo::settings_folder(&config.repository_folder)?;
            let repo = SettingsRepo::open(&host.data_dir.join("settings-sync"), url, &folder, prompts)?;
            (Backend::Git(repo), format!("git {url}\n{folder}"))
        }
        SettingsSyncBackend::Webdav => {
            let url = config.webdav_url.trim();
            if url.is_empty() {
                return Ok(None);
            }
            let store = WebdavStore::open(
                &host.data_dir.join("settings-sync-webdav"),
                url,
                &config.webdav_username,
                host.settings_sync_webdav_password(),
            )?;
            let target = format!("webdav {}", store.identity());
            (Backend::Webdav(store), target)
        }
    };
    Ok(Some((backend, CATEGORIES.into_iter().filter(|c| sync::enabled(&config, c)).collect(), target)))
}

/// What `category` syncs of this computer's settings `layer` and frontend `storage`.
fn local_value(category: &str, layer: &Json, storage: &Storage) -> Json {
    if STORAGE_CATEGORIES.contains(&category) {
        let entries = storage.get(category).into_iter().flatten();
        sync::clean(category, &Json::Object(entries.map(|(k, v)| (k.clone(), Json::String(v.clone()))).collect()))
    } else {
        sync::clean(category, layer)
    }
}

/// Whether this computer's settings or plugin list differ from what it last synced. Reads only the local
/// clone, so an automatic sync after a change that does not sync (a project setting) stays off
/// the network.
pub fn has_local_changes(host: &Host, storage: &Storage) -> IdeResult<bool> {
    let _running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    let Some((backend, enabled, _)) = repository(host, false)? else { return Ok(false) };
    let mut names: Vec<String> = enabled.iter().map(|c| sync::file_name(c)).collect();
    names.push(sync::PLUGINS_FILE.into());
    let Some(files) = backend.base_files(&names)? else { return Ok(true) };
    if host.global_settings.effective().settings_sync.plugins
        && let Some((text, _)) = merge_plugins(&files, &machine_id(host)?, storage)
        && files.get(sync::PLUGINS_FILE) != Some(&text)
    {
        return Ok(true);
    }
    let layer = host.global_settings.global_layer()?;
    let empty = Json::Object(Default::default());
    Ok(enabled.iter().any(|c| local_value(c, &layer, storage) != sync::from_files(&files, c).unwrap_or(empty.clone())))
}

/// Settings › Settings Sync › Test Connection: checks the configured repository with the
/// credentials this machine has. Git reads it; WebDAV also creates its sync folder, so a
/// read-only path is reported here rather than only on Sync Now.
pub fn test_connection(host: &Host) -> IdeResult<()> {
    let Some((backend, _, _)) = repository(host, false)? else {
        return Err(IdeError::invalid("choose a settings repository first"));
    };
    let names: Vec<String> = CATEGORIES.iter().map(|c| sync::file_name(c)).collect();
    backend.test_connection(&names)
}

/// `storage`: the frontend's syncable entries by category (`templates`, `macros`, `ui`), and
/// the installed plugins (`plugins`: id → name).
/// `answer`: `None` unless the user answered [`SettingsSyncResult::needs_choice`] or chose an
/// overwrite in Settings Sync.
/// `interactive`: whether git may ask for credentials (Sync Now) or must use saved ones.
pub fn sync_now(
    host: &Host,
    storage: &Storage,
    answer: Option<SettingsSyncAnswer>,
    interactive: bool,
) -> IdeResult<SettingsSyncResult> {
    let _running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    let Some((backend, enabled, target)) = repository(host, interactive)? else {
        return Err(IdeError::invalid("choose a settings repository first"));
    };
    // The answer was about the repository the question named; another one gets its own question.
    // An empty target names the repository configured now: Settings Sync's overwrite entries.
    if answer.as_ref().is_some_and(|a| !a.target.is_empty() && a.target != target) {
        return Err(IdeError::invalid(
            "The settings repository changed since you were asked. Sync again to answer for this one.",
        ));
    }
    let mode = answer.map(|a| a.mode);
    let machine = host.global_settings.effective().settings_sync.plugins.then(|| machine_id(host)).transpose()?;
    let sync = |mode| sync_once(host, &backend, &enabled, &target, storage, machine.as_deref(), mode);
    match sync(mode) {
        // Another machine pushed in between: merge with its settings too.
        Err(e) if e.kind == ErrorKind::OutOfSync => sync(mode),
        result => result,
    }
}

/// [`sync::merge_plugins`] of the plugin list in `files` with this computer's from `storage`.
fn merge_plugins(
    files: &BTreeMap<String, String>,
    machine: &str,
    storage: &Storage,
) -> Option<(String, BTreeMap<String, String>)> {
    let local = storage.get("plugins").cloned().unwrap_or_default();
    sync::merge_plugins(files.get(sync::PLUGINS_FILE).map(String::as_str), machine, &local)
}

/// This computer's id in the repository's plugin list: random, kept in the data directory.
fn machine_id(host: &Host) -> IdeResult<String> {
    let file = host.data_dir.join("settings-sync-id");
    match std::fs::read_to_string(&file) {
        Ok(id) if !id.trim().is_empty() => Ok(id.trim().to_owned()),
        _ => {
            let id = uuid::Uuid::new_v4().to_string();
            ide_vfs::write_atomic(&file, id.as_bytes())?;
            Ok(id)
        }
    }
}

fn sync_once(
    host: &Host,
    backend: &Backend,
    enabled: &[&str],
    target: &str,
    storage: &Storage,
    machine: Option<&str>,
    mode: Option<SettingsSyncMode>,
) -> IdeResult<SettingsSyncResult> {
    let mut names: Vec<String> = CATEGORIES.iter().map(|c| sync::file_name(c)).collect();
    names.push(sync::PLUGINS_FILE.into());
    let remote_state = backend.fetch(&names)?;
    let remote_files = remote_state.files.clone();
    let base_files = backend.base_files(&names)?;
    if base_files.is_none() && mode.is_none() && enabled.iter().any(|c| remote_files.contains_key(&sync::file_name(c)))
    {
        return Ok(SettingsSyncResult { needs_choice: true, target: Some(target.to_owned()), ..Default::default() });
    }
    let layer = host.global_settings.global_layer()?;
    let mut result = SettingsSyncResult::default();
    let mut files = remote_files.clone();
    let mut layer_changes = Vec::new();
    for &category in enabled {
        let local = local_value(category, &layer, storage);
        let remote = sync::from_files(&remote_files, category);
        let name = sync::file_name(category);
        // A file that can't be read says nothing about the settings: only this computer's
        // replacing the repository's may overwrite it.
        if remote.is_none() && remote_files.contains_key(&name) && mode != Some(SettingsSyncMode::ReplaceRemote) {
            return Err(IdeError::invalid(format!(
                "{name} in the settings repository is not valid; fix or delete it, then sync again"
            )));
        }
        let merged = match mode {
            Some(SettingsSyncMode::ReplaceLocal) => remote.unwrap_or_else(|| local.clone()),
            Some(SettingsSyncMode::ReplaceRemote) => local.clone(),
            Some(SettingsSyncMode::Merge) | None => {
                // A deleted file is not a removal of every setting: without it there is no base.
                let base = remote.as_ref().and(base_files.as_ref()).and_then(|files| sync::from_files(files, category));
                sync::merge3(base.as_ref(), Some(&local), remote.as_ref(), &mut Vec::new(), &mut result.overwritten)
                    .unwrap_or_else(|| Json::Object(Default::default()))
            }
        };
        files.insert(sync::file_name(category), sync::to_file(&merged));
        if merged == local {
            continue;
        }
        if STORAGE_CATEGORIES.contains(&category) {
            let entries = serde_json::from_value(merged).map_err(|e| IdeError::internal(e.to_string()))?;
            result.storage.insert(category.to_owned(), entries);
        } else {
            layer_changes.extend(sync::local_changes(&layer, category, &local, &merged));
        }
    }
    if let Some(machine) = machine {
        match merge_plugins(&remote_files, machine, storage) {
            Some((text, elsewhere)) => {
                files.insert(sync::PLUGINS_FILE.into(), text);
                result.plugins_elsewhere = elsewhere;
            }
            None => {
                tracing::warn!("{} in the settings repository can't be read: plugins don't sync", sync::PLUGINS_FILE)
            }
        }
    }
    // Check before anything leaves this machine that the merged settings load here.
    host.global_settings.apply_global_changes(&layer_changes, false)?;
    if files != remote_files {
        backend.publish(&remote_state, &files)?;
    } else {
        backend.mark_synced(&remote_state)?;
    }
    if !layer_changes.is_empty() {
        host.global_settings.apply_global_changes(&layer_changes, true)?;
        result.settings_changed = true;
    }
    Ok(result)
}

const PASSWORD_KEY: &str = "webdav";

impl Host {
    /// `settings` with the saved WebDAV password filled in, as the Settings dialog edits it.
    pub fn with_settings_sync_password(
        &self,
        mut settings: ide_core::settings::Settings,
    ) -> ide_core::settings::Settings {
        let session = || self.settings_sync_session_password.lock().clone();
        if let Some(password) = session().or_else(|| self.settings_sync_password.get(PASSWORD_KEY)) {
            settings.settings_sync.webdav_password = password;
        }
        settings
    }

    /// The saved WebDAV password, for opening the store.
    pub(crate) fn settings_sync_webdav_password(&self) -> Option<String> {
        self.settings_sync_session_password.lock().clone().or_else(|| self.settings_sync_password.get(PASSWORD_KEY))
    }

    /// Takes the WebDAV password out of a settings write of `key` and saves it in the
    /// credential store. Returns the value left to write, `None` when nothing is.
    pub(crate) fn take_settings_sync_password(
        &self,
        key: &str,
        mut value: serde_json::Value,
    ) -> IdeResult<Option<serde_json::Value>> {
        let password = match key {
            "settingsSync.webdavPassword" => Some(value.take()),
            "settingsSync" => value.as_object_mut().and_then(|o| o.remove("webdavPassword")),
            _ => return Ok(Some(value)),
        };
        if let Some(password) = password {
            let password = password.as_str().filter(|p| !p.is_empty());
            let mut session = self.settings_sync_session_password.lock();
            *session = None;
            match password {
                Some(p) => {
                    if let Err(e) = self.settings_sync_password.set(PASSWORD_KEY, p) {
                        tracing::warn!("the WebDAV password is kept for this session only: {}", e.message);
                        *session = Some(p.to_owned());
                    }
                }
                None => self.settings_sync_password.delete(PASSWORD_KEY),
            }
        }
        Ok((key != "settingsSync.webdavPassword").then_some(value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::settings::Settings;
    use ide_ssh::secrets::testing::use_memory_store;
    use ide_workspace::settings::SettingsScope;

    #[tokio::test]
    async fn the_webdav_password_is_saved_outside_the_settings_file() {
        use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(crate::HostConfig::for_test(tmp.path()));

        let left =
            host.take_settings_sync_password("settingsSync.webdavPassword", serde_json::json!("s3cret")).unwrap();
        assert_eq!(left, None, "the password never reaches the settings file");
        assert_eq!(host.with_settings_sync_password(Settings::default()).settings_sync.webdav_password, "s3cret");
        assert!(
            !std::fs::read_to_string(tmp.path().join("data/settings-sync-password.json")).unwrap().contains("s3cret")
        );

        // A whole-section write carries the password too.
        let left = host
            .take_settings_sync_password("settingsSync", serde_json::json!({"webdavPassword": "n3w", "auto": false}))
            .unwrap()
            .unwrap();
        assert_eq!(left, serde_json::json!({"auto": false}));
        assert_eq!(host.with_settings_sync_password(Settings::default()).settings_sync.webdav_password, "n3w");

        // An empty password forgets the saved one.
        host.take_settings_sync_password("settingsSync.webdavPassword", serde_json::json!("")).unwrap();
        assert_eq!(host.with_settings_sync_password(Settings::default()).settings_sync.webdav_password, "");

        // Other keys pass through untouched.
        let value = serde_json::json!("https://dav.example.com/dav");
        assert_eq!(host.take_settings_sync_password("settingsSync.webdavUrl", value.clone()).unwrap(), Some(value));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_connection_reads_the_collection_with_the_saved_password() {
        use_memory_store();
        let server = crate::settings_webdav::testing::Server::start(true, Some(("user@example.com", "right"))).await;
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("a");
        std::fs::create_dir_all(dir.join("config")).unwrap();
        std::fs::write(
            dir.join("config/settings.toml"),
            format!(
                "[settingsSync]\nbackend = \"webdav\"\nwebdavUrl = {:?}\nwebdavUsername = \"user@example.com\"\n",
                server.url
            ),
        )
        .unwrap();
        let host = std::sync::Arc::new(Host::new(crate::HostConfig::for_test(&dir)));

        // Without a password the server refuses; the saved one opens the collection.
        let err = tokio::task::spawn_blocking({
            let host = host.clone();
            move || test_connection(&host).err().unwrap()
        })
        .await
        .unwrap();
        assert_ne!(err.kind, ErrorKind::OutOfSync);
        host.take_settings_sync_password("settingsSync.webdavPassword", serde_json::json!("right")).unwrap();
        tokio::task::spawn_blocking(move || test_connection(&host).unwrap()).await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_machines_sync_through_a_webdav_collection() {
        use_memory_store();
        let server = crate::settings_webdav::testing::Server::start(true, None).await;
        let tmp = tempfile::tempdir().unwrap();
        let machine = |name: &str, settings: &str| {
            let dir = tmp.path().join(name);
            std::fs::create_dir_all(dir.join("config")).unwrap();
            std::fs::write(
                dir.join("config/settings.toml"),
                format!("[settingsSync]\nbackend = \"webdav\"\nwebdavUrl = {:?}\n{settings}", server.url),
            )
            .unwrap();
            Host::new(crate::HostConfig { local_data_dir: dir.join("local"), ..crate::HostConfig::for_test(&dir) })
        };
        let a = std::sync::Arc::new(machine("a", "[editor]\nfontSize = 15\n"));
        let b = std::sync::Arc::new(machine("b", "[editor]\ntabSize = 2\n"));

        // A pushes first; B finds settings it never synced with and is asked.
        let first = tokio::task::spawn_blocking({
            let a = a.clone();
            move || sync_now(&a, &Storage::new(), None, false)
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(first, SettingsSyncResult::default());
        let asked = tokio::task::spawn_blocking({
            let b = b.clone();
            move || sync_now(&b, &Storage::new(), None, false)
        })
        .await
        .unwrap()
        .unwrap();
        assert!(asked.needs_choice);
        // The same directory written another way is still the one asked about; another user is not.
        let url = server.url.trim_end_matches('/').to_owned();
        b.global_settings.set(SettingsScope::Global, "settingsSync.webdavUrl", url.clone().into()).unwrap();
        b.global_settings.set(SettingsScope::Global, "settingsSync.webdavUsername", "other".into()).unwrap();
        let refused = tokio::task::spawn_blocking({
            let b = b.clone();
            let target = asked.target.clone().unwrap();
            move || {
                sync_now(&b, &Storage::new(), Some(SettingsSyncAnswer { mode: SettingsSyncMode::Merge, target }), false)
            }
        })
        .await
        .unwrap()
        .unwrap_err();
        assert!(refused.message.contains("changed since you were asked"), "{}", refused.message);
        b.global_settings.set(SettingsScope::Global, "settingsSync.webdavUsername", "".into()).unwrap();
        let merged = tokio::task::spawn_blocking({
            let b = b.clone();
            let target = asked.target.clone().unwrap();
            move || {
                sync_now(&b, &Storage::new(), Some(SettingsSyncAnswer { mode: SettingsSyncMode::Merge, target }), false)
            }
        })
        .await
        .unwrap()
        .unwrap();
        assert!(merged.settings_changed);
        let settings = b.global_settings.effective();
        assert_eq!((settings.editor.font_size, settings.editor.tab_size), (15.0, 2));

        // Nothing changed since: a quiet check stays off the network and reports no changes.
        let changed =
            tokio::task::spawn_blocking(move || has_local_changes(&b, &Storage::new())).await.unwrap().unwrap();
        assert!(!changed);
    }
}
