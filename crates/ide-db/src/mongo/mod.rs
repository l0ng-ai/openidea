//! MongoDB: connections and introspection through the official driver. Databases take the
//! place of schemas (as on MySQL), so one client serves every database of the server.
//! Running statements and editing documents are not supported yet.

pub(crate) mod meta;
pub(crate) mod options;

use crate::DataSource;
use ide_core::{IdeError, IdeResult, error::ErrorKind};
use mongodb::{
    Client,
    bson::{Document, doc},
    error::{Error, ErrorKind as MongoErrorKind},
};
use std::sync::atomic::{AtomicBool, Ordering};

/// Server error codes (`error_codes.yml` of the MongoDB server).
const AUTHENTICATION_FAILED: i32 = 18;

/// The connections to one server or cluster. The driver keeps the pool itself.
pub struct MongoPool {
    client: Client,
    /// The configured database: shown even when it is one of the system ones.
    database: String,
    closed: AtomicBool,
}

impl MongoPool {
    pub(crate) async fn connect(source: &DataSource, password: Option<&str>) -> IdeResult<Self> {
        let options = options::client_options(source, password).await?;
        let pool = Self {
            client: Client::with_options(options).map_err(mongo_err)?,
            database: source.resolved()?.database,
            closed: AtomicBool::new(false),
        };
        // The driver connects lazily; bad settings have to fail here. `ping` needs no sign-in,
        // but the driver authenticates every connection before using it.
        if let Err(e) = pool.ping().await {
            pool.close().await;
            return Err(e);
        }
        Ok(pool)
    }

    async fn admin(&self, command: Document) -> IdeResult<Document> {
        self.client.database("admin").run_command(command).await.map_err(mongo_err)
    }

    pub(crate) async fn ping(&self) -> IdeResult<()> {
        self.admin(doc! { "ping": 1 }).await.map(drop)
    }

    pub(crate) async fn version(&self) -> IdeResult<String> {
        let info = self.admin(doc! { "buildInfo": 1 }).await?;
        Ok(format!("MongoDB {}", info.get_str("version").unwrap_or_default()).trim_end().to_owned())
    }

    pub(crate) async fn close(&self) {
        if !self.closed.swap(true, Ordering::Relaxed) {
            self.client.clone().shutdown().immediate(true).await;
        }
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }
}

/// What every path that runs SQL answers for a MongoDB data source.
pub(crate) fn unsupported() -> IdeError {
    IdeError::invalid("MongoDB data sources can only be browsed: running statements is not supported yet")
}

pub(crate) fn mongo_err(e: Error) -> IdeError {
    let (kind, message) = match e.kind.as_ref() {
        // Asks for the password again.
        MongoErrorKind::Authentication { message, .. } => (ErrorKind::PermissionDenied, message.clone()),
        MongoErrorKind::Command(c) if c.code == AUTHENTICATION_FAILED => {
            (ErrorKind::PermissionDenied, c.message.clone())
        }
        MongoErrorKind::Command(c) => (ErrorKind::InvalidInput, format!("{} ({})", c.message, c.code_name)),
        MongoErrorKind::InvalidArgument { message, .. } | MongoErrorKind::InvalidTlsConfig { message, .. } => {
            (ErrorKind::InvalidInput, message.clone())
        }
        MongoErrorKind::ServerSelection { message, .. } | MongoErrorKind::DnsResolve { message, .. } => {
            (ErrorKind::Io, message.clone())
        }
        kind => (ErrorKind::Io, kind.to_string()),
    };
    IdeError::new(kind, format!("MongoDB: {message}"))
}
