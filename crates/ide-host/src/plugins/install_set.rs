//! Installing a marketplace plugin together with the plugins it needs: all of them, or none.

use super::{Consent, LoadedPlugin, PendingUpdate, PluginHost, PluginInfo, PluginSource, install};
use ide_core::{IdeError, IdeResult};
use ide_extension::install_set::{InstallSet, Installed, resolve};
use ide_extension::ledger::{Grant, Subject};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// An unpacked package and the user's answer for it.
#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ConsentedPackage {
    pub path: ide_core::IpcPath,
    pub consent: Consent,
}

/// A plugin as it was before the set.
struct Before {
    id: String,
    versions: install::Snapshot,
    grant: Option<Grant>,
    update: Option<PendingUpdate>,
}

impl PluginHost {
    /// What installing `id` from the marketplace brings along, with the
    /// optional dependencies in `optional`. Nothing is downloaded.
    pub fn market_install_set(&self, id: &str, optional: &[String]) -> IdeResult<InstallSet> {
        let cache = self.market.read().clone().ok_or_else(|| IdeError::unavailable("refresh the marketplace first"))?;
        let root = Self::market_download_entry(&cache.index, id, None)?;
        let installed: Vec<Installed> = self.plugins.read().values().map(|p| self.installed_node(p)).collect();
        Ok(resolve(&cache.index, &installed, root, optional))
    }

    fn installed_node(&self, plugin: &LoadedPlugin) -> Installed {
        let m = plugin.manifest();
        Installed {
            id: m.id.clone(),
            name: m.name.clone(),
            version: m.version.clone(),
            depends: m.depends.iter().map(Into::into).collect(),
            enabled: self.should_start_in_host(plugin),
            replaceable: plugin.source == PluginSource::Installed,
        }
    }

    /// Installs `packages` in order, each after the plugins it depends on. When
    /// one fails, those before it are put back as they were.
    pub fn install_set(&self, packages: &[ConsentedPackage]) -> IdeResult<Vec<PluginInfo>> {
        let _guard = self.lifecycle.lock();
        // Every package is checked before the first one changes anything.
        let dirs: Vec<&Path> = packages.iter().map(|p| p.path.as_ref()).collect();
        let previews: Vec<_> =
            dirs.iter().map(|dir| self.preview_install_with(dir, &dirs)).collect::<IdeResult<_>>()?;
        let mut done: Vec<Before> = Vec::new();
        for (package, preview) in packages.iter().zip(&previews) {
            let installed = self.before(&preview.id).and_then(|before| {
                self.install_keeping_versions(&package.path, &package.consent)?;
                Ok(before)
            });
            match installed {
                Ok(before) => done.push(before),
                Err(mut error) => {
                    error.message = format!("{} {}: {}", preview.name, preview.version, error.message);
                    for before in done.into_iter().rev() {
                        let id = before.id.clone();
                        if let Err(e) = self.put_back(before) {
                            tracing::warn!(plugin = %id, "cannot undo the install: {}", e.message);
                            error.message = format!("{}; could not undo installing {id}: {}", error.message, e.message);
                        }
                    }
                    self.changed();
                    return Err(error);
                }
            }
        }
        for before in &done {
            install::prune(&self.plugins_dir.join(&before.id));
        }
        // As they are now: a plugin may have started only once the set was complete.
        done.iter().map(|before| self.info_of(&before.id)).collect()
    }

    fn before(&self, id: &str) -> IdeResult<Before> {
        Ok(Before {
            id: id.to_owned(),
            versions: install::snapshot(&self.plugins_dir.join(id))?,
            grant: self.ledger.lock().get(&Subject::Installed(id.to_owned())).cloned(),
            update: self.updates.lock().get(id).cloned(),
        })
    }

    fn put_back(&self, before: Before) -> IdeResult<()> {
        let Before { id, versions, grant, update } = before;
        let added: PathBuf = self.get(&id)?.dir().to_path_buf();
        self.unload(&id);
        let restored = install::restore(&self.plugins_dir.join(&id), &versions, &added);
        {
            let mut ledger = self.ledger.lock();
            ledger.restore(&Subject::Installed(id.clone()), grant);
            self.save_ledger(&ledger);
        }
        {
            let mut updates = self.updates.lock();
            match update {
                Some(update) => updates.insert(id.clone(), update),
                None => updates.remove(&id),
            };
        }
        if let Some(dir) = restored? {
            self.load_dir(&dir, PluginSource::Installed, None);
        }
        self.settle_dependents(&id);
        Ok(())
    }
}
