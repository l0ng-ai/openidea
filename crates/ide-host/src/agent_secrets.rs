//! Values coding agents are configured with that may be secrets (MCP servers' environment
//! variables and HTTP headers, agents' environment), kept with the saved passwords in the OS
//! credential store; the files that configure them keep only the names. Without a credential
//! store (a headless Linux host) a value is kept in an owner-only file of the user's data
//! instead, never in a project's files, and the user is told. A value in that local file is a
//! fallback the credential store refused, so it wins over any older credential-store entry
//! until the store accepts a newer write (which removes the local copy).

use ide_core::event::NotifyLevel;
use ide_core::{IdeEvent, IdeResult, SharedSink};
use ide_ssh::secrets::SecretFile;
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

pub struct AgentSecrets {
    store: SecretFile,
    /// Values the credential store refused, by key.
    local: PathBuf,
    lock: Mutex<()>,
    /// Values read before, by key: every agent listing reads each agent's environment, and a
    /// credential-store read can take tens of milliseconds. Writes go through this instance.
    values: Mutex<HashMap<String, String>>,
}

/// Where [`AgentSecrets::set`] kept a value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kept {
    Store,
    LocalFile,
}

impl AgentSecrets {
    pub fn new(data_dir: &Path) -> Self {
        Self::with_store(
            SecretFile::without_fallback(data_dir.join("agent-secrets.json")),
            data_dir.join("agent-secrets.local.json"),
        )
    }

    fn with_store(store: SecretFile, local: PathBuf) -> Self {
        Self { store, local, lock: Mutex::new(()), values: Mutex::default() }
    }

    /// The newest value: a key kept locally after a fallback wins over an older
    /// credential-store entry the store may still hold.
    pub fn get(&self, key: &str) -> Option<String> {
        // Held while reading, so a write cannot land between the read and the cache update.
        let mut values = self.values.lock();
        if let Some(value) = values.get(key) {
            return Some(value.clone());
        }
        // A value in the local file is a fallback the credential store has not accepted yet;
        // an older credential-store entry must not shadow it.
        let value = self.read_local().remove(key).or_else(|| self.store.get(key));
        // A temporarily unavailable credential store can look like a missing value.
        if let Some(value) = &value {
            values.insert(key.to_owned(), value.clone());
        }
        value
    }

    pub fn set(&self, key: &str, value: &str) -> IdeResult<Kept> {
        let mut values = self.values.lock();
        values.remove(key);
        // While a key is kept in the local file, bring that copy up to date in one
        // read-modify-write before touching the credential store: if the store accepts the
        // value, both copies hold the new one until the local one is removed, and if either
        // step fails neither copy is stale.
        let in_local = {
            let mut in_local = false;
            self.edit_local(|local| {
                in_local = local.contains_key(key);
                in_local && local.insert(key.to_owned(), value.to_owned()).as_deref() != Some(value)
            })?;
            in_local
        };
        match self.store.set(key, value) {
            Ok(()) => {
                self.edit_local(|local| local.remove(key).is_some())?;
                Ok(Kept::Store)
            }
            Err(e) => {
                tracing::warn!("agent settings: {key} is kept in {}: {}", self.local.display(), e.message);
                if !in_local {
                    self.edit_local(|local| local.insert(key.to_owned(), value.to_owned()).as_deref() != Some(value))?;
                }
                // Drop the credential-store copy the new value replaces, so it cannot shadow
                // the fallback. If the delete fails, reads prefer the local file and the next
                // fallback tries again.
                self.store.delete(key);
                Ok(Kept::LocalFile)
            }
        }
    }

    pub fn delete(&self, key: &str) {
        let mut values = self.values.lock();
        values.remove(key);
        self.store.delete(key);
        if let Err(e) = self.edit_local(|local| local.remove(key).is_some()) {
            tracing::warn!("agent settings: could not forget {key}: {}", e.message);
        }
    }

    /// The keys that start with `prefix`, sorted.
    pub fn keys(&self, prefix: &str) -> Vec<String> {
        let keys: BTreeSet<String> = self.store.keys().into_iter().chain(self.read_local().into_keys()).collect();
        keys.into_iter().filter(|k| k.starts_with(prefix)).collect()
    }

    /// Tells the window that values went to the owner-only file rather than the credential store.
    pub fn notify_kept_locally(&self, sink: &SharedSink) {
        sink.emit(IdeEvent::Notify {
            level: NotifyLevel::Warning,
            title: "No credential store".into(),
            body: Some(format!(
                "Values of agent and MCP server settings are kept in {}, readable only by you.",
                self.local.display()
            )),
        });
    }

    fn read_local(&self) -> BTreeMap<String, String> {
        match std::fs::read(&self.local) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                tracing::warn!("agent settings: {}: {e}", self.local.display());
                BTreeMap::new()
            }),
            Err(_) => BTreeMap::new(),
        }
    }

    fn edit_local(&self, edit: impl FnOnce(&mut BTreeMap<String, String>) -> bool) -> IdeResult<()> {
        let _g = self.lock.lock();
        let mut local = self.read_local();
        if !edit(&mut local) {
            return Ok(());
        }
        if local.is_empty() {
            return match std::fs::remove_file(&self.local) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
                _ => Ok(()),
            };
        }
        if let Some(dir) = self.local.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let bytes = serde_json::to_vec_pretty(&local).map_err(|e| ide_core::IdeError::internal(e.to_string()))?;
        ide_vfs::write_atomic_private(&self.local, &bytes)?;
        Ok(())
    }
}

impl ide_agent::EnvSecrets for AgentSecrets {
    fn get(&self, key: &str) -> Option<String> {
        AgentSecrets::get(self, key)
    }

    fn set(&self, key: &str, value: &str) -> IdeResult<()> {
        AgentSecrets::set(self, key, value).map(|_| ())
    }

    fn delete(&self, key: &str) {
        AgentSecrets::delete(self, key);
    }

    fn keys(&self, prefix: &str) -> Vec<String> {
        AgentSecrets::keys(self, prefix)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_ai::AiCatalog;
    use ide_ssh::secrets::testing::{files_containing, use_memory_store};
    use ide_ssh::secrets::{StoreError, StoreResult, Vault};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    /// A machine without a credential store (a headless Linux host).
    struct NoStore;

    impl Vault for NoStore {
        fn available(&self) -> bool {
            false
        }
        fn get(&self, _: &str, _: &str) -> StoreResult<String> {
            Err(StoreError::NoDefaultStore)
        }
        fn set(&self, _: &str, _: &str, _: &str) -> StoreResult<()> {
            Err(StoreError::NoDefaultStore)
        }
        fn delete(&self, _: &str, _: &str) -> StoreResult<()> {
            Err(StoreError::NoDefaultStore)
        }
    }

    #[test]
    fn values_go_to_the_credential_store() {
        use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let secrets = AgentSecrets::new(tmp.path());
        assert_eq!(secrets.set("mcp/user/a/env/TOKEN", "value-7c1e").unwrap(), Kept::Store);
        assert_eq!(files_containing(tmp.path(), "value-7c1e"), Vec::<PathBuf>::new());
        assert_eq!(AgentSecrets::new(tmp.path()).get("mcp/user/a/env/TOKEN").as_deref(), Some("value-7c1e"));
        assert_eq!(secrets.keys("mcp/user/"), ["mcp/user/a/env/TOKEN"]);
        secrets.delete("mcp/user/a/env/TOKEN");
        assert_eq!(secrets.get("mcp/user/a/env/TOKEN"), None);
    }

    #[test]
    fn without_a_credential_store_values_stay_in_an_owner_only_file() {
        let tmp = tempfile::tempdir().unwrap();
        let local = tmp.path().join("agent-secrets.local.json");
        let store = SecretFile::with_vault(
            tmp.path().join("agent-secrets.json"),
            |v| serde_json::from_value(v).ok(),
            Arc::new(NoStore),
        );
        let secrets = AgentSecrets::with_store(store, local.clone());
        assert_eq!(secrets.set("mcp/user/a/env/TOKEN", "value-7c1e").unwrap(), Kept::LocalFile);
        assert_eq!(files_containing(tmp.path(), "value-7c1e"), std::slice::from_ref(&local));
        assert_eq!(secrets.get("mcp/user/a/env/TOKEN").as_deref(), Some("value-7c1e"));
        assert_eq!(secrets.keys("mcp/"), ["mcp/user/a/env/TOKEN"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&local).unwrap().permissions().mode() & 0o777, 0o600);
        }
        secrets.delete("mcp/user/a/env/TOKEN");
        assert_eq!(secrets.get("mcp/user/a/env/TOKEN"), None);
        assert!(!local.exists());
    }

    /// A credential store with a blob size limit (like Windows Credential Manager's
    /// 2560-byte UTF-16 limit) and switches for failures it can return.
    struct LimitedVault {
        limit: usize,
        entries: Mutex<HashMap<(String, String), String>>,
        fail_set: AtomicBool,
        fail_delete: AtomicBool,
        delete_attempts: AtomicUsize,
    }

    impl LimitedVault {
        fn with_limit(limit: usize) -> Self {
            Self {
                limit,
                entries: Mutex::default(),
                fail_set: AtomicBool::new(false),
                fail_delete: AtomicBool::new(false),
                delete_attempts: AtomicUsize::new(0),
            }
        }

        fn credential(&self, key: &str) -> Option<String> {
            self.entries.lock().iter().find(|((_, k), _)| k == key).map(|(_, v)| v.clone())
        }
    }

    impl Vault for LimitedVault {
        fn available(&self) -> bool {
            true
        }

        fn get(&self, service: &str, key: &str) -> StoreResult<String> {
            self.entries.lock().get(&(service.to_owned(), key.to_owned())).cloned().ok_or(StoreError::NoEntry)
        }

        fn set(&self, service: &str, key: &str, secret: &str) -> StoreResult<()> {
            if self.fail_set.load(Ordering::Relaxed) {
                return Err(StoreError::PlatformFailure("locked".into()));
            }
            if secret.encode_utf16().count() > self.limit {
                return Err(StoreError::TooLong("password encoded as UTF-16".into(), self.limit as u32));
            }
            self.entries.lock().insert((service.to_owned(), key.to_owned()), secret.to_owned());
            Ok(())
        }

        fn delete(&self, service: &str, key: &str) -> StoreResult<()> {
            self.delete_attempts.fetch_add(1, Ordering::Relaxed);
            if self.fail_delete.load(Ordering::Relaxed) {
                return Err(StoreError::PlatformFailure("locked".into()));
            }
            self.entries.lock().remove(&(service.to_owned(), key.to_owned())).map(|_| ()).ok_or(StoreError::NoEntry)
        }
    }

    fn secrets_with_vault(dir: &Path, vault: &Arc<LimitedVault>) -> AgentSecrets {
        let store =
            SecretFile::with_vault(dir.join("agent-secrets.json"), |v| serde_json::from_value(v).ok(), vault.clone());
        AgentSecrets::with_store(store, dir.join("agent-secrets.local.json"))
    }

    /// The credential store's limit in its own unit (UTF-16 units, as on Windows) for a
    /// catalog, with room for the revision and a small field change.
    fn limit_for(catalog: &AiCatalog) -> usize {
        serde_json::to_string(catalog).unwrap().encode_utf16().count() + 128
    }

    fn catalog(services: &[(&str, &str, &str)]) -> AiCatalog {
        let services: Vec<serde_json::Value> = services
            .iter()
            .map(|(id, name, key)| {
                serde_json::json!({
                    "id": id, "name": name, "preset": "custom", "baseUrl": "https://example.org",
                    "protocol": "responses",
                    "models": [{"id": "m1", "protocol": "responses", "enabled": true}],
                    "openaiPath": "", "anthropicPath": "", "geminiPath": "", "timeoutSeconds": 12,
                    "apiKey": *key, "hasKey": !key.is_empty()
                })
            })
            .collect();
        serde_json::from_value(serde_json::json!({"revision": "", "services": services, "bindings": {}})).unwrap()
    }

    #[test]
    fn oversized_values_fall_back_and_remove_the_stale_credential_entry() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = Arc::new(LimitedVault::with_limit(16));
        let secrets = secrets_with_vault(tmp.path(), &vault);
        assert_eq!(secrets.set("mcp/user/a/env/TOKEN", "short-7c1e").unwrap(), Kept::Store);
        assert_eq!(vault.credential("mcp/user/a/env/TOKEN").as_deref(), Some("short-7c1e"));

        let long = "long-value-7c1e-over-the-limit";
        assert_eq!(secrets.set("mcp/user/a/env/TOKEN", long).unwrap(), Kept::LocalFile);
        assert_eq!(vault.credential("mcp/user/a/env/TOKEN"), None, "the stale credential-store copy is removed");
        assert_eq!(secrets.get("mcp/user/a/env/TOKEN").as_deref(), Some(long));
        assert_eq!(secrets.keys("mcp/user/a/env/"), ["mcp/user/a/env/TOKEN"].map(str::to_owned));

        // A restart still reads the value kept in the local file, not the old store entry.
        let reopened = secrets_with_vault(tmp.path(), &vault);
        assert_eq!(reopened.get("mcp/user/a/env/TOKEN").as_deref(), Some(long));
        reopened.delete("mcp/user/a/env/TOKEN");
        assert_eq!(reopened.get("mcp/user/a/env/TOKEN"), None);
        assert!(!tmp.path().join("agent-secrets.local.json").exists());
    }

    #[test]
    fn a_newer_local_value_is_read_when_a_stale_credential_copy_remains() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = Arc::new(LimitedVault::with_limit(16));
        let secrets = secrets_with_vault(tmp.path(), &vault);
        assert_eq!(secrets.set("mcp/user/a/env/TOKEN", "old-7c1e").unwrap(), Kept::Store);
        // A local fallback left by an older version (or a failed delete) alongside the old store copy.
        std::fs::write(
            tmp.path().join("agent-secrets.local.json"),
            r#"{"mcp/user/a/env/TOKEN":"new-value-7c1e-over-the-limit"}"#,
        )
        .unwrap();
        assert_eq!(secrets.get("mcp/user/a/env/TOKEN").as_deref(), Some("new-value-7c1e-over-the-limit"));
        let reopened = secrets_with_vault(tmp.path(), &vault);
        assert_eq!(reopened.get("mcp/user/a/env/TOKEN").as_deref(), Some("new-value-7c1e-over-the-limit"));
        assert_eq!(reopened.keys("mcp/user/a/env/"), ["mcp/user/a/env/TOKEN"].map(str::to_owned));
    }

    #[test]
    fn a_failed_delete_of_the_stale_credential_still_keeps_the_local_value() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = Arc::new(LimitedVault::with_limit(16));
        let secrets = secrets_with_vault(tmp.path(), &vault);
        assert_eq!(secrets.set("mcp/user/a/env/TOKEN", "old-7c1e").unwrap(), Kept::Store);
        vault.fail_delete.store(true, Ordering::Relaxed);

        let first = "long-value-7c1e-first";
        assert_eq!(secrets.set("mcp/user/a/env/TOKEN", first).unwrap(), Kept::LocalFile);
        assert_eq!(vault.credential("mcp/user/a/env/TOKEN").as_deref(), Some("old-7c1e"));
        assert_eq!(vault.delete_attempts.load(Ordering::Relaxed), 1);
        assert_eq!(secrets.get("mcp/user/a/env/TOKEN").as_deref(), Some(first));

        // Saving again while the store still refuses deletes keeps the newer value and retries the delete.
        let reopened = secrets_with_vault(tmp.path(), &vault);
        let second = "long-value-7c1e-second";
        assert_eq!(reopened.set("mcp/user/a/env/TOKEN", second).unwrap(), Kept::LocalFile);
        assert_eq!(vault.delete_attempts.load(Ordering::Relaxed), 2);
        assert_eq!(vault.credential("mcp/user/a/env/TOKEN").as_deref(), Some("old-7c1e"));
        assert_eq!(reopened.get("mcp/user/a/env/TOKEN").as_deref(), Some(second));
        let reopened = secrets_with_vault(tmp.path(), &vault);
        assert_eq!(reopened.get("mcp/user/a/env/TOKEN").as_deref(), Some(second));

        vault.fail_delete.store(false, Ordering::Relaxed);
        let third = "long-value-7c1e-third";
        assert_eq!(reopened.set("mcp/user/a/env/TOKEN", third).unwrap(), Kept::LocalFile);
        assert_eq!(vault.delete_attempts.load(Ordering::Relaxed), 3);
        assert_eq!(vault.credential("mcp/user/a/env/TOKEN"), None);
        assert_eq!(reopened.get("mcp/user/a/env/TOKEN").as_deref(), Some(third));
    }

    #[test]
    fn model_catalog_survives_the_size_limit_and_round_trips_between_stores() {
        let tmp = tempfile::tempdir().unwrap();
        let two = catalog(&[("a", "A", "key-a"), ("b", "B", "key-b")]);
        let limit = limit_for(&two);
        let vault = Arc::new(LimitedVault::with_limit(limit));
        let secrets = secrets_with_vault(tmp.path(), &vault);
        let local = tmp.path().join("agent-secrets.local.json");

        let saved = two.save(&secrets, |_, _| true).unwrap();
        assert_eq!(saved.services.len(), 2);
        assert!(vault.credential("model-services/v1").is_some());
        assert!(!local.exists());
        assert_eq!(AiCatalog::read(&secrets).unwrap().revision, saved.revision);

        // A third provider makes the catalog too long for the credential store.
        let mut draft = AiCatalog::read(&secrets).unwrap();
        draft.services.push(catalog(&[("c", "C", "key-c")]).services.remove(0));
        let saved = draft.save(&secrets, |_, _| true).unwrap();
        assert_eq!(saved.services.len(), 3);
        assert_eq!(vault.credential("model-services/v1"), None, "the stale credential-store copy is removed");
        assert!(local.exists());
        assert_eq!(secrets.keys("model-services/"), ["model-services/v1"].map(str::to_owned));

        // Saving again from the same window compares against the revision just returned.
        let mut draft = AiCatalog::read(&secrets).unwrap();
        assert_eq!(draft.revision, saved.revision);
        draft.services[0].name = "A renamed".into();
        let saved = draft.save(&secrets, |_, _| true).unwrap();
        assert_eq!(saved.services.len(), 3);

        // Reopening reads the latest local catalog, not the old credential-store copy.
        let reopened = secrets_with_vault(tmp.path(), &vault);
        let draft = AiCatalog::read(&reopened).unwrap();
        assert_eq!(draft.revision, saved.revision);
        assert_eq!(draft.services.len(), 3);
        assert_eq!(draft.services[0].name, "A renamed");

        // A window still holding the previous revision cannot write its catalog back.
        let stale = draft.redacted();
        let mut draft = AiCatalog::read(&reopened).unwrap();
        draft.services[0].name = "A again".into();
        let saved = draft.save(&reopened, |_, _| true).unwrap();
        assert!(stale.save(&reopened, |_, _| true).is_err());
        assert_eq!(AiCatalog::read(&reopened).unwrap().revision, saved.revision);

        // Shrinking back under the limit moves the catalog back to the credential store...
        let mut draft = AiCatalog::read(&reopened).unwrap();
        draft.services.pop();
        let saved = draft.save(&reopened, |_, _| true).unwrap();
        assert_eq!(saved.services.len(), 2);
        assert!(!local.exists(), "the fallback copy is removed once the credential store accepts the catalog");
        assert!(vault.credential("model-services/v1").unwrap().contains(&saved.revision));

        // ...and growing again falls back without returning the older stored catalog.
        let reopened = secrets_with_vault(tmp.path(), &vault);
        let mut draft = AiCatalog::read(&reopened).unwrap();
        draft.services.push(catalog(&[("d", "D", "key-d")]).services.remove(0));
        let saved = draft.save(&reopened, |_, _| true).unwrap();
        assert_eq!(saved.services.len(), 3);
        assert_eq!(vault.credential("model-services/v1"), None);
        let reopened = secrets_with_vault(tmp.path(), &vault);
        let draft = AiCatalog::read(&reopened).unwrap();
        assert_eq!(draft.revision, saved.revision);
        assert_eq!(draft.services.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["a", "b", "d"]);
    }

    #[test]
    fn a_store_write_failure_after_local_fallback_keeps_the_latest_catalog() {
        let tmp = tempfile::tempdir().unwrap();
        let two = catalog(&[("a", "A", "key-a"), ("b", "B", "key-b")]);
        let limit = limit_for(&two);
        let vault = Arc::new(LimitedVault::with_limit(limit));
        let secrets = secrets_with_vault(tmp.path(), &vault);
        let local = tmp.path().join("agent-secrets.local.json");
        two.save(&secrets, |_, _| true).unwrap();
        let mut draft = AiCatalog::read(&secrets).unwrap();
        draft.services.push(catalog(&[("c", "C", "key-c")]).services.remove(0));
        draft.save(&secrets, |_, _| true).unwrap();
        assert!(local.exists());

        // This smaller catalog would fit the store, but the store is temporarily unavailable.
        let mut draft = AiCatalog::read(&secrets).unwrap();
        draft.services.pop();
        vault.fail_set.store(true, Ordering::Relaxed);
        let saved = draft.save(&secrets, |_, _| true).unwrap();
        assert_eq!(saved.services.len(), 2);
        assert_eq!(AiCatalog::read(&secrets).unwrap().revision, saved.revision);
        let reopened = secrets_with_vault(tmp.path(), &vault);
        let draft = AiCatalog::read(&reopened).unwrap();
        assert_eq!(draft.revision, saved.revision);
        assert_eq!(draft.services.len(), 2);

        // Once the store works again, saving moves the latest catalog back to it.
        vault.fail_set.store(false, Ordering::Relaxed);
        let mut draft = AiCatalog::read(&reopened).unwrap();
        draft.services[0].name = "A2".into();
        let saved = draft.save(&reopened, |_, _| true).unwrap();
        assert!(!local.exists());
        assert!(vault.credential("model-services/v1").unwrap().contains(&saved.revision));
        let reopened = secrets_with_vault(tmp.path(), &vault);
        assert_eq!(AiCatalog::read(&reopened).unwrap().services[0].name, "A2");
    }
}
