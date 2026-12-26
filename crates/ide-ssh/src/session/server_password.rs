//! Passwords requested after a public key was accepted. Only a verified hop can reuse one.
use super::{Client, Handle, Hop, KeyPassphrases, UserWait, denied, io};
use crate::secrets::SecretFile;
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

#[derive(Default)]
enum Entry {
    #[default]
    Stored,
    SessionOnly(String),
    Rejected,
}

/// Serialize the prompt and the first sign-in per account, including private sessions and jump hosts.
pub struct ServerPasswords {
    saved: Arc<SecretFile>,
    entries: Mutex<HashMap<String, Arc<AsyncMutex<Entry>>>>,
}

impl ServerPasswords {
    pub(crate) fn new(saved: SecretFile) -> Self {
        Self { saved: Arc::new(saved), entries: Mutex::default() }
    }

    async fn access<T: Send + 'static>(
        &self,
        id: &str,
        f: impl FnOnce(&SecretFile, &str) -> T + Send + 'static,
    ) -> IdeResult<T> {
        let (saved, id) = (self.saved.clone(), id.to_owned());
        tokio::task::spawn_blocking(move || f(&saved, &id)).await.map_err(|e| IdeError::internal(e.to_string()))
    }
}

pub(super) trait Verify {
    fn verify(&mut self, user: &str, password: String) -> impl Future<Output = IdeResult<bool>> + Send;
}

impl Verify for Handle<Client> {
    async fn verify(&mut self, user: &str, password: String) -> IdeResult<bool> {
        self.authenticate_password(user, password).await.map(|result| result.success()).map_err(|e| io(e.to_string()))
    }
}

pub(super) async fn authenticate(
    hop: &Hop,
    fingerprint: Option<&str>,
    keys: Option<&dyn KeyPassphrases>,
    waited: &UserWait,
    server: &mut impl Verify,
) -> IdeResult<()> {
    let required =
        || denied(format!("SSH server requires a password after public key authentication for {}", hop.label()));
    let keys = keys.ok_or_else(required)?;
    let store = fingerprint.zip(keys.server_passwords()).map(|(fingerprint, store)| {
        // User names may contain '@', so the display label alone is ambiguous.
        let id = format!("{fingerprint}:{}:{}", hop.user.len(), hop.label());
        (store, id)
    });
    let mut locked = None;
    if let Some((store, id)) = &store {
        let entry = store.entries.lock().entry(id.clone()).or_default().clone();
        let mut entry = waited.answer(entry.lock_owned()).await;
        let known = match &*entry {
            Entry::Stored => waited.answer(store.access(id, SecretFile::get)).await?,
            Entry::SessionOnly(password) => Some(password.clone()),
            Entry::Rejected => None,
        };
        if let Some(password) = known {
            if server.verify(&hop.user, password).await? {
                return Ok(());
            }
            // An explicit rejection invalidates the password. A transport error above does not.
            *entry = Entry::Rejected;
            waited.answer(store.access(id, SecretFile::delete)).await?;
        }
        locked = Some(entry);
    }

    let question = keys.ask_password(&hop.user, &hop.host, store.is_some()).ok_or_else(required)?;
    let (password, remember) = waited.answer(question).await.ok_or_else(IdeError::cancelled)?;
    if !server.verify(&hop.user, password.clone()).await? {
        return Err(denied(format!("SSH server password rejected for {}", hop.label())));
    }
    if remember && let (Some((store, id)), Some(mut entry)) = (store, locked) {
        let secret = password.clone();
        match waited.answer(store.access(&id, move |saved, key| saved.set(key, &secret))).await? {
            Ok(()) => *entry = Entry::Stored,
            Err(e) => {
                tracing::warn!("SSH server password kept for this session only: {}", e.message);
                *entry = Entry::SessionOnly(password);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SshManager;
    use crate::secrets::testing::{files_containing, use_memory_store};
    use crate::target::{SshTarget, resolve_hops};
    use ide_core::error::ErrorKind;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Mock<F>(F);

    impl<F: FnMut(String) -> IdeResult<bool> + Send> Verify for Mock<F> {
        async fn verify(&mut self, user: &str, password: String) -> IdeResult<bool> {
            assert_eq!(user, "dev");
            (self.0)(password)
        }
    }

    fn hop() -> Hop {
        let target = SshTarget { host: "example.test".into(), user: "dev".into(), ..Default::default() };
        resolve_hops(&target, None).unwrap().pop().unwrap()
    }

    fn manager(dir: &tempfile::TempDir) -> SshManager {
        use_memory_store();
        SshManager::new(dir.path().join("passwords.json"))
    }

    fn answer(manager: &SshManager, password: &'static str, remember: bool) {
        manager.set_auth_prompt(Arc::new(move |_, offered| {
            assert!(offered);
            Box::pin(async move { Some((password.to_owned(), remember)) })
        }));
    }

    async fn login(m: &SshManager, password: &str) -> IdeResult<()> {
        authenticate(&hop(), Some("key"), Some(m), &UserWait::default(), &mut Mock(|p: String| Ok(p == password))).await
    }

    #[tokio::test]
    async fn remembered_password_survives_restart_and_is_scoped_to_the_verified_account() {
        let dir = tempfile::tempdir().unwrap();
        let m = manager(&dir);
        answer(&m, "saved-server-secret", true);
        login(&m, "saved-server-secret").await.unwrap();
        assert!(files_containing(dir.path(), "saved-server-secret").is_empty());
        drop(m);
        let restarted = manager(&dir);
        login(&restarted, "saved-server-secret").await.unwrap();

        for (other, key) in [
            (Hop { port: 2200, ..hop() }, Some("key")),
            (Hop { user: "other".into(), ..hop() }, Some("key")),
            (Hop { host: "jump.test".into(), ..hop() }, Some("key")),
            (hop(), Some("other key")),
            (hop(), None),
        ] {
            let error = authenticate(
                &other,
                key,
                Some(&restarted),
                &UserWait::default(),
                &mut Mock(|_| panic!("password for a different account or host")),
            )
            .await
            .unwrap_err();
            assert_eq!(error.kind, ErrorKind::PermissionDenied);
        }
    }

    #[tokio::test]
    async fn rejected_password_is_replaced_but_transport_errors_leave_it_alone() {
        let dir = tempfile::tempdir().unwrap();
        let m = manager(&dir);
        answer(&m, "old", true);
        login(&m, "old").await.unwrap();
        let m = manager(&dir);
        let result = authenticate(
            &hop(),
            Some("key"),
            Some(&m),
            &UserWait::default(),
            &mut Mock(|_| Err(IdeError::internal("interrupted"))),
        )
        .await;
        assert!(result.is_err());
        login(&m, "old").await.unwrap();
        answer(&m, "new", true);
        let mut attempted = Vec::new();
        authenticate(
            &hop(),
            Some("key"),
            Some(&m),
            &UserWait::default(),
            &mut Mock(|p: String| {
                attempted.push(p.clone());
                Ok(p == "new")
            }),
        )
        .await
        .unwrap();
        assert_eq!(attempted, ["old", "new"]);
        login(&manager(&dir), "new").await.unwrap();
    }

    #[tokio::test]
    async fn unchecked_wrong_cancelled_and_unverified_answers_are_never_reused() {
        let dir = tempfile::tempdir().unwrap();
        let m = manager(&dir);
        answer(&m, "wrong", true);
        assert!(login(&m, "expected").await.is_err());
        answer(&m, "once", false);
        login(&m, "once").await.unwrap();
        m.set_auth_prompt(Arc::new(|_, offered| {
            assert!(!offered);
            Box::pin(async { Some(("unverified".into(), true)) })
        }));
        authenticate(&hop(), None, Some(&m), &UserWait::default(), &mut Mock(|_| Ok(true))).await.unwrap();
        m.set_auth_prompt(Arc::new(|_, _| Box::pin(async { None })));
        let e = authenticate(
            &hop(),
            Some("key"),
            Some(&m),
            &UserWait::default(),
            &mut Mock(|_| panic!("unexpected reuse")),
        )
        .await
        .unwrap_err();
        assert_eq!(e.kind, ErrorKind::Cancelled);
        assert!(m.server_passwords().unwrap().saved.keys().is_empty());
    }

    #[tokio::test]
    async fn failed_save_is_session_only_and_never_writes_the_password() {
        let dir = tempfile::tempdir().unwrap();
        // Make the credential index inaccessible without using the real OS store.
        std::fs::create_dir(dir.path().join("passwords.servers.json")).unwrap();
        let m = manager(&dir);
        answer(&m, "session-only-secret", true);
        login(&m, "session-only-secret").await.unwrap();
        m.set_auth_prompt(Arc::new(|_, _| panic!("a session-only password should be reused")));
        login(&m, "session-only-secret").await.unwrap();
        assert!(login(&manager(&dir), "session-only-secret").await.is_err());
        assert!(files_containing(dir.path(), "session-only-secret").is_empty());
    }

    #[tokio::test]
    async fn concurrent_connections_share_one_prompt() {
        let dir = tempfile::tempdir().unwrap();
        let m = manager(&dir);
        let prompts = Arc::new(AtomicUsize::new(0));
        let count = prompts.clone();
        m.set_auth_prompt(Arc::new(move |_, _| {
            count.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Some(("shared".into(), true)) })
        }));
        let (first, second) = tokio::join!(login(&m, "shared"), login(&m, "shared"));
        first.unwrap();
        second.unwrap();
        assert_eq!(prompts.load(Ordering::SeqCst), 1);
    }
}
