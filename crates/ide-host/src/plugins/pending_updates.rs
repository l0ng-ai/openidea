//! Plugin updates downloaded ahead (System Settings › Updates › Plugins › Download updates
//! automatically): the checked package waits in `<plugins>/.updates/<id>/package` until the
//! IDE starts again, when the UI installs it ([`PluginHost::downloaded_plugin_updates`]).

use super::{DownloadedPluginUpdate, PluginHost, install};
use ide_core::{IdeError, IdeResult};
use ide_extension::Manifest;
use ide_extension::package;
use parking_lot::Mutex;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const UPDATES: &str = ".updates";
const PENDING: &str = "pending.json";
const PACKAGE: &str = "package";

/// Downloads and listings one at a time: two windows never write the same folder.
static UPDATES_LOCK: Mutex<()> = Mutex::new(());

/// What was downloaded: the version, and the digest of the unpacked package when it was checked.
#[derive(Serialize, Deserialize)]
struct Pending {
    version: String,
    digest: String,
}

impl PluginHost {
    fn updates_dir(&self, id: &str) -> PathBuf {
        self.plugins_dir.join(UPDATES).join(id)
    }

    /// Downloads the marketplace's newer version of the installed plugin `id` and keeps it,
    /// checked against the index, for the next start. `None` when the marketplace offers no
    /// update of `id`, or one that needs other plugins installed or updated with it: that takes
    /// the install page. An update already downloaded is not downloaded again.
    pub fn download_plugin_update(&self, id: &str) -> IdeResult<Option<DownloadedPluginUpdate>> {
        let Some(offer) = self.market_plugins().into_iter().find(|p| p.entry.id == id && p.is_update()) else {
            return Ok(None);
        };
        if self.market_install_set(id, &[])?.plugins.len() != 1 {
            return Ok(None);
        }
        let _lock = UPDATES_LOCK.lock();
        if let Some(kept) = self.downloaded_update(id)
            && kept.version == offer.entry.version
        {
            return Ok(Some(kept));
        }
        let unpacked = self.download_market_plugin(id)?;
        let preview = self.unpacked_packages.lock().remove(&unpacked);
        let dir = self.updates_dir(id);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        let package = dir.join(PACKAGE);
        // The preview's folder moves: dropping it afterwards finds nothing left to remove.
        let moved = std::fs::rename(&unpacked, &package);
        drop(preview);
        moved?;
        let version = Manifest::load(&package).map_err(IdeError::invalid)?.version;
        let files = self.package_files_in(&package)?;
        let digest = package::package_digest(&package, &files)?;
        let json =
            serde_json::to_vec_pretty(&Pending { version, digest }).map_err(|e| IdeError::internal(e.to_string()))?;
        std::fs::write(dir.join(PENDING), json)?;
        Ok(self.downloaded_update(id))
    }

    /// The plugin updates downloaded ahead that are still updates: newer than the installed
    /// version, intact and not revoked. The others are removed. Waits for the plugins to load.
    pub fn downloaded_plugin_updates(&self) -> Vec<DownloadedPluginUpdate> {
        let _loaded = self.lifecycle.lock();
        let _lock = UPDATES_LOCK.lock();
        let Ok(entries) = std::fs::read_dir(self.plugins_dir.join(UPDATES)) else { return Vec::new() };
        let mut updates: Vec<_> =
            entries.flatten().filter_map(|e| self.downloaded_update(&e.file_name().to_string_lossy())).collect();
        updates.sort_by(|a, b| a.id.cmp(&b.id));
        updates
    }

    /// The update kept for `id`, if it still is one; anything else is removed.
    fn downloaded_update(&self, id: &str) -> Option<DownloadedPluginUpdate> {
        let dir = self.updates_dir(id);
        let found = self.check_downloaded(id, &dir);
        if found.is_none() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        found
    }

    fn check_downloaded(&self, id: &str, dir: &std::path::Path) -> Option<DownloadedPluginUpdate> {
        let pending: Pending = serde_json::from_slice(&std::fs::read(dir.join(PENDING)).ok()?).ok()?;
        let package = dir.join(PACKAGE);
        let manifest = Manifest::load(&package).ok()?;
        if manifest.id != id || manifest.version != pending.version {
            return None;
        }
        // The installed version as on disk, whether or not it is loaded.
        let installed = Manifest::load(&install::active_dir(&self.plugins_dir.join(id))?).ok()?.version;
        if Version::parse(&pending.version).ok()? <= Version::parse(&installed).ok()? {
            return None;
        }
        // Changed since it was checked, or no longer trusted: downloaded again when offered.
        let files = self.package_files_in(&package).ok()?;
        if package::package_digest(&package, &files).ok()? != pending.digest
            || self.verified_publisher(&package).is_none()
            || self.revoked_reason(id, &pending.version, &package).is_some()
        {
            return None;
        }
        Some(DownloadedPluginUpdate { id: id.to_owned(), name: manifest.name, version: pending.version, dir: package })
    }
}
