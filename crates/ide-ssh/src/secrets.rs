//! Saved passwords (SSH passwords / key passphrases by configuration id, git HTTPS
//! credentials, the HTTP proxy's) in the OS credential store: Windows Credential
//! Manager, the macOS Keychain, the Secret Service on Linux. The file at `path` only
//! indexes them (an id and the keys, never a secret); owner-only on Unix.
//!
//! Older versions kept the secrets themselves in that file: they are moved to the
//! credential store on first use. Without a credential store (a headless Linux
//! host) such a file is still read and forgetting a secret rewrites it without
//! that one, but no new secret is written to disk: `openidea-server` keeps new ones
//! with the connected desktop ([`set_fallback`]); otherwise saving fails and callers
//! keep the secret for the session only.

use ide_core::{IdeError, IdeResult};
pub use keyring_core::{Error as StoreError, Result as StoreResult};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const SERVICE: &str = "ai.l0ng.openidea";

/// Serialises read-modify-write of the index files (several stores may share one).
static LOCK: Mutex<()> = Mutex::new(());

/// Reads the secrets of an older version's file, by key (`None`: not that format).
pub type Legacy = fn(serde_json::Value) -> Option<BTreeMap<String, String>>;

#[derive(Clone, Copy, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum LegacyPasswordAction {
    Check,
    Retry,
    RemovePlaintext,
}

/// Where the secrets are kept: the default credential store, or a stand-in in tests.
pub trait Vault: Send + Sync {
    fn available(&self) -> bool;
    fn get(&self, service: &str, key: &str) -> StoreResult<String>;
    fn set(&self, service: &str, key: &str, secret: &str) -> StoreResult<()>;
    fn delete(&self, service: &str, key: &str) -> StoreResult<()>;
    /// Whether an entry it doesn't have is gone, and not just kept somewhere else.
    fn complete(&self) -> bool {
        true
    }
}

static FALLBACK: RwLock<Option<Arc<dyn Vault>>> = RwLock::new(None);

/// Keeps the secrets of this process in `vault` while there is no credential store.
pub fn set_fallback(vault: Arc<dyn Vault>) {
    *FALLBACK.write() = Some(vault);
}

tokio::task_local! {
    static CALLER: String;
}

/// Runs `call`, a command `window` made: its secrets belong with that window's desktop.
pub async fn called_by<F: Future>(window: String, call: F) -> F::Output {
    CALLER.scope(window, call).await
}

/// The window whose command is running, if any.
pub fn caller() -> Option<String> {
    CALLER.try_with(Clone::clone).ok()
}

/// `f` for another thread, where it still has this task's [`caller`].
pub fn for_caller<R>(f: impl FnOnce() -> R) -> impl FnOnce() -> R {
    let caller = caller();
    move || match caller {
        Some(window) => CALLER.sync_scope(window, f),
        None => f(),
    }
}

/// `keyring_core`'s default store: the OS's, unless a test installed another one.
struct DefaultStore;

impl DefaultStore {
    fn entry(&self, service: &str, key: &str) -> StoreResult<keyring_core::Entry> {
        if !self.available() {
            return Err(StoreError::NoDefaultStore);
        }
        keyring_core::Entry::new(service, key)
    }
}

impl Vault for DefaultStore {
    fn available(&self) -> bool {
        #[cfg(any(test, feature = "testing"))]
        if testing::ABSENT.load(std::sync::atomic::Ordering::Relaxed) {
            return false;
        }
        if keyring_core::get_default_store().is_some() {
            return true;
        }
        static WARNED: std::sync::Once = std::sync::Once::new();
        match keyring::Entry::store_status() {
            Ok(()) => true,
            Err(e) => {
                WARNED.call_once(|| tracing::warn!("saved passwords: no credential store: {e}"));
                false
            }
        }
    }

    fn get(&self, service: &str, key: &str) -> StoreResult<String> {
        self.entry(service, key)?.get_password()
    }

    fn set(&self, service: &str, key: &str, secret: &str) -> StoreResult<()> {
        self.entry(service, key)?.set_password(secret)
    }

    fn delete(&self, service: &str, key: &str) -> StoreResult<()> {
        self.entry(service, key)?.delete_credential()
    }
}

/// [`DefaultStore`], or the [`set_fallback`] one on a machine without it.
struct StoreOrFallback;

impl StoreOrFallback {
    fn vault(&self) -> Arc<dyn Vault> {
        if !DefaultStore.available()
            && let Some(fallback) = FALLBACK.read().clone()
        {
            return fallback;
        }
        Arc::new(DefaultStore)
    }
}

impl Vault for StoreOrFallback {
    fn available(&self) -> bool {
        self.vault().available()
    }

    fn get(&self, service: &str, key: &str) -> StoreResult<String> {
        self.vault().get(service, key)
    }

    fn set(&self, service: &str, key: &str, secret: &str) -> StoreResult<()> {
        self.vault().set(service, key, secret)
    }

    fn delete(&self, service: &str, key: &str) -> StoreResult<()> {
        self.vault().delete(service, key)
    }

    fn complete(&self) -> bool {
        self.vault().complete()
    }
}

pub struct SecretFile {
    path: PathBuf,
    legacy: Legacy,
    vault: Arc<dyn Vault>,
    keep_legacy_until_moved: bool,
}

/// The file's contents. `id` keeps the credentials of different data directories
/// (and of tests) apart in the one OS store.
#[derive(Serialize, Deserialize)]
struct Index {
    id: String,
    keys: BTreeSet<String>,
}

enum Stored {
    Index(Index),
    Legacy(BTreeMap<String, String>),
}

enum Contents {
    Index(Index),
    /// An older version's file that could not be moved, and why.
    Plaintext(BTreeMap<String, String>, String),
}

fn service(id: &str) -> String {
    format!("{SERVICE}/{id}")
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Runs a credential-store operation off the async runtime.
///
/// The Linux Secret Service client is blocking (`zbus`) and starts a runtime of
/// its own; calling it while a runtime already drives the current thread panics
/// with "Cannot start a runtime from within a runtime". The store may also wait
/// on an OS prompt, or a [`set_fallback`] one on an answer this runtime receives, so
/// run it on a plain thread when called from async code, and let the runtime go on.
fn off_runtime<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return f() };
    let f = for_caller(f);
    let run = || {
        std::thread::scope(|scope| match scope.spawn(f).join() {
            Ok(value) => value,
            Err(panic) => std::panic::resume_unwind(panic),
        })
    };
    match runtime.runtime_flavor() {
        tokio::runtime::RuntimeFlavor::MultiThread => tokio::task::block_in_place(run),
        _ => run(),
    }
}

impl SecretFile {
    pub fn new(path: PathBuf) -> Self {
        Self::with_legacy(path, |v| serde_json::from_value(v).ok())
    }

    /// For the startup migration with a user-visible choice to retry or discard.
    pub(crate) fn ssh_passwords(path: PathBuf) -> Self {
        Self { keep_legacy_until_moved: true, ..Self::new(path) }
    }

    pub fn with_legacy(path: PathBuf, legacy: Legacy) -> Self {
        Self::with_vault(path, legacy, Arc::new(StoreOrFallback))
    }

    /// Never kept in the [`set_fallback`] store.
    pub fn without_fallback(path: PathBuf) -> Self {
        Self { vault: Arc::new(DefaultStore), ..Self::new(path) }
    }

    pub fn with_vault(path: PathBuf, legacy: Legacy, vault: Arc<dyn Vault>) -> Self {
        Self { path, legacy, vault, keep_legacy_until_moved: false }
    }

    pub fn get(&self, key: &str) -> Option<String> {
        off_runtime(|| {
            let _g = LOCK.lock();
            match self.load() {
                Contents::Index(mut index) if index.keys.contains(key) => {
                    match self.vault.get(&service(&index.id), key) {
                        Ok(secret) => Some(secret),
                        Err(StoreError::NoEntry) => {
                            // Removed outside the app: stop listing it.
                            if self.vault.complete() {
                                index.keys.remove(key);
                                self.write_logged(&index);
                            }
                            None
                        }
                        Err(e) => {
                            tracing::warn!("saved passwords: {key}: {e}");
                            None
                        }
                    }
                }
                Contents::Index(_) => None,
                Contents::Plaintext(mut old, _) => old.remove(key),
            }
        })
    }

    pub fn set(&self, key: &str, secret: &str) -> IdeResult<()> {
        off_runtime(|| {
            let _g = LOCK.lock();
            let mut index = match self.load() {
                Contents::Index(index) => index,
                Contents::Plaintext(_, why) => return Err(unavailable(&why)),
            };
            let service = service(&index.id);
            let new = index.keys.insert(key.to_owned());
            // One kept elsewhere may be saved and its answer lost: listed first, it can be forgotten.
            let listed = new && !self.vault.complete();
            if listed {
                self.write(&index)?;
            }
            self.vault.set(&service, key, secret).map_err(|e| unavailable(&e.to_string()))?;
            if new
                && !listed
                && let Err(e) = self.write(&index)
            {
                let _ = self.vault.delete(&service, key);
                return Err(e);
            }
            Ok(())
        })
    }

    pub fn delete(&self, key: &str) {
        off_runtime(|| {
            let _g = LOCK.lock();
            match self.load() {
                Contents::Index(mut index) => {
                    if !index.keys.contains(key) {
                        return;
                    }
                    match self.vault.delete(&service(&index.id), key) {
                        Ok(()) | Err(StoreError::NoEntry) => {}
                        Err(e) => {
                            // Kept in the index so that the next delete tries again.
                            tracing::warn!("saved passwords: could not forget {key}: {e}");
                            return;
                        }
                    }
                    // Another desktop that has it finds it by this index.
                    if self.vault.complete() {
                        index.keys.remove(key);
                        self.write_logged(&index);
                    }
                }
                Contents::Plaintext(mut old, _) => {
                    if old.remove(key).is_none() {
                        return;
                    }
                    // A move halfway may have copied it already.
                    if let Some(id) = self.pending_id()
                        && let Err(e) = self.vault.delete(&service(&id), key)
                        && !matches!(e, StoreError::NoEntry)
                    {
                        tracing::warn!("saved passwords: could not forget {key}: {e}");
                        return;
                    }
                    self.write_logged(&old);
                }
            }
        })
    }

    /// Every stored key, sorted (the secrets themselves stay private). With a store that is not
    /// [`Vault::complete`], one may have no secret: [`Self::get`] tells.
    pub fn keys(&self) -> Vec<String> {
        off_runtime(|| {
            let _g = LOCK.lock();
            match self.load() {
                Contents::Index(index) => index.keys.into_iter().collect(),
                Contents::Plaintext(old, _) => old.into_keys().collect(),
            }
        })
    }

    fn read(&self) -> std::io::Result<Stored> {
        use std::io::{Error, ErrorKind};
        let bytes = match std::fs::read(&self.path) {
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Ok(Stored::Index(Index { id: new_id(), keys: BTreeSet::new() }));
            }
            other => other?,
        };
        let value = serde_json::from_slice::<serde_json::Value>(&bytes)
            .map_err(|_| Error::new(ErrorKind::InvalidData, "invalid JSON"))?;
        if let Ok(index) = serde_json::from_value::<Index>(value.clone()) {
            return Ok(Stored::Index(index));
        }
        (self.legacy)(value).map(Stored::Legacy).ok_or_else(|| Error::new(ErrorKind::InvalidData, "unknown format"))
    }

    fn load(&self) -> Contents {
        match self.read() {
            Ok(Stored::Index(index)) => Contents::Index(index),
            Ok(Stored::Legacy(old)) => self.migrate(old),
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => self.set_aside(&e.to_string()),
            Err(e) => Contents::Plaintext(BTreeMap::new(), format!("{}: {e}", self.path.display())),
        }
    }

    /// `Some` means plaintext remains. Never overwrite an index that another window
    /// already migrated; an unreadable file is set aside, as on any other access.
    pub(crate) fn resolve_legacy(&self, action: LegacyPasswordAction) -> IdeResult<Option<String>> {
        off_runtime(|| {
            let _g = LOCK.lock();
            let old = match self.read() {
                Ok(Stored::Legacy(old)) => old,
                Ok(Stored::Index(_)) => return Ok(None),
                Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
                    return match self.set_aside(&e.to_string()) {
                        Contents::Index(_) => Ok(None),
                        Contents::Plaintext(_, why) => Err(unavailable(&why)),
                    };
                }
                Err(e) => return Err(unavailable(&format!("{}: {e}", self.path.display()))),
            };
            if matches!(action, LegacyPasswordAction::Check) && !old.is_empty() {
                return Ok(Some("Migration is incomplete.".into()));
            }
            if matches!(action, LegacyPasswordAction::RemovePlaintext) || old.is_empty() {
                // A partial move may already have secured some keys. Preserve their
                // namespace without needing the vault to be unlocked to remove plaintext.
                let pending = self.pending_path();
                let index = match std::fs::read_to_string(&pending) {
                    Ok(id) if !id.trim().is_empty() => Index { id: id.trim().into(), keys: old.into_keys().collect() },
                    Ok(_) => return Err(unavailable("empty migration id")),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Index { id: new_id(), keys: BTreeSet::new() },
                    Err(e) => return Err(unavailable(&format!("{}: {e}", pending.display()))),
                };
                self.write(&index)?;
                if let Err(e) = std::fs::remove_file(&pending)
                    && e.kind() != std::io::ErrorKind::NotFound
                {
                    tracing::warn!("saved passwords: could not remove {}: {e}", pending.display());
                }
                return Ok(None);
            }
            Ok(match self.migrate(old) {
                Contents::Index(_) => None,
                Contents::Plaintext(_, why) => Some(why),
            })
        })
    }

    /// An unreadable file is renamed rather than overwritten (it may index
    /// credentials, or hold secrets); the store starts over.
    fn set_aside(&self, why: &str) -> Contents {
        let aside = self.path.with_extension(format!("json.unreadable-{}", new_id()));
        tracing::warn!("saved passwords: {}: {why}; moved to {}", self.path.display(), aside.display());
        if let Err(e) = std::fs::rename(&self.path, &aside) {
            // Not overwritten either: nothing is saved until it can be moved.
            return Contents::Plaintext(BTreeMap::new(), format!("{}: {e}", self.path.display()));
        }
        Contents::Index(Index { id: new_id(), keys: BTreeSet::new() })
    }

    fn pending_path(&self) -> PathBuf {
        self.path.with_extension("json.migrating")
    }

    /// The id of a move that has not finished (see [`SecretFile::migrate`]).
    fn pending_id(&self) -> Option<String> {
        let id = std::fs::read_to_string(self.pending_path()).ok()?;
        Some(id.trim().to_owned()).filter(|id| !id.is_empty())
    }

    /// Moves an older version's secrets to the credential store, key by key; a secret
    /// the store refuses for good (too long, say) is forgotten unless the caller
    /// offers explicit recovery. The old file is replaced only when everything else was moved.
    /// Until then the id waits in `<file>.migrating`, so a retry after a failure or a
    /// crash overwrites the same credentials instead of copying them again.
    fn migrate(&self, old: BTreeMap<String, String>) -> Contents {
        if !self.vault.available() {
            return Contents::Plaintext(old, "no credential store".into());
        }
        let pending = self.pending_path();
        let id = match self.pending_id() {
            Some(id) => id,
            None => {
                let id = new_id();
                if let Err(e) = std::fs::write(&pending, &id) {
                    return Contents::Plaintext(old, format!("{}: {e}", pending.display()));
                }
                id
            }
        };
        let mut index = Index { id, keys: BTreeSet::new() };
        for (key, secret) in &old {
            match self.vault.set(&service(&index.id), key, secret) {
                Ok(()) => {
                    index.keys.insert(key.clone());
                }
                Err(e @ (StoreError::TooLong(..) | StoreError::Invalid(..))) if !self.keep_legacy_until_moved => {
                    tracing::warn!("saved passwords: {key} does not fit the credential store and is forgotten: {e}");
                }
                Err(e) => {
                    tracing::warn!("saved passwords: could not move {key} to the credential store: {e}");
                    return Contents::Plaintext(old, e.to_string());
                }
            }
        }
        if let Err(e) = self.write(&index) {
            return Contents::Plaintext(old, e.message);
        }
        let _ = std::fs::remove_file(&pending);
        Contents::Index(index)
    }

    fn write_logged(&self, contents: &impl Serialize) {
        if let Err(e) = self.write(contents) {
            tracing::warn!("{}", e.message);
        }
    }

    fn write(&self, contents: &impl Serialize) -> IdeResult<()> {
        let err = |e: std::io::Error| IdeError::unavailable(format!("saved passwords: {}: {e}", self.path.display()));
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(err)?;
        }
        let tmp = self.path.with_extension("json.tmp");
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let bytes = serde_json::to_vec_pretty(contents).map_err(|e| IdeError::internal(e.to_string()))?;
        std::io::Write::write_all(&mut options.open(&tmp).map_err(err)?, &bytes).map_err(err)?;
        std::fs::rename(&tmp, &self.path).map_err(err)
    }
}

fn unavailable(why: &str) -> IdeError {
    IdeError::unavailable(format!("saved passwords: {why}"))
}

/// The passphrase macOS's `ssh` keeps for identity file `key` in the login Keychain
/// (`ssh-add --apple-use-keychain`), which `UseKeychain yes` reads.
pub(crate) fn openssh_keychain_passphrase(key: &Path) -> Option<String> {
    let store = DefaultStore;
    if !store.available() {
        return None;
    }
    store.get("OpenSSH", &key.to_string_lossy()).ok()
}

/// Helpers for tests of crates that save secrets (feature `testing`).
#[cfg(any(test, feature = "testing"))]
pub mod testing {
    use std::path::{Path, PathBuf};

    pub(super) static ABSENT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    /// Makes this process a machine without a credential store, for all its tests.
    pub fn use_no_store() {
        ABSENT.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    /// Makes an in-memory credential store the default, so that the test never
    /// touches the user's keychain. Call it before the first secret is saved.
    pub fn use_memory_store() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| keyring_core::set_default_store(keyring_core::sample::Store::new().expect("memory store")));
    }

    /// Every file under `dir` whose bytes contain `needle`.
    pub fn files_containing(dir: &Path, needle: &str) -> Vec<PathBuf> {
        let mut found = Vec::new();
        let mut pending = vec![dir.to_path_buf()];
        while let Some(d) = pending.pop() {
            for entry in std::fs::read_dir(&d).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    pending.push(path);
                } else if std::fs::read(&path).is_ok_and(|b| b.windows(needle.len()).any(|w| w == needle.as_bytes())) {
                    found.push(path);
                }
            }
        }
        found
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{files_containing, use_memory_store};
    use super::*;
    use std::collections::HashMap;

    /// A credential store that can be absent, or fail on chosen keys.
    #[derive(Default)]
    struct FakeVault {
        absent: bool,
        elsewhere: bool,
        entries: Mutex<HashMap<(String, String), String>>,
        failing: Mutex<HashMap<String, fn() -> StoreError>>,
    }

    impl FakeVault {
        fn fail(&self, key: &str, error: fn() -> StoreError) {
            self.failing.lock().insert(key.to_owned(), error);
        }

        fn heal(&self) {
            self.failing.lock().clear();
        }

        fn check(&self, key: &str) -> StoreResult<()> {
            if self.absent {
                return Err(StoreError::NoDefaultStore);
            }
            self.failing.lock().get(key).map_or(Ok(()), |e| Err(e()))
        }

        fn secrets(&self) -> Vec<String> {
            let mut all: Vec<_> = self.entries.lock().values().cloned().collect();
            all.sort();
            all
        }
    }

    impl Vault for FakeVault {
        fn available(&self) -> bool {
            !self.absent
        }
        fn get(&self, service: &str, key: &str) -> StoreResult<String> {
            self.check(key)?;
            self.entries.lock().get(&(service.to_owned(), key.to_owned())).cloned().ok_or(StoreError::NoEntry)
        }
        fn set(&self, service: &str, key: &str, secret: &str) -> StoreResult<()> {
            self.check(key)?;
            self.entries.lock().insert((service.to_owned(), key.to_owned()), secret.to_owned());
            Ok(())
        }
        fn delete(&self, service: &str, key: &str) -> StoreResult<()> {
            self.check(key)?;
            self.entries.lock().remove(&(service.to_owned(), key.to_owned())).map(|_| ()).ok_or(StoreError::NoEntry)
        }
        fn complete(&self) -> bool {
            !self.elsewhere
        }
    }

    fn platform() -> StoreError {
        StoreError::PlatformFailure("locked".into())
    }

    fn with_fake(path: &std::path::Path, vault: &Arc<FakeVault>) -> SecretFile {
        SecretFile::with_vault(path.to_path_buf(), |v| serde_json::from_value(v).ok(), vault.clone())
    }

    const OLD: &str = r#"{"https://a.example": "me\nold-a", "https://b.example": "me\nold-b"}"#;

    #[test]
    fn a_pending_plaintext_migration_can_be_retried_or_explicitly_discarded() {
        use LegacyPasswordAction::{Check, RemovePlaintext, Retry};
        for discard in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let path = tmp.path().join("ssh-passwords.json");
            let vault = Arc::new(FakeVault::default());
            let file = with_fake(&path, &vault);
            assert!(file.resolve_legacy(Check).unwrap().is_none());
            assert!(!path.exists());
            std::fs::write(&path, OLD).unwrap();
            vault.fail("https://b.example", platform);
            assert!(file.resolve_legacy(Retry).unwrap().is_some());
            assert!(file.resolve_legacy(Check).unwrap().is_some());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), OLD);
            if discard {
                assert!(file.resolve_legacy(RemovePlaintext).unwrap().is_none());
            }
            vault.heal();
            assert!(file.resolve_legacy(Retry).unwrap().is_none());
            // A stale action from another window cannot erase a migrated index.
            assert!(file.resolve_legacy(RemovePlaintext).unwrap().is_none());
            assert_eq!(files_containing(tmp.path(), "old-"), Vec::<PathBuf>::new());
            assert_eq!(file.get("https://a.example").as_deref(), Some("me\nold-a"));
            assert_eq!(file.get("https://b.example").as_deref(), (!discard).then_some("me\nold-b"));
        }
    }

    #[test]
    fn removing_plaintext_needs_no_vault_and_sets_an_unknown_format_aside() {
        use LegacyPasswordAction::{RemovePlaintext, Retry};
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ssh-passwords.json");
        let vault = Arc::new(FakeVault { absent: true, ..Default::default() });
        let file = with_fake(&path, &vault);
        std::fs::write(&path, OLD).unwrap();
        assert!(file.resolve_legacy(Retry).unwrap().is_some());
        assert!(file.resolve_legacy(RemovePlaintext).unwrap().is_none());
        assert!(files_containing(tmp.path(), "old-").is_empty());
        assert!(file.keys().is_empty());
        std::fs::write(&path, "unknown-format").unwrap();
        assert!(file.resolve_legacy(RemovePlaintext).unwrap().is_none());
        let aside = files_containing(tmp.path(), "unknown-format");
        assert_eq!(aside.len(), 1);
        assert_ne!(aside[0], path);
    }

    #[test]
    fn ssh_keeps_the_only_copy_until_the_user_can_choose_what_to_do() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ssh-passwords.json");
        let vault = Arc::new(FakeVault::default());
        let file = SecretFile { vault: vault.clone(), ..SecretFile::ssh_passwords(path.clone()) };
        vault.fail("box", || StoreError::TooLong("password".into(), 2560));
        std::fs::write(&path, r#"{"box":"legacy-value"}"#).unwrap();
        assert!(file.resolve_legacy(LegacyPasswordAction::Retry).unwrap().is_some());
        assert_eq!(file.get("box").as_deref(), Some("legacy-value"));
        assert_eq!(files_containing(tmp.path(), "legacy-value"), std::slice::from_ref(&path));
    }

    #[test]
    fn a_malformed_ssh_file_is_set_aside_instead_of_blocking_new_saves() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ssh-passwords.json");
        let vault = Arc::new(FakeVault::default());
        let file = SecretFile { vault: vault.clone(), ..SecretFile::ssh_passwords(path.clone()) };
        std::fs::write(&path, "{ malformed").unwrap();
        assert!(file.resolve_legacy(LegacyPasswordAction::Check).unwrap().is_none());
        let aside = files_containing(tmp.path(), "{ malformed");
        assert_eq!(aside.len(), 1);
        assert_ne!(aside[0], path);
        file.set("box", "new-value").unwrap();
        assert_eq!(file.get("box").as_deref(), Some("new-value"));
        assert!(files_containing(tmp.path(), "new-value").is_empty());
    }

    #[test]
    fn saved_secrets_never_reach_disk() {
        use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ssh-passwords.json");
        SecretFile::new(path.clone()).set("a", "hunter2-ssh").unwrap();
        assert_eq!(files_containing(tmp.path(), "hunter2-ssh"), Vec::<PathBuf>::new());
        let reopened = SecretFile::new(path);
        assert_eq!(reopened.get("a").as_deref(), Some("hunter2-ssh"));
        assert_eq!(reopened.keys(), ["a"]);
    }

    #[test]
    fn moves_plaintext_files_of_older_versions_off_disk() {
        use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("git-credentials.json");
        std::fs::write(&path, r#"{"https://example.com": "me\nold-pw"}"#).unwrap();
        let file = SecretFile::new(path.clone());
        assert_eq!(file.keys(), ["https://example.com"]);
        assert_eq!(files_containing(tmp.path(), "old-pw"), Vec::<PathBuf>::new());
        assert_eq!(SecretFile::new(path).get("https://example.com").as_deref(), Some("me\nold-pw"));
    }

    #[test]
    fn a_failed_move_keeps_the_old_file_and_the_retry_converges() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("git-credentials.json");
        std::fs::write(&path, OLD).unwrap();
        let vault = Arc::new(FakeVault::default());
        vault.fail("https://b.example", platform);

        let file = with_fake(&path, &vault);
        assert_eq!(file.get("https://a.example").as_deref(), Some("me\nold-a"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), OLD, "the old file is untouched");
        assert!(file.set("https://c.example", "me\nnew").unwrap_err().message.contains("locked"));

        vault.heal();
        assert_eq!(file.keys(), ["https://a.example", "https://b.example"]);
        assert_eq!(files_containing(tmp.path(), "old-a"), Vec::<PathBuf>::new());
        assert_eq!(vault.secrets(), ["me\nold-a", "me\nold-b"], "the retry overwrote, not copied");
        assert!(!path.with_extension("json.migrating").exists());
        assert_eq!(with_fake(&path, &vault).get("https://b.example").as_deref(), Some("me\nold-b"));
    }

    #[test]
    fn forgetting_during_a_pending_move_forgets_the_copy_too() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("git-credentials.json");
        std::fs::write(&path, OLD).unwrap();
        let vault = Arc::new(FakeVault::default());
        vault.fail("https://b.example", platform);

        let file = with_fake(&path, &vault);
        file.delete("https://a.example");
        vault.heal();
        assert_eq!(file.keys(), ["https://b.example"]);
        assert_eq!(vault.secrets(), ["me\nold-b"]);
    }

    #[test]
    fn a_secret_the_store_refuses_for_good_is_forgotten_and_does_not_block_saving() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("git-credentials.json");
        std::fs::write(&path, OLD).unwrap();
        let vault = Arc::new(FakeVault::default());
        vault.fail("https://b.example", || StoreError::TooLong("password".into(), 2560));

        let file = with_fake(&path, &vault);
        assert_eq!(file.keys(), ["https://a.example"]);
        assert_eq!(files_containing(tmp.path(), "old-b"), Vec::<PathBuf>::new());
        file.set("https://c.example", "me\nnew").unwrap();
        assert_eq!(file.get("https://c.example").as_deref(), Some("me\nnew"));
    }

    #[test]
    fn without_a_credential_store_the_old_file_is_read_and_nothing_new_is_saved() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("git-credentials.json");
        std::fs::write(&path, OLD).unwrap();
        let vault = Arc::new(FakeVault { absent: true, ..Default::default() });

        let file = with_fake(&path, &vault);
        assert_eq!(file.get("https://a.example").as_deref(), Some("me\nold-a"));
        assert!(file.set("https://c.example", "me\nnew").unwrap_err().message.contains("no credential store"));
        assert_eq!(files_containing(tmp.path(), "me\nnew"), Vec::<PathBuf>::new());
        assert!(!path.with_extension("json.migrating").exists());

        file.delete("https://a.example");
        assert_eq!(file.keys(), ["https://b.example"]);
        assert_eq!(files_containing(tmp.path(), "old-a"), Vec::<PathBuf>::new());
    }

    #[test]
    fn forgets_only_what_the_store_forgot() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = Arc::new(FakeVault::default());
        let file = with_fake(&tmp.path().join("ssh-passwords.json"), &vault);
        file.set("a", "pw").unwrap();
        vault.fail("a", platform);
        file.delete("a");
        assert_eq!(file.keys(), ["a"], "still listed, so that forgetting can be retried");
        vault.heal();
        file.delete("a");
        assert_eq!(file.keys(), Vec::<String>::new());
        assert_eq!(vault.secrets(), Vec::<String>::new());
    }

    #[test]
    fn a_secret_removed_outside_the_app_is_no_longer_listed() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = Arc::new(FakeVault::default());
        let file = with_fake(&tmp.path().join("ssh-passwords.json"), &vault);
        file.set("a", "pw").unwrap();
        vault.entries.lock().clear();
        assert_eq!(file.get("a"), None);
        assert_eq!(file.keys(), Vec::<String>::new());
    }

    #[test]
    fn a_failed_index_write_takes_the_secret_back_out_of_the_store() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ssh-passwords.json");
        std::fs::create_dir(&path).unwrap();
        let vault = Arc::new(FakeVault::default());
        assert!(with_fake(&path, &vault).set("a", "pw").is_err());
        assert_eq!(vault.secrets(), Vec::<String>::new());
    }

    #[test]
    fn a_secret_kept_elsewhere_is_listed_before_it_is_sent() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ssh-passwords.json");
        let vault = Arc::new(FakeVault { elsewhere: true, ..Default::default() });
        vault.fail("a", platform);
        let file = with_fake(&path, &vault);
        let blocked = path.with_extension("json.tmp");
        std::fs::create_dir(&blocked).unwrap();
        assert!(!file.set("a", "pw").unwrap_err().message.contains("locked"), "not sent without an index");
        std::fs::remove_dir(&blocked).unwrap();

        assert!(file.set("a", "pw").unwrap_err().message.contains("locked"));
        assert_eq!(with_fake(&path, &vault).keys(), ["a"], "it may have been saved");
        vault.heal();
        assert_eq!(file.get("a"), None);
    }

    #[test]
    fn an_unreadable_file_is_set_aside_not_overwritten() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ssh-passwords.json");
        std::fs::write(&path, "{ not json").unwrap();
        let vault = Arc::new(FakeVault::default());
        let file = with_fake(&path, &vault);
        assert_eq!(file.keys(), Vec::<String>::new());
        file.set("a", "pw").unwrap();
        std::fs::write(&path, "{ not json either").unwrap();
        assert_eq!(file.keys(), Vec::<String>::new());
        assert_eq!(files_containing(tmp.path(), "{ not json").len(), 2, "both kept, neither overwritten");
    }

    #[test]
    fn stores_and_forgets_secrets() {
        use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let file = SecretFile::new(tmp.path().join("ssh-passwords.json"));
        file.set("a", "pw").unwrap();
        assert_eq!(file.get("a").as_deref(), Some("pw"));
        file.delete("a");
        assert_eq!(file.get("a"), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(tmp.path().join("ssh-passwords.json")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    /// A credential store that behaves like the Linux Secret Service client:
    /// its blocking API runs a tokio runtime.
    #[derive(Default)]
    struct NestedRuntimeVault {
        entries: Mutex<HashMap<(String, String), String>>,
    }

    fn nested_runtime() {
        tokio::runtime::Builder::new_multi_thread().build().expect("a nested runtime").block_on(async {});
    }

    impl Vault for NestedRuntimeVault {
        fn available(&self) -> bool {
            true
        }
        fn get(&self, service: &str, key: &str) -> StoreResult<String> {
            nested_runtime();
            self.entries.lock().get(&(service.to_owned(), key.to_owned())).cloned().ok_or(StoreError::NoEntry)
        }
        fn set(&self, service: &str, key: &str, secret: &str) -> StoreResult<()> {
            nested_runtime();
            self.entries.lock().insert((service.to_owned(), key.to_owned()), secret.to_owned());
            Ok(())
        }
        fn delete(&self, service: &str, key: &str) -> StoreResult<()> {
            nested_runtime();
            self.entries.lock().remove(&(service.to_owned(), key.to_owned())).map(|_| ()).ok_or(StoreError::NoEntry)
        }
    }

    /// Saving a password from a Tauri command runs on a tokio runtime; the
    /// Secret Service's blocking client starts a runtime of its own and panics
    /// when both share a thread ("Cannot start a runtime from within a runtime").
    #[tokio::test(flavor = "multi_thread")]
    async fn credential_store_access_leaves_the_async_runtime_first() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = Arc::new(NestedRuntimeVault::default());
        let file =
            SecretFile::with_vault(tmp.path().join("db-passwords.json"), |v| serde_json::from_value(v).ok(), vault);
        file.set("s1", "hunter2").unwrap();
        assert_eq!(file.get("s1").as_deref(), Some("hunter2"));
        assert_eq!(file.keys(), ["s1"]);
        file.delete("s1");
        assert_eq!(file.get("s1"), None);
    }
}
