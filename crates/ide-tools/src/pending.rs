//! Updates downloaded ahead of their install (Settings › Updates › Download language server
//! updates automatically): kept in `<tools>/.updates/<name>/` until the tool is installed again,
//! which then takes them instead of downloading.

use crate::registry::{self, Method, ToolSpec};
use crate::{Emit, InstallEvent, InstallGuard, ToolUpdate, Tools, fetch_verified, sources, vue};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const PENDING: &str = "pending.json";

/// What was downloaded: the release archive (`download` next to this file) or, for npm, the
/// version whose packages the package manager's cache now holds.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct DownloadedUpdate {
    pub version: String,
    /// The release asset's file name and address; empty for npm.
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub url: String,
    /// Digest of the verified archive, to detect corruption between download and install.
    #[serde(default)]
    pub sha256: String,
}

impl Tools {
    fn updates_dir(&self, name: &str) -> PathBuf {
        self.root.join(".updates").join(name)
    }

    pub(crate) fn update_guard(&self, name: &str) -> IdeResult<InstallGuard> {
        InstallGuard::acquire(&format!("update-{}", self.updates_dir(name).display()))
    }

    fn read_downloaded(&self, name: &str) -> Option<DownloadedUpdate> {
        serde_json::from_slice(&std::fs::read(self.updates_dir(name).join(PENDING)).ok()?).ok()
    }

    pub(crate) fn drop_downloaded_update(&self, name: &str) {
        let _ = std::fs::remove_dir_all(self.updates_dir(name));
    }

    /// The update downloaded for `spec`, when it is newer than the installed version and
    /// installing with `method` can take it.
    pub(crate) fn downloaded_update(&self, spec: &ToolSpec, method: Method) -> Option<DownloadedUpdate> {
        if spec.name == vue::SERVER && self.vue_release() != "latest" {
            return None;
        }
        let update = self.read_downloaded(spec.name)?;
        let current = self.installed_version(spec, method)?;
        let usable = match method {
            Method::Release { .. } => self.updates_dir(spec.name).join("download").is_file(),
            Method::Npm { .. } => true,
            _ => false,
        };
        (usable && ide_core::updates::is_newer(&update.version, &current)).then_some(update)
    }

    /// The updates downloaded ahead that installing would take now. Downloads made stale by an
    /// install since (or for a tool removed since) are deleted.
    pub fn downloaded_updates(&self) -> Vec<ToolUpdate> {
        let Ok(entries) = std::fs::read_dir(self.root.join(".updates")) else { return Vec::new() };
        let mut updates = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // Another window may be writing the archive before pending.json exists.
            let Ok(_guard) = self.update_guard(&name) else { continue };
            let found = registry::find(&name).and_then(|spec| {
                let method = self.install_method(spec);
                let update = self.downloaded_update(spec, method)?;
                Some(ToolUpdate {
                    name: name.clone(),
                    current: self.installed_version(spec, method)?,
                    latest: update.version,
                })
            });
            match found {
                Some(update) => updates.push(update),
                None => self.drop_downloaded_update(&name),
            }
        }
        updates.sort_by(|a, b| a.name.cmp(&b.name));
        updates
    }

    /// Downloads the newer version of `name`, without installing it: the next install takes it.
    /// `None` when the installed version is the latest, or `name` was not installed by the IDE
    /// from a source that can tell (release downloads and npm packages).
    pub fn download_update(&self, name: &str, cancel: &CancellationToken, emit: Emit) -> IdeResult<Option<ToolUpdate>> {
        let spec = registry::find(name).ok_or_else(|| IdeError::not_found(format!("unknown tool `{name}`")))?;
        let tools = self.for_tool(spec);
        let _guard = tools.update_guard(name)?;
        tools.download_update_for(spec, cancel, emit)
    }

    fn download_update_for(
        &self,
        spec: &ToolSpec,
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<Option<ToolUpdate>> {
        if spec.name == vue::SERVER && self.vue_release() != "latest" {
            return Ok(None);
        }
        let method = self.install_method(spec);
        let Some(current) = self.installed_version(spec, method) else { return Ok(None) };
        let found = |version: String| ToolUpdate { name: spec.name.into(), current: current.clone(), latest: version };
        if let Some(update) = self.downloaded_update(spec, method) {
            match self.latest_version(method, cancel)? {
                Some(latest) if ide_core::updates::is_newer(&latest, &update.version) => {}
                _ => return Ok(Some(found(update.version))),
            }
        }
        let dir = self.updates_dir(spec.name);
        let _ = std::fs::remove_dir_all(&dir);
        let downloaded = match method {
            Method::Release { source, assets, .. } => {
                let http = self.http()?;
                let dl = self.resolve_release(&http, source, assets, cancel)?;
                if !ide_core::updates::is_newer(&dl.version, &current) {
                    return Ok(None);
                }
                emit(InstallEvent::Line { text: format!("Downloading {} ({})", dl.name, dl.url) });
                std::fs::create_dir_all(&dir)?;
                let result = fetch_verified(&self.downloads, &http, &dl, &dir, cancel, emit);
                result.and_then(|archive| {
                    Ok(DownloadedUpdate {
                        version: dl.version,
                        name: dl.name,
                        url: dl.url,
                        sha256: sources::sha256_file(&archive)?,
                    })
                })
            }
            Method::Npm { packages } => {
                let Some(latest) = self.latest_version(method, cancel)? else { return Ok(None) };
                if !ide_core::updates::is_newer(&latest, &current) {
                    return Ok(None);
                }
                // Installing into a scratch folder fills the package manager's cache with the
                // package and its dependencies; the install then takes them from there.
                let scratch = dir.join("npm");
                let primary = format!("{}@{latest}", packages[0]);
                let mut packages = packages.to_vec();
                packages[0] = &primary;
                let result = self.install_npm_into(&scratch, &packages, false, cancel, emit);
                let _ = std::fs::remove_dir_all(&scratch);
                result.map(|()| DownloadedUpdate {
                    version: latest,
                    name: String::new(),
                    url: String::new(),
                    sha256: String::new(),
                })
            }
            _ => return Ok(None),
        };
        match downloaded {
            Ok(update) => {
                std::fs::write(dir.join(PENDING), serde_json::to_vec_pretty(&update).unwrap_or_default())?;
                emit(InstallEvent::Line {
                    text: format!(
                        "{} {} downloaded; it is installed the next time OpenIDEA starts",
                        spec.display, update.version
                    ),
                });
                Ok(Some(found(update.version)))
            }
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                Err(e)
            }
        }
    }

    /// Installs the release archive downloaded ahead for `spec`.
    pub(crate) fn install_downloaded_release(
        &self,
        spec: &ToolSpec,
        update: &DownloadedUpdate,
        locate: &[&str],
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<()> {
        emit(InstallEvent::Line { text: format!("Installing {} {} downloaded earlier", update.name, update.version) });
        let dir = self.updates_dir(spec.name);
        if sources::sha256_file(&dir.join("download"))? != update.sha256 {
            return Err(IdeError::new(crate::ErrorKind::Io, "downloaded update checksum mismatch"));
        }
        let dl = sources::Download {
            version: update.version.clone(),
            name: update.name.clone(),
            url: update.url.clone(),
            size: None,
            sha256: None,
            checksum_url: None,
        };
        self.unpack_release(spec, &dl, &dir.join("download"), locate, &dir, cancel, emit)
    }
}
