//! Plugin secret storage (OS keychain with user-only file fallback).

use std::collections::BTreeMap;
use std::path::PathBuf;

use super::replace_entry;
/// Where plugin secrets live (the OS keychain on the desktop). Plugins can
/// only ask whether one is set; values go out only inside `net` requests.
pub trait SecretStore: Send + Sync {
    fn get(&self, plugin: &str, name: &str) -> Option<String>;
    /// Sets, or (`None`) deletes.
    fn set(&self, plugin: &str, name: &str, value: Option<&str>) -> Result<(), String>;
    /// Every name the plugin currently has a value for, declared or dynamic.
    fn names(&self, plugin: &str) -> Vec<String>;
}

/// Fallback [`SecretStore`]: one file per plugin, readable only by the user.
pub struct FileSecretStore {
    pub dir: PathBuf,
}

impl FileSecretStore {
    pub(super) fn file(&self, plugin: &str) -> PathBuf {
        self.dir.join(plugin).join("secrets.json")
    }

    fn load(&self, plugin: &str) -> BTreeMap<String, String> {
        std::fs::read(self.file(plugin)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
}

impl SecretStore for FileSecretStore {
    fn get(&self, plugin: &str, name: &str) -> Option<String> {
        self.load(plugin).remove(name)
    }

    fn names(&self, plugin: &str) -> Vec<String> {
        self.load(plugin).into_keys().collect()
    }

    fn set(&self, plugin: &str, name: &str, value: Option<&str>) -> Result<(), String> {
        let mut map = self.load(plugin);
        match value {
            Some(v) => map.insert(name.to_owned(), v.to_owned()),
            None => map.remove(name),
        };
        let file = self.file(plugin);
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        ide_vfs::create_private_dir(file.parent().expect("has parent")).map_err(|e| e.to_string())?;
        let bytes = serde_json::to_vec(&map).map_err(|e| e.to_string())?;
        replace_entry(&file, &bytes).map_err(|e| e.to_string())
    }
}

/// Plugin secrets in the OS credential store (Secret Service, Windows Credential
/// Manager), like saved SSH and agent values. Without a credential store a value
/// stays in the owner-only [`FileSecretStore`] file, which also still answers for
/// values saved there by an older version until they are set again.
pub struct CredentialSecretStore {
    store: ide_ssh::secrets::SecretFile,
    fallback: FileSecretStore,
}

impl CredentialSecretStore {
    /// `dir`: the plugins' data directory (the index file and the fallback files live there).
    pub fn new(dir: PathBuf) -> Self {
        Self::with_store(ide_ssh::secrets::SecretFile::new(dir.join("plugin-secrets.json")), dir)
    }

    pub(super) fn with_store(store: ide_ssh::secrets::SecretFile, dir: PathBuf) -> Self {
        Self { store, fallback: FileSecretStore { dir } }
    }

    fn key(plugin: &str, name: &str) -> String {
        format!("{plugin}/{name}")
    }

    /// Drops a value from the fallback file, writing it only when it held one.
    fn forget_fallback(&self, plugin: &str, name: &str) -> Result<(), String> {
        if self.fallback.get(plugin, name).is_none() {
            return Ok(());
        }
        self.fallback.set(plugin, name, None)
    }
}

impl SecretStore for CredentialSecretStore {
    fn get(&self, plugin: &str, name: &str) -> Option<String> {
        self.store.get(&Self::key(plugin, name)).or_else(|| self.fallback.get(plugin, name))
    }

    fn names(&self, plugin: &str) -> Vec<String> {
        let prefix = format!("{plugin}/");
        let mut names: Vec<String> =
            self.store.keys().into_iter().filter_map(|k| k.strip_prefix(&prefix).map(str::to_owned)).collect();
        for name in self.fallback.names(plugin) {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        names
    }

    fn set(&self, plugin: &str, name: &str, value: Option<&str>) -> Result<(), String> {
        let key = Self::key(plugin, name);
        match value {
            Some(v) => match self.store.set(&key, v) {
                Ok(()) => self.forget_fallback(plugin, name),
                Err(e) => {
                    tracing::warn!("plugin secrets: {key} is kept in the plugin's data directory: {}", e.message);
                    self.fallback.set(plugin, name, Some(v))
                }
            },
            None => {
                self.store.delete(&key);
                self.forget_fallback(plugin, name)
            }
        }
    }
}
