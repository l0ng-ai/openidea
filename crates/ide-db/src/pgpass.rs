//! Only a reviewed desktop source can ask for a password. Keep the lookup identity separate
//! from the address SQLx dials (the local end of a tunnel), including for new pool connections.
use crate::{DataSource, DbAuth, DbDriver, DbManager, DbSshAuth, local_settings::persist_local};
use ide_core::{IdeError, IdeResult};
#[cfg(unix)]
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use zeroize::Zeroizing;

const REVIEW: &str = "Review the PostgreSQL password file destination in the local data source dialog";
const UNAVAILABLE: &str =
    "No matching PostgreSQL password or unsafe password file. Check the entry, owner and permissions (0600).";

#[derive(Clone)]
pub(crate) struct PgLogin {
    trusted: Arc<AtomicBool>,
    route: Option<crate::route::RouteSlot>,
    approval: PathBuf,
    fingerprint: String,
    fields: [String; 4],
    ssh_host: Option<String>,
    files: Option<String>,
}

fn valid_host(host: &str) -> bool {
    host.parse::<std::net::IpAddr>().is_ok()
        || (!host.is_empty() && host.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_')))
}

impl DataSource {
    pub(crate) fn validate_pgpass(&self) -> IdeResult<()> {
        if self.auth != DbAuth::Pgpass {
            return Ok(());
        }
        let literal = |v: &str| {
            !v.is_empty() && v.trim() == v && !v.contains(['*', '?', '/', '@', '=']) && !v.contains(char::is_control)
        };
        if !cfg!(unix)
            || self.driver != DbDriver::Postgres
            || self.plugin_owner.is_some()
            || self.duck_lake.is_some()
            || self.id.is_empty()
            || self.id.contains(':')
            || self.url_only
            || !self.url.is_empty()
            || !valid_host(&self.host)
            || self.port == Some(0)
            || !literal(&self.database)
            || !literal(&self.user)
            || self.save_password
            || self.external_tunnel.is_some()
        {
            return Err(IdeError::invalid(
                "Use a local PostgreSQL source with an explicit host, database and user for password file authentication",
            ));
        }
        if self.properties.iter().any(|p| !matches!(p.name.trim(), "" | "connect_timeout" | "statement_cache_capacity"))
        {
            return Err(IdeError::invalid(
                "Only connect_timeout and statement_cache_capacity are supported with a password file",
            ));
        }
        Ok(())
    }
}

impl DbManager {
    pub fn with_project_trust(mut self, trusted: Arc<AtomicBool>) -> Self {
        self.project_trust = trusted;
        self
    }

    pub(super) async fn pg_login(&self, source: &DataSource) -> IdeResult<PgLogin> {
        if source.auth != DbAuth::Pgpass || !self.local_external_tunnels || !self.project_trust.load(Ordering::Acquire)
        {
            return Err(IdeError::invalid(REVIEW));
        }
        source.validate_pgpass()?;
        // SQLx also imports these options in new_without_pgpass and has no API to clear them.
        if ["PGSSLCERT", "PGSSLKEY", "PGSSLROOTCERT", "PGOPTIONS"].iter().any(|key| std::env::var_os(key).is_some()) {
            return Err(IdeError::invalid(
                "Clear PostgreSQL TLS file and startup option overrides before using a password file",
            ));
        }
        let dir = &self.global.as_ref().ok_or_else(|| IdeError::invalid(REVIEW))?.0;
        let key =
            serde_json::to_vec(&((!source.global).then_some(self.root.as_os_str().as_encoded_bytes()), &source.id))
                .map_err(|_| IdeError::invalid(REVIEW))?;
        let fields = [
            source.host.clone(),
            source.port.unwrap_or(5432).to_string(),
            source.database.clone(),
            source.user.clone(),
        ];
        let ssh = source.ssh.as_ref().filter(|s| s.enabled);
        let ssh_host = if let Some(ssh) = ssh {
            let target = if ssh.config.trim().is_empty() {
                ssh.target()
            } else {
                ide_ssh::SshTarget::from(&self.ssh.config(ssh.config.trim())?)
            };
            let manager = self.ssh.clone();
            let host = tokio::task::spawn_blocking(move || manager.review_host(&target))
                .await
                .map_err(|_| IdeError::invalid(REVIEW))?;
            if !valid_host(&host) {
                return Err(IdeError::invalid(REVIEW));
            }
            Some(host)
        } else {
            None
        };
        let settings = serde_json::to_vec(&(&fields, &ssh_host)).map_err(|_| IdeError::invalid(REVIEW))?;
        // A project cannot grant itself access to a new local file by keeping the same server.
        // Shared SSH profiles already belong to the desktop settings.
        let key_file = ssh
            .filter(|s| s.config.trim().is_empty() && s.auth == DbSshAuth::KeyPair)
            .map_or("", |s| s.key_file.trim());
        let paths = [source.ssl_ca_file.trim(), source.ssl_cert_file.trim(), source.ssl_key_file.trim(), key_file];
        let files = if paths.iter().all(|p| p.is_empty()) {
            None
        } else {
            if paths.iter().any(|p| !p.is_empty() && !ide_ssh::expand(p).is_absolute()) {
                return Err(IdeError::invalid("Choose absolute paths for SSH keys and TLS files"));
            }
            Some(blake3::hash(&serde_json::to_vec(&paths).map_err(|_| IdeError::invalid(REVIEW))?).to_string())
        };
        Ok(PgLogin {
            trusted: self.project_trust.clone(),
            route: None,
            approval: dir.join("database-pgpass-approvals").join(blake3::hash(&key).to_hex().as_str()),
            fingerprint: blake3::hash(&settings).to_string(),
            fields,
            ssh_host,
            files,
        })
    }

    /// Desktop preview only. Never opens a key, certificate or PostgreSQL password file.
    pub async fn pgpass_review(&self, source: &DataSource) -> IdeResult<(Option<String>, bool, bool)> {
        let login = self.pg_login(source).await?;
        let (destination, files) = login.approved().await;
        Ok((login.ssh_host, destination, files))
    }

    /// Reject a profile edit between displaying the resolved host and clicking Test or OK.
    pub async fn approve_pgpass(&self, source: &DataSource, reviewed_host: Option<&str>) -> IdeResult<()> {
        let login = self.pg_login(source).await?;
        if login.ssh_host.as_deref() != reviewed_host {
            return Err(IdeError::invalid(REVIEW));
        }
        tokio::task::spawn_blocking(move || {
            if !login.trusted.load(Ordering::Acquire) {
                return Err(IdeError::invalid(REVIEW));
            }
            let record = format!("{}\n{}", login.fingerprint, login.files.as_deref().unwrap_or_default());
            persist_local(&login.approval, record.as_bytes())
        })
        .await
        .map_err(|_| IdeError::invalid(REVIEW))?
    }

    pub(super) async fn authorized_pgpass(
        &self,
        source: &DataSource,
        database: Option<&str>,
    ) -> IdeResult<Option<Arc<PgLogin>>> {
        if source.auth != DbAuth::Pgpass {
            return Ok(None);
        }
        if database.is_some_and(|db| db != source.database) {
            return Err(IdeError::invalid(REVIEW));
        }
        let login = Arc::new(self.pg_login(source).await?);
        login.check().await?;
        Ok(Some(login))
    }
}

impl ide_ssh::session::DestinationReview for PgLogin {
    fn check_host<'a>(&'a self, host: &'a str) -> std::pin::Pin<Box<dyn Future<Output = IdeResult<()>> + Send + 'a>> {
        Box::pin(async move {
            if self.ssh_host.as_deref() != Some(host) {
                return Err(IdeError::invalid("Review the changed SSH destination"));
            }
            self.check().await
        })
    }
}

impl PgLogin {
    // A pool handle can outlive its Connection. Never reuse a released loopback port.
    pub(super) fn bind_route(login: &mut Option<Arc<Self>>, route: &Option<crate::route::RouteSlot>) {
        if let Some(login) = login {
            Arc::make_mut(login).route = route.clone();
        }
    }

    pub(super) fn matches(&self, other: &Self) -> bool {
        self.approval == other.approval && self.fingerprint == other.fingerprint && self.files == other.files
    }

    async fn approved(&self) -> (bool, bool) {
        let record = tokio::fs::read_to_string(&self.approval).await.unwrap_or_default();
        let (destination, files) = record.split_once('\n').unwrap_or_default();
        (destination == self.fingerprint, self.files.as_deref().is_none_or(|f| f == files))
    }

    pub(super) async fn check(&self) -> IdeResult<()> {
        if !self.trusted.load(Ordering::Acquire)
            || self.route.as_ref().is_some_and(|route| route.get().is_none_or(crate::route::Route::is_closed))
            || self.approved().await != (true, true)
            || !self.trusted.load(Ordering::Acquire)
        {
            return Err(IdeError::invalid(REVIEW));
        }
        Ok(())
    }

    pub(super) async fn password(self: &Arc<Self>) -> IdeResult<Zeroizing<String>> {
        self.check().await?;
        let login = self.clone();
        tokio::task::spawn_blocking(move || {
            let path = match std::env::var_os("PGPASSFILE") {
                Some(path) => PathBuf::from(path),
                None => std::env::home_dir()?.join(".pgpass"),
            };
            if !path.is_absolute() || !login.trusted.load(Ordering::Acquire) {
                return None;
            }
            read_password(&path, &login.fields)
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| IdeError::invalid(UNAVAILABLE))
    }
}

#[cfg(unix)]
fn read_password(path: &Path, fields: &[String; 4]) -> Option<Zeroizing<String>> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let file =
        std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path).ok()?;
    let meta = file.metadata().ok()?;
    // SAFETY: geteuid takes no arguments and cannot fail.
    if !meta.is_file() || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
        return None;
    }
    const LIMIT: u64 = 1024 * 1024;
    let mut contents = Zeroizing::new(String::new());
    if file.take(LIMIT + 1).read_to_string(&mut contents).ok()? as u64 > LIMIT {
        return None;
    }
    contents.lines().filter(|line| !line.starts_with('#')).find_map(|line| entry(line, fields))
}

#[cfg(not(unix))]
fn read_password(_: &Path, _: &[String; 4]) -> Option<Zeroizing<String>> {
    None
}

// SQLx's private reader logs malformed lines and falls back after a PGPASSFILE miss.
#[cfg(unix)]
fn entry(line: &str, fields: &[String; 4]) -> Option<Zeroizing<String>> {
    let mut chars = line.chars();
    for field in fields {
        let wildcard = chars.as_str().starts_with("*:");
        let mut value = Zeroizing::new(String::new());
        loop {
            match chars.next()? {
                ':' => break,
                '\\' => value.push(chars.next()?),
                ch => value.push(ch),
            }
        }
        if !wildcard && value.as_str() != field {
            return None;
        }
    }
    let mut password = Zeroizing::new(String::new());
    while let Some(ch) = chars.next() {
        password.push(if ch == '\\' { chars.next()? } else { ch });
    }
    (!password.is_empty() && !password.contains('\0')).then_some(password)
}
