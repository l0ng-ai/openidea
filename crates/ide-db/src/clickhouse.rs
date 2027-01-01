use crate::ConsoleId;
use crate::conn::{QueryResult, ResultColumn, Setup};
use crate::source::{DataSource, DbSslMode, DbTxMode};
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use parking_lot::RwLock;
use reqwest::{Client, RequestBuilder, StatusCode, Url};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, MutexGuard};

#[derive(Clone)]
pub struct ClickhousePool(Arc<State>);

struct State {
    client: RwLock<Option<Client>>,
    endpoint: Url,
    user: String,
    password: String,
    database: String,
    settings: Vec<(String, String)>,
    read_only: bool,
    connect_timeout: Duration,
    startup_statements: Vec<String>,
    use_http_session: bool,
    session: SessionSlot,
    console_sessions: parking_lot::Mutex<HashMap<(String, String), Arc<SessionSlot>>>,
    closed: CancellationToken,
}

type SessionSlot = Mutex<Option<Session>>;

#[derive(Clone, Default)]
struct Session {
    id: Option<String>,
    initialized: bool,
    strict_read_only: bool,
}

/// The response format: a names line, a types line, then one JSON array per row, so rows past
/// the grid's limit are skipped without being parsed.
const FORMAT: &str = "JSONCompactEachRowWithNamesAndTypes";
const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(600);
const SESSION_LOST: &str = "ClickHouse HTTP session expired or is missing on this node (code 372). Reconnect to start a new session. Behind a load balancer, use one node or session affinity, or set use_http_session=false in Advanced for independent queries.";

pub(crate) fn transaction_error() -> IdeError {
    IdeError::invalid("ClickHouse HTTP does not support SQL transactions; use auto-commit and run writes directly")
}

impl ClickhousePool {
    pub(crate) async fn connect(source: &DataSource, password: Option<&str>, setup: Setup) -> IdeResult<Self> {
        if source.options.transaction == DbTxMode::Manual {
            return Err(transaction_error());
        }
        let mut use_http_session = None;
        let mut read_timeout = None;
        let mut settings = Vec::with_capacity(setup.params.len());
        for (name, value) in setup.params {
            if name.eq_ignore_ascii_case("use_http_session") {
                if use_http_session.is_some() {
                    return Err(IdeError::invalid("ClickHouse use_http_session must be specified only once"));
                }
                use_http_session = Some(if value.eq_ignore_ascii_case("true") {
                    true
                } else if value.eq_ignore_ascii_case("false") {
                    false
                } else {
                    return Err(IdeError::invalid("ClickHouse use_http_session must be true or false"));
                });
            } else if name.eq_ignore_ascii_case("http_read_timeout") {
                if read_timeout.is_some() {
                    return Err(IdeError::invalid("ClickHouse http_read_timeout must be specified only once"));
                }
                let seconds = value.parse::<std::num::NonZeroU32>().map_err(|_| {
                    IdeError::invalid("ClickHouse http_read_timeout must be a positive whole number of seconds")
                })?;
                read_timeout = Some(Duration::from_secs(u64::from(seconds.get())));
            } else if reserved_setting(&name) {
                return Err(IdeError::invalid(format!("ClickHouse HTTP manages the {name} setting")));
            } else {
                settings.push((name, value));
            }
        }
        let use_http_session = use_http_session.unwrap_or(true);
        if !use_http_session && (!setup.statements.is_empty() || !source.options.startup_script.trim().is_empty()) {
            return Err(IdeError::invalid(
                "ClickHouse use_http_session=false does not support startup scripts; configure database and settings on the data source for each request",
            ));
        }
        let secure = matches!(source.ssl, DbSslMode::Require | DbSslMode::VerifyCa | DbSslMode::VerifyFull);
        let tls_files = [&source.ssl_ca_file, &source.ssl_cert_file, &source.ssl_key_file];
        if !secure && tls_files.iter().any(|p| !p.trim().is_empty()) {
            return Err(IdeError::invalid(
                "ClickHouse TLS certificate files require an SSL mode of Require, Verify CA, or Verify Full",
            ));
        }
        let host = source.host.trim();
        if host.is_empty() || host.contains(['/', '@', '?', '#']) {
            return Err(IdeError::invalid("ClickHouse host must contain only a hostname or IP address"));
        }
        let host = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.to_owned() };
        let scheme = if secure { "https" } else { "http" };
        let port = source.port.unwrap_or(if secure { 8443 } else { 8123 });
        let endpoint = Url::parse(&format!("{scheme}://{host}:{port}/"))
            .map_err(|_| IdeError::invalid("invalid ClickHouse HTTP host or port"))?;
        let timeout = setup.connect_timeout.unwrap_or(Duration::from_secs(30));
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut builder = Client::builder()
            .connect_timeout(timeout)
            .read_timeout(read_timeout.unwrap_or(DEFAULT_READ_TIMEOUT))
            .pool_max_idle_per_host(4)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("OpenIDEA/", env!("CARGO_PKG_VERSION")));
        let ca = source.ssl_ca_file.trim();
        if !ca.is_empty() {
            let pem = read_pem(ca, "CA certificate")?;
            let certificates = reqwest::Certificate::from_pem_bundle(&pem)
                .map_err(|_| IdeError::invalid("invalid ClickHouse CA certificate PEM"))?;
            if certificates.is_empty() {
                return Err(IdeError::invalid("ClickHouse CA certificate PEM contains no certificates"));
            }
            builder = builder.tls_certs_only(certificates);
        }
        if source.ssl == DbSslMode::VerifyCa {
            if ca.is_empty() {
                return Err(IdeError::invalid("ClickHouse Verify CA requires a CA certificate file"));
            }
            builder = builder.tls_danger_accept_invalid_hostnames(true);
        }
        let cert = source.ssl_cert_file.trim();
        let key = source.ssl_key_file.trim();
        if cert.is_empty() != key.is_empty() {
            return Err(IdeError::invalid("ClickHouse client TLS requires both certificate and key files"));
        }
        if !cert.is_empty() {
            let mut pem = read_pem(cert, "client certificate")?;
            pem.push(b'\n');
            pem.extend(read_pem(key, "client key")?);
            let identity = reqwest::Identity::from_pem(&pem)
                .map_err(|_| IdeError::invalid("invalid ClickHouse client certificate or key PEM"))?;
            builder = builder.identity(identity);
        }
        let proxy = ide_core::proxy_settings::proxy();
        let client = ide_http::client::with_proxy(builder, &proxy).build().map_err(http_error)?;
        let database = if source.options.default_schema.trim().is_empty() {
            source.database.trim()
        } else {
            source.options.default_schema.trim()
        };
        let pool = Self(Arc::new(State {
            client: RwLock::new(Some(client)),
            endpoint,
            user: if source.user.is_empty() { "default".into() } else { source.user.clone() },
            password: password.unwrap_or_default().to_owned(),
            database: database.into(),
            settings,
            read_only: source.read_only,
            connect_timeout: timeout,
            startup_statements: setup.statements,
            use_http_session,
            session: Mutex::new(None),
            console_sessions: parking_lot::Mutex::new(HashMap::new()),
            closed: CancellationToken::new(),
        }));
        let cancel = CancellationToken::new();
        if let Err(error) = pool.session(&pool.0.session, &cancel).await {
            pool.close();
            return Err(error);
        }
        Ok(pool)
    }

    async fn session<'a>(
        &self,
        slot: &'a SessionSlot,
        cancel: &CancellationToken,
    ) -> IdeResult<MutexGuard<'a, Option<Session>>> {
        let mut slot = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
            () = self.0.closed.cancelled() => return Err(IdeError::new(ErrorKind::Io, "ClickHouse connection is closed")),
            session = slot.lock() => session,
        };
        if slot.is_none() {
            let mut session =
                Session { id: self.0.use_http_session.then(|| uuid::Uuid::new_v4().to_string()), ..Session::default() };
            {
                let cancel = cancel.child_token();
                let initialize = self.initialize(&mut session, &cancel);
                tokio::pin!(initialize);
                tokio::select! {
                    result = &mut initialize => result?,
                    () = tokio::time::sleep(self.0.connect_timeout) => {
                        cancel.cancel();
                        let _ = initialize.await;
                        return Err(IdeError::new(ErrorKind::TimedOut, "timed out connecting to ClickHouse HTTP"));
                    }
                }
            }
            *slot = Some(session);
        }
        Ok(slot)
    }

    async fn initialize(&self, session: &mut Session, cancel: &CancellationToken) -> IdeResult<()> {
        if let Err(error) = self.execute_request("SELECT 1", 0, 1, cancel, session).await {
            let Some(setting) = rejected_driver_setting(&error) else {
                return Err(error);
            };
            if session.id.is_none() {
                if setting == "readonly" {
                    return Err(error);
                }
                if !self.0.read_only {
                    return Err(IdeError::new(
                        error.kind,
                        format!(
                            "{}; enable Read-only for independent queries on a strict read-only server",
                            error.message
                        ),
                    ));
                }
                // Every request still sends readonly=1, regardless of which node answers.
                session.strict_read_only = true;
                self.execute_request("SELECT 1", 0, 1, cancel, session).await?;
            } else {
                // Only rely on the server's write protection after proving strict read-only
                // in this same named session. The rejected probe may have used a different node.
                session.id = Some(uuid::Uuid::new_v4().to_string());
                session.strict_read_only = true;
                let result = self.execute_request("SELECT getSetting('readonly')", 0, 1, cancel, session).await?;
                if result.rows.first().and_then(|row| row.first()).and_then(Option::as_deref) != Some("1") {
                    return Err(error);
                }
            }
        }
        // A named session needs USE once so later queries inherit the database and may change it.
        if session.id.is_some() && !self.0.database.is_empty() {
            let name = crate::sql::quote_ident(crate::DbDriver::Clickhouse, &self.0.database);
            self.execute_request(&format!("USE {name}"), 0, 0, cancel, session).await?;
        }
        for sql in &self.0.startup_statements {
            if transaction_statement(sql) {
                return Err(transaction_error());
            }
            self.execute_request(sql, 0, 0, cancel, session).await?;
        }
        Ok(())
    }

    pub async fn ping(&self) -> IdeResult<()> {
        let cancel = CancellationToken::new();
        if !self.0.use_http_session {
            return self.execute("SELECT 1", 1, &cancel).await.map(|_| ());
        }
        let mut result = Ok(());
        let consoles = self.0.console_sessions.lock().values().cloned().collect::<Vec<_>>();
        let sessions = std::iter::once(&self.0.session).chain(consoles.iter().map(Arc::as_ref));
        for slot in sessions {
            // A running query already keeps its session active.
            if let Ok(mut slot) = slot.try_lock()
                && let Some(session) = slot.as_mut()
                && let Err(error) = self.execute_request("SELECT 1", 0, 1, &cancel, session).await
            {
                result = result.and(Err(error));
            }
        }
        result
    }

    pub fn release_console(&self, console: ConsoleId<'_>) {
        self.0.console_sessions.lock().remove(&(console.window.into(), console.path.into()));
    }

    pub fn close(&self) {
        self.0.closed.cancel();
        self.0.console_sessions.lock().clear();
        self.0.client.write().take();
    }

    pub fn is_closed(&self) -> bool {
        self.0.closed.is_cancelled()
    }

    fn client(&self) -> IdeResult<Client> {
        self.0.client.read().clone().ok_or_else(|| IdeError::new(ErrorKind::Io, "ClickHouse connection is closed"))
    }

    fn has_setting(&self, name: &str) -> bool {
        self.0.settings.iter().any(|(setting, _)| setting == name)
    }

    /// `max_rows`: the rows the server may send (the skipped ones included).
    fn request(
        &self,
        client: &Client,
        query_id: &str,
        max_rows: usize,
        session: &Session,
        workspace_bytes: Option<usize>,
    ) -> RequestBuilder {
        let mut request = client
            .post(self.0.endpoint.clone())
            .basic_auth(&self.0.user, Some(&self.0.password))
            .header(reqwest::header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .query(&[("query_id", query_id), ("default_format", FORMAT)]);
        if workspace_bytes.is_some() && !session.strict_read_only {
            let settings: Vec<_> = self
                .0
                .settings
                .iter()
                .filter(|(name, _)| !matches!(name.as_str(), "read_overflow_mode" | "timeout_overflow_mode"))
                .collect();
            request = request.query(&settings);
        } else {
            request = request.query(&self.0.settings);
        }
        if !session.strict_read_only {
            if let Some(bytes) = workspace_bytes {
                request = request.query(&[
                    ("max_result_rows", max_rows.to_string()),
                    ("result_overflow_mode", "throw".into()),
                    ("read_overflow_mode", "throw".into()),
                    ("timeout_overflow_mode", "throw".into()),
                ]);
                for (name, value) in [
                    ("max_result_bytes", bytes),
                    ("max_execution_time", 20),
                    ("cancel_http_readonly_queries_on_client_close", 1),
                    ("max_rows_to_read", 1_000_000),
                    ("max_bytes_to_read", 268_435_456),
                ] {
                    if !self.has_setting(name) {
                        request = request.query(&[(name, value)]);
                    }
                }
            } else {
                request = request.query(&[
                    ("output_format_json_quote_denormals", "1".into()),
                    ("max_result_rows", max_rows.saturating_add(1).to_string()),
                    ("result_overflow_mode", "break".into()),
                ]);
                if !self.has_setting("cancel_http_readonly_queries_on_client_close") {
                    request = request.query(&[("cancel_http_readonly_queries_on_client_close", "1")]);
                }
            }
        }
        if let Some(session_id) = &session.id {
            request = request.query(&[("session_id", session_id.as_str()), ("session_timeout", "3600")]);
            if session.initialized {
                request = request.query(&[("session_check", "1")]);
            }
        }
        if !self.0.database.is_empty() && (session.id.is_none() || !session.initialized) {
            request = request.query(&[("database", &self.0.database)]);
        }
        if self.0.read_only && (session.id.is_none() || !session.strict_read_only) {
            request = request.query(&[("readonly", "1")]);
        }
        request
    }

    pub async fn execute(&self, sql: &str, max_rows: usize, cancel: &CancellationToken) -> IdeResult<QueryResult> {
        self.execute_from(sql, 0, max_rows, cancel).await
    }

    /// [`execute`](Self::execute), reading past the first `skip` rows without parsing or keeping them.
    pub async fn execute_from(
        &self,
        sql: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        self.execute_in_console(sql, skip, max_rows, cancel, None).await
    }

    pub async fn execute_in_console(
        &self,
        sql: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        console: Option<ConsoleId<'_>>,
    ) -> IdeResult<QueryResult> {
        if transaction_statement(sql) {
            return Err(transaction_error());
        }
        let console_slot = console.filter(|_| self.0.use_http_session).map(|console| {
            self.0.console_sessions.lock().entry((console.window.into(), console.path.into())).or_default().clone()
        });
        let slot = console_slot.as_deref().unwrap_or(&self.0.session);
        let mut session = self.session(slot, cancel).await?;
        let state = session.as_mut().expect("session was initialized");
        if self.0.use_http_session {
            self.execute_request(sql, skip, max_rows, cancel, state).await
        } else {
            // Stateless requests use the setup's read-only flags, and have no server session to lock.
            let mut request = state.clone();
            drop(session);
            self.execute_request(sql, skip, max_rows, cancel, &mut request).await
        }
    }

    async fn execute_request(
        &self,
        sql: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        session: &mut Session,
    ) -> IdeResult<QueryResult> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let client = self.client()?;
        if session.id.is_none() && session_set_statement(sql) {
            return Err(IdeError::invalid(
                "Standalone SET needs a ClickHouse HTTP session. Set use_http_session=true in Advanced or use query-level SETTINGS where applicable.",
            ));
        }
        let query_id = uuid::Uuid::new_v4().to_string();
        let request =
            self.request(&client, &query_id, skip.saturating_add(max_rows), session, None).body(sql.to_owned());
        let started = Instant::now();
        let request_error = |error: reqwest::Error| {
            if error.is_timeout() && !error.is_connect() {
                IdeError::new(
                    ErrorKind::TimedOut,
                    format!("ClickHouse HTTP response timed out. The query outcome is unknown (query_id={query_id})."),
                )
            } else {
                http_error(error)
            }
        };
        let fetch = async {
            let mut response = request.send().await.map_err(request_error)?;
            let execution_ms = started.elapsed().as_secs_f64() * 1000.0;
            let status = response.status();
            let header = |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);
            let exception_code = header("X-ClickHouse-Exception-Code");
            let format = header("X-ClickHouse-Format");
            let affected = header("X-ClickHouse-Summary")
                .and_then(|v| serde_json::from_str::<serde_json::Value>(&v).ok())
                .and_then(|v| {
                    v.get("written_rows")
                        .and_then(|n| n.as_str().and_then(|n| n.parse::<u64>().ok()).or_else(|| n.as_u64()))
                });
            if !status.is_success() || exception_code.as_deref().is_some_and(|code| code != "0") {
                let body = response_prefix(response).await.map_err(request_error)?;
                return Err(self.server_error(status, exception_code.as_deref(), &body));
            }
            let (columns, rows, has_more) = if format.as_deref().is_some_and(|f| f != FORMAT) {
                let body = response.bytes().await.map_err(request_error)?;
                if !body.iter().all(u8::is_ascii_whitespace) {
                    return Err(IdeError::invalid(
                        "ClickHouse result grids need the default output format; remove the query's FORMAT clause",
                    ));
                }
                (Vec::new(), Vec::new(), false)
            } else {
                let mut reader = RowReader::new(skip, max_rows);
                while let Some(chunk) = response.chunk().await.map_err(request_error)? {
                    reader.push(&chunk)?;
                }
                reader.finish().map_err(|error| self.redact_error(error))?
            };
            let affected = if columns.is_empty() { affected.map(|n| n as f64) } else { None };
            Ok(QueryResult {
                statement: sql.to_owned(),
                columns,
                rows,
                affected,
                has_more,
                elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                execution_ms,
                truncated: Vec::new(),
            })
        };
        let result = tokio::select! {
            biased;
            () = cancel.cancelled() => None,
            () = self.0.closed.cancelled() => None,
            result = fetch => Some(result),
        };
        match result {
            Some(result) => {
                if result.is_ok() {
                    session.initialized = true;
                }
                result
            }
            None => {
                let killed = self.kill(&client, &query_id, session).await;
                match killed {
                    Ok(()) => Err(IdeError::cancelled()),
                    Err(error) => Err(IdeError::new(
                        ErrorKind::Cancelled,
                        format!("cancelled locally; ClickHouse server cancellation failed: {}", error.message),
                    )),
                }
            }
        }
    }

    /// Dedicated workspace sessions consume the response before any grid truncation or formatting.
    pub(crate) async fn workspace_rows(
        &self,
        sql: &str,
        max_rows: usize,
        max_bytes: usize,
        cancel: &CancellationToken,
        mut consume: impl FnMut(&[u8]) -> IdeResult<()>,
    ) -> IdeResult<()> {
        let mut slot = self.session(&self.0.session, cancel).await?;
        let state = slot.as_mut().expect("session was initialized");
        let mut stateless;
        let session = if self.0.use_http_session {
            state
        } else {
            stateless = state.clone();
            drop(slot);
            &mut stateless
        };
        let client = self.client()?;
        let query_id = uuid::Uuid::new_v4().to_string();
        let request = self.request(&client, &query_id, max_rows, session, Some(max_bytes)).body(sql.to_owned());
        let fetch = async {
            let mut response = request.send().await.map_err(http_error)?;
            let status = response.status();
            let metadata = |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok());
            let code = metadata("X-ClickHouse-Exception-Code").map(str::to_owned);
            if !status.is_success() || code.as_deref().is_some_and(|code| code != "0") {
                let body = response_prefix(response).await.map_err(http_error)?;
                return Err(self.server_error(status, code.as_deref(), &body));
            }
            if metadata("X-ClickHouse-Format").is_some_and(|format| format != FORMAT) {
                return Err(IdeError::invalid("ClickHouse did not return the workspace response format"));
            }
            let mut received = 0;
            while let Some(chunk) = response.chunk().await.map_err(http_error)? {
                received += chunk.len();
                if received > max_bytes {
                    return Err(IdeError::invalid("Workspace input exceeds the source byte limit"));
                }
                consume(&chunk)?;
            }
            Ok(())
        };
        let result = tokio::select! {
            biased;
            () = cancel.cancelled() => Err(IdeError::cancelled()),
            () = self.0.closed.cancelled() => Err(IdeError::cancelled()),
            () = tokio::time::sleep(Duration::from_secs(25)) =>
                Err(IdeError::new(ErrorKind::TimedOut, "Workspace ClickHouse source read timed out")),
            result = fetch => result,
        };
        if result.is_ok() {
            session.initialized = true;
        } else {
            let _ = self.kill(&client, &query_id, session).await;
        }
        result.map_err(|e| self.redact_error(e))
    }

    async fn kill(&self, client: &Client, query_id: &str, session: &Session) -> IdeResult<()> {
        let mut request = client
            .post(self.0.endpoint.clone())
            .basic_auth(&self.0.user, Some(&self.0.password))
            .timeout(Duration::from_secs(3));
        if self.0.read_only && session.id.is_none() {
            request = request.query(&[("readonly", "1")]);
        }
        let response =
            request.body(format!("KILL QUERY WHERE query_id = '{query_id}' SYNC")).send().await.map_err(http_error)?;
        let status = response.status();
        let code = response
            .headers()
            .get("X-ClickHouse-Exception-Code")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let body = response_prefix(response).await.map_err(http_error)?;
        if status.is_success() && !code.as_deref().is_some_and(|code| code != "0") && !body.starts_with(b"Code:") {
            Ok(())
        } else {
            Err(self.server_error(status, code.as_deref(), &body))
        }
    }

    fn redact_error(&self, mut error: IdeError) -> IdeError {
        if !self.0.password.is_empty() {
            error.message = error.message.replace(&self.0.password, "[redacted]");
        }
        error
    }

    fn server_error(&self, status: StatusCode, code: Option<&str>, body: &[u8]) -> IdeError {
        let message = String::from_utf8_lossy(body);
        let message: String = exception_text(&message).chars().take(16_384).collect();
        let auth = matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
            || matches!(code, Some("193" | "194" | "195" | "516" | "497"));
        let detail = if message.is_empty() { status.canonical_reason().unwrap_or("request failed") } else { &message };
        let detail = if code == Some("372") || session_not_found(detail) { SESSION_LOST } else { detail };
        self.redact_error(IdeError::new(
            if auth { ErrorKind::PermissionDenied } else { ErrorKind::InvalidInput },
            format!("ClickHouse HTTP {}: {detail}", status.as_u16()),
        ))
    }
}

async fn response_prefix(mut response: reqwest::Response) -> Result<Vec<u8>, reqwest::Error> {
    const LIMIT: usize = 16_384;
    let mut body = Vec::new();
    while body.len() < LIMIT {
        let Some(chunk) = response.chunk().await? else { break };
        let remaining = LIMIT - body.len();
        body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
    }
    Ok(body)
}

type DecodedResult = (Vec<ResultColumn>, Vec<Vec<Option<String>>>, bool);

/// Decodes a streamed [`FORMAT`] body. Reads past the first `skip` rows unparsed (a later
/// page), then keeps `max_rows` rows; later rows only set `has_more` and are read past
/// unparsed, so a grid limit bounds memory even if a strict read-only server does not allow
/// per-query result limits. A line that is not a JSON array starts the exception ClickHouse
/// writes when a query fails mid-stream.
struct RowReader {
    skip: usize,
    max_rows: usize,
    pending: Vec<u8>,
    names: Option<Vec<String>>,
    types: Option<Vec<String>>,
    rows: Vec<Vec<Option<String>>>,
    more: bool,
    exception: Option<String>,
}

impl RowReader {
    fn new(skip: usize, max_rows: usize) -> Self {
        Self {
            skip,
            max_rows,
            pending: Vec::new(),
            names: None,
            types: None,
            rows: Vec::new(),
            more: false,
            exception: None,
        }
    }

    fn push(&mut self, mut chunk: &[u8]) -> IdeResult<()> {
        while let Some(end) = chunk.iter().position(|&b| b == b'\n') {
            let line = &chunk[..end];
            if self.pending.is_empty() {
                self.line(line)?;
            } else {
                self.pending.extend_from_slice(line);
                let pending = std::mem::take(&mut self.pending);
                self.line(&pending)?;
            }
            chunk = &chunk[end + 1..];
        }
        self.pending.extend_from_slice(chunk);
        Ok(())
    }

    fn line(&mut self, line: &[u8]) -> IdeResult<()> {
        if let Some(exception) = &mut self.exception {
            if exception.len() < 16_384 {
                exception.push_str(&String::from_utf8_lossy(line));
                exception.push('\n');
            }
            return Ok(());
        }
        let text = line.trim_ascii();
        if text.is_empty() {
            return Ok(());
        }
        if text[0] != b'[' {
            self.exception = Some(format!("{}\n", String::from_utf8_lossy(line)));
            return Ok(());
        }
        if self.names.is_some() && self.types.is_some() {
            if self.skip > 0 {
                self.skip -= 1;
                return Ok(());
            }
            if self.rows.len() >= self.max_rows {
                self.more = true;
                return Ok(());
            }
        }
        let Ok(values) = serde_json::from_slice::<Vec<Box<serde_json::value::RawValue>>>(text) else {
            self.exception = Some(format!("{}\n", String::from_utf8_lossy(line)));
            return Ok(());
        };
        let protocol = |message: String| IdeError::new(ErrorKind::Protocol, message);
        let header = |values: Vec<Box<serde_json::value::RawValue>>| {
            values
                .iter()
                .map(|v| serde_json::from_str::<String>(v.get()))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| protocol(format!("invalid ClickHouse result header: {e}")))
        };
        let Some(names) = &self.names else {
            self.names = Some(header(values)?);
            return Ok(());
        };
        if self.types.is_none() {
            self.types = Some(header(values)?);
            return Ok(());
        }
        if values.len() != names.len() {
            return Err(protocol("ClickHouse result row width does not match its metadata".into()));
        }
        let row = values
            .into_iter()
            .map(|value| {
                let text = value.get();
                if text == "null" {
                    Ok(None)
                } else if text.starts_with('"') {
                    serde_json::from_str::<String>(text).map(Some).map_err(|e| protocol(e.to_string()))
                } else {
                    Ok(Some(text.to_owned()))
                }
            })
            .collect::<IdeResult<_>>()?;
        self.rows.push(row);
        Ok(())
    }

    fn finish(mut self) -> IdeResult<DecodedResult> {
        let rest = std::mem::take(&mut self.pending);
        self.line(&rest)?;
        if let Some(exception) = self.exception {
            let detail = exception_text(&exception);
            return Err(IdeError::invalid(format!(
                "ClickHouse: {}",
                if session_not_found(detail) { SESSION_LOST } else { detail }
            )));
        }
        let Some(names) = self.names else { return Ok((Vec::new(), Vec::new(), false)) };
        let types = self.types.unwrap_or_default();
        if types.len() != names.len() {
            return Err(IdeError::new(ErrorKind::Protocol, "ClickHouse result types do not match its columns"));
        }
        let columns = names.into_iter().zip(types).map(|(name, type_name)| ResultColumn { name, type_name }).collect();
        Ok((columns, self.rows, self.more))
    }
}

/// Whether a server message reports a named HTTP session this node doesn't have.
fn session_not_found(detail: &str) -> bool {
    detail.starts_with("Code: 372.")
        || detail.starts_with("Session not found")
        || detail.starts_with("SESSION_NOT_FOUND")
}

/// The server's message in a failed response: rows already streamed and the
/// `__exception__` block markers ClickHouse wraps a mid-stream error in are dropped.
fn exception_text(body: &str) -> &str {
    let Some(at) = body.find("Code:") else { return body.trim() };
    let text = &body[at..];
    match text.find("\n__exception__") {
        // The line before the closing marker is `<length> <tag>`.
        Some(end) => text[..end].trim_end().rsplit_once('\n').map_or(text[..end].trim(), |(message, _)| message.trim()),
        None => text.trim(),
    }
}

fn http_error(error: reqwest::Error) -> IdeError {
    use std::error::Error;
    let kind = if error.is_timeout() { ErrorKind::TimedOut } else { ErrorKind::Io };
    let error = error.without_url();
    let mut message = error.to_string();
    let mut source = error.source();
    while let Some(error) = source {
        let detail = error.to_string();
        if !message.contains(&detail) {
            message.push_str(": ");
            message.push_str(&detail);
        }
        source = error.source();
    }
    IdeError::new(kind, format!("ClickHouse HTTP: {message}"))
}

fn read_pem(path: &str, label: &str) -> IdeResult<Vec<u8>> {
    std::fs::read(ide_ssh::expand(path))
        .map_err(|error| IdeError::new(ErrorKind::Io, format!("cannot read ClickHouse {label}: {error}")))
}

fn rejected_driver_setting(error: &IdeError) -> Option<&str> {
    error
        .message
        .split_once(": ")
        .and_then(|(_, detail)| detail.strip_prefix("Code: 164. DB::Exception: Cannot modify '"))
        .and_then(|detail| detail.split_once("' setting in readonly mode"))
        .map(|(name, _)| name)
        .filter(|&name| {
            matches!(
                name,
                "output_format_json_quote_denormals" | "max_result_rows" | "result_overflow_mode" | "readonly"
            )
        })
}

fn reserved_setting(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with("output_format_json_")
        || matches!(
            name.as_str(),
            "user"
                | "password"
                | "query"
                | "database"
                | "session_id"
                | "session_check"
                | "session_timeout"
                | "query_id"
                | "default_format"
                | "max_result_rows"
                | "result_overflow_mode"
                | "readonly"
        )
}

fn session_set_statement(mut sql: &str) -> bool {
    let mut next_is =
        |word: &str| crate::split::clickhouse_keyword(&mut sql).is_some_and(|part| part.eq_ignore_ascii_case(word));
    // SET DEFAULT ROLE persists a user's default roles outside the current session.
    next_is("SET") && !(next_is("DEFAULT") && next_is("ROLE"))
}

fn transaction_statement(sql: &str) -> bool {
    let mut sql = sql.trim_start();
    loop {
        if let Some(rest) = sql.strip_prefix("--").or_else(|| sql.strip_prefix('#')) {
            sql = rest.split_once('\n').map_or("", |(_, rest)| rest).trim_start();
        } else if let Some(rest) = sql.strip_prefix("/*") {
            sql = rest.split_once("*/").map_or("", |(_, rest)| rest).trim_start();
        } else {
            break;
        }
    }
    let mut words = sql.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').filter(|s| !s.is_empty());
    let first = words.next().unwrap_or_default();
    ["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE"].iter().any(|s| first.eq_ignore_ascii_case(s))
        || (first.eq_ignore_ascii_case("START") && words.next().is_some_and(|s| s.eq_ignore_ascii_case("TRANSACTION")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conn::Pool;
    use crate::source::{DbDriver, DbOptions, DbProperty};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const ONE: &str = "[\"1\"]\n[\"UInt8\"]\n[1]\n";

    async fn read_request(stream: &mut tokio::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        let mut buffer = [0; 4096];
        loop {
            let count = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buffer)).await.unwrap().unwrap();
            assert!(count > 0, "request ended early");
            bytes.extend_from_slice(&buffer[..count]);
            if let Some(end) = bytes.windows(4).position(|s| s == b"\r\n\r\n") {
                let header = String::from_utf8_lossy(&bytes[..end]);
                let length: usize = header
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())
                    })
                    .unwrap_or(0);
                if bytes.len() >= end + 4 + length {
                    return String::from_utf8(bytes).unwrap();
                }
            }
        }
    }

    async fn reply(stream: &mut tokio::net::TcpStream, status: &str, headers: &str, body: &str) {
        let response =
            format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}", body.len());
        stream.write_all(response.as_bytes()).await.unwrap();
    }

    async fn server(
        responses: Vec<(&'static str, &'static str, &'static str)>,
    ) -> (u16, tokio::task::JoinHandle<Vec<String>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, headers, body) in responses {
                let (mut stream, _) =
                    tokio::time::timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
                requests.push(read_request(&mut stream).await);
                reply(&mut stream, status, headers, body).await;
            }
            requests
        });
        (port, task)
    }

    fn source(port: u16) -> DataSource {
        DataSource { driver: DbDriver::Clickhouse, host: "127.0.0.1".into(), port: Some(port), ..Default::default() }
    }

    fn property(name: &str, value: &str) -> DbProperty {
        DbProperty { name: name.into(), value: value.into() }
    }

    fn request_url(request: &str) -> Url {
        let target = request.lines().next().unwrap().split_whitespace().nth(1).unwrap();
        Url::parse(&format!("http://localhost{target}")).unwrap()
    }

    fn query_value(url: &Url, key: &str) -> Option<String> {
        url.query_pairs().find(|(name, _)| name == key).map(|(_, value)| value.into_owned())
    }

    fn decode(body: &[u8], max_rows: usize, chunk: usize) -> IdeResult<DecodedResult> {
        decode_from(body, 0, max_rows, chunk)
    }

    fn decode_from(body: &[u8], skip: usize, max_rows: usize, chunk: usize) -> IdeResult<DecodedResult> {
        let mut reader = RowReader::new(skip, max_rows);
        for part in body.chunks(chunk) {
            reader.push(part)?;
        }
        reader.finish()
    }

    #[test]
    fn rows_preserve_precision_nulls_and_strings_across_chunks() {
        let body = concat!(
            r#"["n", "d", "v", "v", "v"]"#,
            "\n",
            r#"["UInt64", "Decimal(38, 9)", "Nullable(String)", "Nullable(String)", "Nullable(String)"]"#,
            "\n",
            r#"[18446744073709551615, 12345678901234567890.123456789, null, "null", "ᴺᵁᴸᴸ"]"#,
        );
        for chunk in [1, 7, body.len()] {
            let (columns, rows, more) = decode(body.as_bytes(), 1, chunk).unwrap();
            assert_eq!(columns.len(), 5);
            assert_eq!(columns[1].type_name, "Decimal(38, 9)");
            assert_eq!(
                rows[0],
                vec![
                    Some("18446744073709551615".into()),
                    Some("12345678901234567890.123456789".into()),
                    None,
                    Some("null".into()),
                    Some("ᴺᵁᴸᴸ".into()),
                ]
            );
            assert!(!more);
        }
        let (columns, rows, more) = decode(b"[\"x\"]\n[\"String\"]\n", 0, 64).unwrap();
        assert_eq!(columns[0].name, "x");
        assert!(rows.is_empty() && !more);
        assert_eq!(decode(b"", 5, 64).unwrap().0.len(), 0);
        assert!(decode(b"[\"x\"]\n[\"UInt8\"]\n[1, 2]\n", 1, 64).is_err());
    }

    #[test]
    fn a_long_row_is_read_in_linear_time() {
        let cell = "x".repeat(4 << 20);
        let body = format!("[\"n\", \"s\"]\n[\"UInt8\", \"String\"]\n[1, \"{cell}\"]\n[2, \"\"]\n");
        let started = Instant::now();
        let mut reader = RowReader::new(0, 5);
        for chunk in body.as_bytes().chunks(1024) {
            reader.push(chunk).unwrap();
            // Linear reading takes a fraction of a second, even in a debug build.
            assert!(started.elapsed() < Duration::from_secs(10), "the row is rescanned on every chunk");
        }
        let (_, rows, more) = reader.finish().unwrap();
        assert!(rows == [[Some("1".into()), Some(cell)], [Some("2".into()), Some(String::new())]] && !more);
    }

    #[test]
    fn a_later_page_skips_rows_without_keeping_them() {
        let body = b"[\"n\"]\n[\"UInt8\"]\n[1]\n[2]\n[3]\n[4]\n[5]\n";
        let page = |skip, max| {
            let (_, rows, more) = decode_from(body, skip, max, 3).unwrap();
            (rows.into_iter().map(|r| r[0].clone().unwrap()).collect::<Vec<_>>(), more)
        };
        assert_eq!(page(2, 2), (vec!["3".to_owned(), "4".to_owned()], true));
        assert_eq!(page(4, 2), (vec!["5".to_owned()], false));
        assert_eq!(page(9, 2), (Vec::<String>::new(), false));
    }

    #[test]
    fn rows_past_the_limit_are_skipped_but_a_later_exception_still_fails() {
        let mut body = String::from("[\"n\"]\n[\"UInt64\"]\n");
        for n in 0..1000 {
            body.push_str(&format!("[{n}]\n"));
        }
        let (_, rows, more) = decode(body.as_bytes(), 2, 4096).unwrap();
        assert_eq!(rows, vec![vec![Some("0".into())], vec![Some("1".into())]]);
        assert!(more);
        body.push_str("\n__exception__\nabcdefgh\nCode: 395. DB::Exception: Value passed to 'throwIf' is non-zero\n");
        body.push_str("62 abcdefgh\n__exception__\n");
        let error = decode(body.as_bytes(), 2, 4096).unwrap_err();
        assert_eq!(error.message, "ClickHouse: Code: 395. DB::Exception: Value passed to 'throwIf' is non-zero");
        let multiline = "Code: 62. DB::Exception: Syntax error\nat line 2";
        assert_eq!(exception_text(multiline), multiline);
    }

    #[tokio::test]
    async fn http_requests_use_auth_settings_limits_and_a_shared_session() {
        let (port, requests) = server(vec![
            ("200 OK", "X-ClickHouse-Format: JSONCompactEachRowWithNamesAndTypes\r\n", ONE),
            ("200 OK", "", ""),
            ("200 OK", "", ""),
            (
                "200 OK",
                "X-ClickHouse-Format: JSONCompactEachRowWithNamesAndTypes\r\n",
                "[\"n\"]\n[\"UInt64\"]\n[\"1\"]\n[\"2\"]\n[\"3\"]\n",
            ),
        ])
        .await;
        let source = DataSource {
            user: "reader".into(),
            read_only: true,
            options: DbOptions { default_schema: "analytics".into(), time_zone: "UTC".into(), ..Default::default() },
            properties: vec![property("max_threads", "2"), property("use_http_session", "true")],
            ..source(port)
        };
        let pool = Pool::connect(&source, Some("mock-password"), None).await.unwrap();
        pool.execute("USE other", 0, &CancellationToken::new()).await.unwrap();
        let result = pool.execute("SELECT number FROM numbers(3)", 1, &CancellationToken::new()).await.unwrap();
        assert_eq!(result.rows, vec![vec![Some("1".into())]]);
        assert!(result.has_more && result.affected.is_none());
        let requests = requests.await.unwrap();
        let target = |request: &String| {
            Url::parse(&format!(
                "http://localhost{}",
                request.lines().next().unwrap().split_whitespace().nth(1).unwrap()
            ))
            .unwrap()
        };
        let urls: Vec<_> = requests.iter().map(target).collect();
        let value = |url: &Url, key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
        assert_eq!(value(&urls[0], "database").as_deref(), Some("analytics"));
        assert_eq!(value(&urls[1], "database"), None);
        assert_eq!(value(&urls[1], "session_check").as_deref(), Some("1"));
        assert_eq!(value(&urls[0], "session_id"), value(&urls[2], "session_id"));
        assert_ne!(value(&urls[0], "query_id"), value(&urls[2], "query_id"));
        assert_eq!(value(&urls[3], "max_result_rows").as_deref(), Some("2"));
        for (request, url) in requests.iter().zip(&urls) {
            assert!(request.starts_with("POST /?"));
            assert!(request.contains("Basic cmVhZGVyOm1vY2stcGFzc3dvcmQ="));
            assert!(!url.as_str().contains("reader") && !url.as_str().contains("mock-password"));
            assert_eq!(value(url, "readonly").as_deref(), Some("1"));
            assert_eq!(value(url, "session_timezone").as_deref(), Some("UTC"));
            assert_eq!(value(url, "max_threads").as_deref(), Some("2"));
            assert_eq!(value(url, "use_http_session"), None);
        }
        assert!(requests[0].ends_with("SELECT 1"));
        assert!(requests[1].ends_with("USE `analytics`"));
        assert!(pool.transaction(&[]).await.is_err());
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert_eq!(pool.execute("SELECT 1", 1, &cancel).await.unwrap_err().kind, ErrorKind::Cancelled);
        pool.close().await;
        assert!(pool.is_closed());
        assert!(pool.execute("SELECT 1", 1, &CancellationToken::new()).await.is_err());
    }

    #[tokio::test]
    async fn an_unset_database_uses_the_accounts_default_in_both_modes() {
        for mode in ["true", "false"] {
            let (port, requests) = server(vec![("200 OK", "", ONE); 2]).await;
            let source = DataSource { properties: vec![property("use_http_session", mode)], ..source(port) };
            let pool = Pool::connect(&source, None, None).await.unwrap();
            pool.execute("SELECT 1", 1, &CancellationToken::new()).await.unwrap();
            for request in requests.await.unwrap() {
                assert_eq!(query_value(&request_url(&request), "database"), None);
            }
        }
    }

    #[tokio::test]
    async fn stateless_session_settings_are_refused_before_sending() {
        let (port, requests) = server(vec![("200 OK", "", ONE), ("200 OK", "", ONE), ("200 OK", "", "")]).await;
        let source = DataSource { properties: vec![property("use_http_session", "false")], ..source(port) };
        let pool = Pool::connect(&source, None, None).await.unwrap();
        let cancel = CancellationToken::new();
        for statement in [
            "SET log_comment='openidea-test'",
            "-- leading\n/* outer /* nested */ tail */ SeT `log_comment`='a;b', max_threads=1",
            "# leading\nSET ROLE NONE",
            "SET profile='test'",
            "SET TIME ZONE 'UTC'",
        ] {
            let error = pool.execute(statement, 1, &cancel).await.expect_err("stateless SET must fail locally");
            assert_eq!(error.kind, ErrorKind::InvalidInput);
            assert!(error.message.contains("use_http_session=true"), "{error}");
            assert!(error.message.contains("query-level SETTINGS"), "{error}");
        }
        let stopped = CancellationToken::new();
        stopped.cancel();
        assert_eq!(
            pool.execute("SET log_comment='not sent'", 1, &stopped).await.unwrap_err().kind,
            ErrorKind::Cancelled
        );

        // A query-level setting and a persistent role change both still reach the server.
        let select = "SELECT 'SET;' LIMIT 1 SETTINGS log_comment='local' FORMAT JSONCompactEachRowWithNamesAndTypes";
        pool.execute(select, 1, &cancel).await.unwrap();
        let default_role = "SET /* persistent */ DEFAULT # on login\n ROLE NONE TO fixture_user";
        pool.execute(default_role, 0, &cancel).await.unwrap();
        let requests = requests.await.unwrap();
        assert!(requests[0].ends_with("SELECT 1"));
        assert!(requests[1].ends_with(select));
        assert!(requests[2].ends_with(default_role));
        assert!(requests.iter().all(|request| query_value(&request_url(request), "session_id").is_none()));
    }

    #[tokio::test]
    #[ignore = "requires the disposable ClickHouse fixture on loopback"]
    async fn clickhouse_live_http_session_settings() -> IdeResult<()> {
        let port = std::env::var("OPENIDEA_CLICKHOUSE_SET_PORT").unwrap().parse().unwrap();
        let cancel = CancellationToken::new();
        let read = "SELECT concat('[', getSetting('log_comment'), ']') LIMIT 1";
        for (session, expected) in [("false", "[]"), ("true", "[openidea-test]")] {
            let source = DataSource {
                user: "set_fixture".into(),
                properties: vec![property("use_http_session", session)],
                ..source(port)
            };
            let pool = Pool::connect(&source, None, None).await?;
            let result = pool.execute("SET log_comment='openidea-test'", 1, &cancel).await;
            if session == "true" {
                result?;
            } else {
                let error = result.unwrap_err();
                assert_eq!(error.kind, ErrorKind::InvalidInput);
                assert!(error.message.contains("use_http_session=true"), "{error}");
                let local = format!("{read} SETTINGS log_comment='one-query'");
                assert_eq!(pool.execute(&local, 1, &cancel).await?.rows, [vec![Some("[one-query]".into())]]);
            }
            assert_eq!(pool.execute(read, 1, &cancel).await?.rows, [vec![Some(expected.into())]]);
        }
        Ok(())
    }

    #[tokio::test]
    async fn stateless_requests_keep_database_settings_readonly_and_limits() {
        let (port, requests) = server(vec![("200 OK", "", ONE); 3]).await;
        let source = DataSource {
            database: "configured_database".into(),
            read_only: true,
            options: DbOptions { default_schema: "analytics".into(), time_zone: "UTC".into(), ..Default::default() },
            properties: vec![property("use_http_session", "false"), property("max_threads", "2")],
            ..source(port)
        };
        let pool = Pool::connect(&source, None, None).await.unwrap();
        pool.execute("SELECT 2", 2, &CancellationToken::new()).await.unwrap();
        pool.execute("SELECT 3", 3, &CancellationToken::new()).await.unwrap();

        let requests = requests.await.unwrap();
        let mut query_ids = std::collections::HashSet::new();
        for (index, request) in requests.iter().enumerate() {
            let url = request_url(request);
            for name in ["session_id", "session_check", "session_timeout", "use_http_session"] {
                assert_eq!(query_value(&url, name), None, "{name} must not be sent in stateless mode");
            }
            assert_eq!(query_value(&url, "database").as_deref(), Some("analytics"));
            assert_eq!(query_value(&url, "session_timezone").as_deref(), Some("UTC"));
            assert_eq!(query_value(&url, "max_threads").as_deref(), Some("2"));
            assert_eq!(query_value(&url, "readonly").as_deref(), Some("1"));
            assert_eq!(query_value(&url, "max_result_rows"), Some((index + 2).to_string()));
            assert_eq!(query_value(&url, "result_overflow_mode").as_deref(), Some("break"));
            assert_eq!(query_value(&url, "output_format_json_quote_denormals").as_deref(), Some("1"));
            assert_eq!(query_value(&url, "default_format").as_deref(), Some(FORMAT));
            assert!(query_ids.insert(query_value(&url, "query_id").unwrap()));
            assert!(request.ends_with(&format!("SELECT {}", index + 1)));
        }
    }

    #[tokio::test]
    async fn default_session_expiry_never_recreates_the_session_or_replays_sql() {
        for failure in [
            ("500 Internal Server Error", "X-ClickHouse-Exception-Code: 372\r\n", "session unavailable"),
            ("500 Internal Server Error", "", "Code: 372. DB::Exception: Session not found. (SESSION_NOT_FOUND)"),
            ("200 OK", "", "Code: 372. DB::Exception: Session not found. (SESSION_NOT_FOUND)"),
        ] {
            let (port, requests) = server(vec![("200 OK", "", ONE), failure, ("200 OK", "", ONE)]).await;
            let pool = Pool::connect(&source(port), None, None).await.unwrap();
            let sql = "INSERT INTO events VALUES (1)";
            let error = pool.execute(sql, 0, &CancellationToken::new()).await.unwrap_err();
            assert!(error.message.contains("372"));
            assert!(error.message.contains("one node or session affinity"));
            assert!(error.message.contains("Reconnect"));
            assert!(error.message.contains("use_http_session=false"));
            pool.execute("SELECT 1", 1, &CancellationToken::new()).await.unwrap();

            let requests = requests.await.unwrap();
            assert_eq!(requests.len(), 3);
            assert!(requests[0].ends_with("SELECT 1"));
            assert!(requests[1].ends_with(sql));
            assert!(requests[2].ends_with("SELECT 1"));
            let session_id = query_value(&request_url(&requests[0]), "session_id").unwrap();
            for request in &requests[1..] {
                let url = request_url(request);
                assert_eq!(query_value(&url, "session_id").as_deref(), Some(session_id.as_str()));
                assert_eq!(query_value(&url, "session_check").as_deref(), Some("1"));
                assert_eq!(query_value(&url, "database"), None);
            }
        }
    }

    #[tokio::test]
    async fn stalled_http_response_reports_unknown_outcome_with_query_id() {
        for prefix in [
            "",
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 128\r\nConnection: close\r\n\r\nCode:",
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let fixture = tokio::spawn(async move {
                let (mut probe, _) = listener.accept().await.unwrap();
                read_request(&mut probe).await;
                reply(&mut probe, "200 OK", "", ONE).await;
                drop(probe);

                let (mut stream, _) = listener.accept().await.unwrap();
                let request = read_request(&mut stream).await;
                let id = query_value(&request_url(&request), "query_id").unwrap();
                stream.write_all(prefix.as_bytes()).await.unwrap();
                assert_eq!(
                    tokio::time::timeout(Duration::from_secs(4), stream.read(&mut [0])).await.unwrap().unwrap(),
                    0
                );
                assert_eq!(query_value(&request_url(&request), "http_read_timeout"), None);
                id
            });
            let source = DataSource { properties: vec![property("http_read_timeout", "1")], ..source(port) };
            let pool = Pool::connect(&source, None, None).await.unwrap();
            let error = tokio::time::timeout(
                Duration::from_secs(3),
                pool.execute("DELETE FROM fixture WHERE id = 1", 0, &CancellationToken::new()),
            )
            .await
            .expect("ClickHouse must stop waiting for a stalled response")
            .unwrap_err();
            assert_eq!(error.kind, ErrorKind::TimedOut);
            assert!(error.message.contains("outcome is unknown"), "{error}");
            let id = fixture.await.unwrap();
            assert!(error.message.contains(&format!("query_id={id}")), "{error}");
        }
    }

    #[tokio::test]
    async fn read_timeout_resets_while_response_keeps_arriving() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let fixture = tokio::spawn(async move {
            let (mut probe, _) = listener.accept().await.unwrap();
            read_request(&mut probe).await;
            reply(&mut probe, "200 OK", "", ONE).await;
            drop(probe);

            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await;
            let (first, rest) = ONE.split_at(6);
            let headers = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", ONE.len());
            stream.write_all(headers.as_bytes()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(1100)).await;
            stream.write_all(first.as_bytes()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(1100)).await;
            stream.write_all(rest.as_bytes()).await.unwrap();
        });
        let source = DataSource { properties: vec![property("http_read_timeout", "2")], ..source(port) };
        let pool = Pool::connect(&source, None, None).await.unwrap();
        let result = pool.execute("SELECT 1", 1, &CancellationToken::new()).await.unwrap();
        assert_eq!(result.rows, vec![vec![Some("1".into())]]);
        fixture.await.unwrap();
    }

    #[tokio::test]
    async fn http_read_timeout_rejects_invalid_or_duplicate_values() {
        for properties in [
            vec![property("http_read_timeout", "0")],
            vec![property("http_read_timeout", "1.5")],
            vec![property("http_read_timeout", "4294967296")],
            vec![property("http_read_timeout", "1"), property("HTTP-READ-TIMEOUT", "2")],
        ] {
            let source = DataSource { properties, ..source(0) };
            let error = Pool::connect(&source, None, None).await.err().unwrap();
            assert_eq!(error.kind, ErrorKind::InvalidInput);
            assert!(error.message.contains("http_read_timeout"), "{error}");
        }
    }

    #[tokio::test]
    async fn sequential_queries_reuse_the_http_connection() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            for _ in 0..2 {
                read_request(&mut stream).await;
                let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{ONE}", ONE.len());
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let pool = Pool::connect(&source(port), None, None).await.unwrap();
        assert_eq!(
            pool.execute("SELECT 1", 1, &CancellationToken::new()).await.unwrap().rows,
            vec![vec![Some("1".into())]]
        );
        task.await.unwrap();
    }

    #[tokio::test]
    async fn connects_when_server_forbids_settings_in_readonly_mode() {
        let (port, requests) = server(vec![
            (
                "500 Internal Server Error",
                "X-ClickHouse-Exception-Code: 164\r\n",
                "Code: 164. DB::Exception: Cannot modify 'output_format_json_quote_denormals' setting in readonly mode. (READONLY)",
            ),
            ("200 OK", "", ONE),
            ("200 OK", "", ""),
            ("200 OK", "", "[\"n\"]\n[\"UInt64\"]\n[1]\n[2]\n"),
        ])
        .await;
        let source = DataSource {
            database: "system".into(),
            read_only: true,
            properties: vec![DbProperty { name: "max_threads".into(), value: "2".into() }],
            ..source(port)
        };
        let pool = Pool::connect(&source, None, None).await.unwrap();
        let result = pool.execute("SELECT number FROM numbers(2)", 1, &CancellationToken::new()).await.unwrap();
        assert_eq!(result.rows, vec![vec![Some("1".into())]]);
        assert!(result.has_more);

        let requests = requests.await.unwrap();
        assert!(requests[0].ends_with("SELECT 1"));
        assert!(requests[0].contains("output_format_json_quote_denormals=1"));
        assert!(requests[1].ends_with("SELECT getSetting('readonly')"));
        assert!(!requests[1].contains("session_check="));
        assert_eq!(query_value(&request_url(&requests[1]), "database").as_deref(), Some("system"));
        assert!(requests[2].contains("session_check=1"));
        let session_id = query_value(&request_url(&requests[1]), "session_id").unwrap();
        assert_ne!(query_value(&request_url(&requests[0]), "session_id").as_deref(), Some(session_id.as_str()));
        for request in &requests[1..] {
            assert_eq!(query_value(&request_url(request), "session_id").as_deref(), Some(session_id.as_str()));
            assert!(request.contains("default_format=JSONCompactEachRowWithNamesAndTypes"));
            assert!(request.contains("max_threads=2"));
            for setting in
                ["output_format_json_quote_denormals=", "max_result_rows=", "result_overflow_mode=", "readonly="]
            {
                assert!(!request.contains(setting), "{setting} is not allowed in a strict read-only session");
            }
        }
    }

    #[tokio::test]
    async fn strict_stateless_connections_keep_readonly_on_every_request() {
        let denied = "Code: 164. DB::Exception: Cannot modify 'max_result_rows' setting in readonly mode. (READONLY)";
        let (port, requests) = server(vec![
            ("500 Internal Server Error", "X-ClickHouse-Exception-Code: 164\r\n", denied),
            ("200 OK", "", ONE),
            (
                "500 Internal Server Error",
                "X-ClickHouse-Exception-Code: 164\r\n",
                "Code: 164. DB::Exception: Cannot execute query in readonly mode. (READONLY)",
            ),
            ("200 OK", "", "[\"n\"]\n[\"UInt64\"]\n[0]\n[1]\n[2]\n"),
        ])
        .await;
        let source = DataSource {
            database: "fixture_database".into(),
            read_only: true,
            properties: vec![property("use_http_session", "false"), property("max_threads", "2")],
            ..source(port)
        };
        let pool = Pool::connect(&source, None, None).await.unwrap();
        let cancel = CancellationToken::new();
        let write = "CREATE TABLE fixture_table (n UInt8) ENGINE=Memory";
        assert!(pool.execute(write, 1, &cancel).await.unwrap_err().message.contains("Code: 164"));
        let sql = "SELECT number AS n FROM numbers(3) LIMIT 3";
        let result = pool.execute(sql, 1, &cancel).await.unwrap();
        assert_eq!(result.rows, vec![vec![Some("0".into())]]);
        assert!(result.has_more);
        let requests = requests.await.unwrap();
        assert!(requests[0].ends_with("SELECT 1"));
        assert!(requests[1].ends_with("SELECT 1"));
        assert!(requests[2].ends_with(write));
        assert!(requests[3].ends_with(sql));
        for (index, request) in requests.iter().enumerate() {
            let url = request_url(request);
            for name in ["session_id", "session_check", "session_timeout", "use_http_session"] {
                assert_eq!(query_value(&url, name), None, "{name}");
            }
            assert_eq!(query_value(&url, "readonly").as_deref(), Some("1"));
            assert_eq!(query_value(&url, "database").as_deref(), Some("fixture_database"));
            assert_eq!(query_value(&url, "max_threads").as_deref(), Some("2"));
            assert_eq!(query_value(&url, "max_result_rows").as_deref(), (index == 0).then_some("2"));
            assert_eq!(query_value(&url, "result_overflow_mode").as_deref(), (index == 0).then_some("break"));
            assert_eq!(query_value(&url, "output_format_json_quote_denormals").as_deref(), (index == 0).then_some("1"));
        }
    }

    #[tokio::test]
    async fn stateless_connections_require_readonly_and_only_relax_driver_result_settings() {
        for (read_only, detail, body) in [
            (
                false,
                "enable Read-only",
                "Code: 164. DB::Exception: Cannot modify 'max_result_rows' setting in readonly mode. (READONLY)",
            ),
            (
                true,
                "Cannot modify 'readonly'",
                "Code: 164. DB::Exception: Cannot modify 'readonly' setting in readonly mode. (READONLY)",
            ),
            (
                true,
                "Cannot modify 'max_threads'",
                "Code: 164. DB::Exception: Cannot modify 'max_threads' setting in readonly mode. (READONLY)",
            ),
        ] {
            let (port, requests) =
                server(vec![("500 Internal Server Error", "X-ClickHouse-Exception-Code: 164\r\n", body)]).await;
            let source =
                DataSource { read_only, properties: vec![property("use_http_session", "false")], ..source(port) };
            let error = Pool::connect(&source, None, None).await.err().expect("stateless fallback must be rejected");
            assert!(error.message.contains(detail), "{}", error.message);
            let requests = requests.await.unwrap();
            assert_eq!(requests.len(), 1);
            assert!(requests[0].ends_with("SELECT 1"));
            let url = request_url(&requests[0]);
            assert_eq!(query_value(&url, "max_result_rows").as_deref(), Some("2"));
            assert_eq!(query_value(&url, "readonly").as_deref(), read_only.then_some("1"));
            assert_eq!(query_value(&url, "session_id"), None);
        }
    }

    #[tokio::test]
    async fn incompatible_stateless_options_are_rejected_before_connecting() {
        for (properties, startup_script, expected) in [
            (vec![property("use_http_session", "false")], "SET max_threads = 2", "does not support startup scripts"),
            (vec![property("use_http_session", "invalid")], "", "must be true or false"),
            (
                vec![property("use_http_session", "false"), property("USE_HTTP_SESSION", "true")],
                "",
                "must be specified only once",
            ),
            (
                vec![property("use_http_session", "false"), property("session_id", "custom")],
                "",
                "manages the session_id",
            ),
            (
                vec![property("use_http_session", "false"), property("session_check", "0")],
                "",
                "manages the session_check",
            ),
            (
                vec![property("use_http_session", "false"), property("session_timeout", "60")],
                "",
                "manages the session_timeout",
            ),
        ] {
            let source = DataSource {
                properties,
                options: DbOptions { startup_script: startup_script.into(), ..Default::default() },
                ..source(1)
            };
            let error = Pool::connect(&source, None, None).await.err().expect("incompatible options must fail");
            assert!(error.message.contains(expected), "{}", error.message);
        }
    }

    #[tokio::test]
    async fn readonly_probe_does_not_disable_settings_on_a_writable_session() {
        let (port, requests) = server(vec![
            (
                "500 Internal Server Error",
                "X-ClickHouse-Exception-Code: 164\r\n",
                "Code: 164. DB::Exception: Cannot modify 'max_result_rows' setting in readonly mode. (READONLY)",
            ),
            ("200 OK", "", "[\"readonly\"]\n[\"UInt64\"]\n[0]\n"),
        ])
        .await;
        let source = DataSource { read_only: true, ..source(port) };
        let error = Pool::connect(&source, None, None).await.err().expect("writable session must stay rejected");
        assert!(error.message.contains("Cannot modify 'max_result_rows'"));
        assert!(requests.await.unwrap()[1].ends_with("SELECT getSetting('readonly')"));
    }

    #[test]
    fn readonly_probe_matches_only_the_driver_settings() {
        for (code, setting, expected) in [
            (164, "max_result_rows", true),
            (164, "result_overflow_mode", true),
            (164, "readonly", true),
            (164, "max_threads", false),
            (516, "max_result_rows", false),
        ] {
            let error = IdeError::invalid(format!(
                "ClickHouse HTTP 500: Code: {code}. DB::Exception: Cannot modify '{setting}' setting in readonly mode. (READONLY)"
            ));
            assert_eq!(rejected_driver_setting(&error).is_some(), expected, "{setting}");
        }
    }

    #[tokio::test]
    async fn server_errors_keep_details_and_hide_passwords() {
        let (port, requests) = server(vec![(
            "403 Forbidden",
            "X-ClickHouse-Exception-Code: 516\r\n",
            "Code: 516. DB::Exception: bad mock-password",
        )])
        .await;
        let error = match Pool::connect(&source(port), Some("mock-password"), None).await {
            Ok(_) => panic!("expected login failure"),
            Err(error) => error,
        };
        assert_eq!(error.kind, ErrorKind::PermissionDenied);
        assert!(error.message.contains("516") && error.message.contains("[redacted]"));
        assert!(!error.message.contains("mock-password"));
        requests.await.unwrap();
        let (port, requests) = server(vec![("200 OK", "", "Code: 241. DB::Exception: memory limit")]).await;
        let error = match Pool::connect(&source(port), None, None).await {
            Ok(_) => panic!("expected late query failure"),
            Err(error) => error,
        };
        assert!(error.message.contains("memory limit"));
        requests.await.unwrap();
        let (port, requests) = server(vec![(
            "500 Internal Server Error",
            "X-ClickHouse-Exception-Code: 395\r\n",
            "[\"1\"]\n[\"UInt8\"]\n[1]\n\n__exception__\ntag\nCode: 395. DB::Exception: thrown\n32 tag\n__exception__\n",
        )])
        .await;
        let error = match Pool::connect(&source(port), None, None).await {
            Ok(_) => panic!("expected mid-stream failure"),
            Err(error) => error,
        };
        assert_eq!(error.message, "ClickHouse HTTP 500: Code: 395. DB::Exception: thrown");
        requests.await.unwrap();
    }

    #[tokio::test]
    async fn console_sessions_have_distinct_http_ids() {
        let (port, requests) = server(vec![("200 OK", "", ONE); 8]).await;
        let Pool::Clickhouse(pool) = Pool::connect(&source(port), None, None).await.unwrap() else { unreachable!() };
        let first = ConsoleId::new("main", "console.sql");
        let second = ConsoleId::new("main", "console_1.sql");
        let cancel = CancellationToken::new();
        for console in [first, second, first] {
            pool.execute_in_console("SELECT 2", 0, 1, &cancel, Some(console)).await.unwrap();
        }
        pool.release_console(second);
        pool.ping().await.unwrap();
        let requests = requests.await.unwrap();
        let ids = requests
            .iter()
            .map(|request| query_value(&request_url(request), "session_id").unwrap())
            .collect::<Vec<_>>();
        assert_ne!(ids[0], ids[1]);
        assert_ne!(ids[1], ids[3]);
        assert_eq!(ids[1], ids[2]);
        assert_eq!(ids[3], ids[4]);
        assert_eq!(ids[1], ids[5]);
        assert_eq!(ids[0], ids[6]);
        assert_eq!(ids[1], ids[7]);
    }

    #[tokio::test]
    async fn stateless_queries_do_not_wait_for_a_shared_session() {
        assert_stateless_requests_overlap(false).await;
    }

    #[tokio::test]
    async fn stateless_workspace_reads_do_not_block_queries() {
        assert_stateless_requests_overlap(true).await;
    }

    async fn assert_stateless_requests_overlap(workspace: bool) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (started, received) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut probe, _) = listener.accept().await.unwrap();
            read_request(&mut probe).await;
            reply(&mut probe, "200 OK", "", ONE).await;
            let (mut first, _) = listener.accept().await.unwrap();
            let first_request = read_request(&mut first).await;
            started.send(()).unwrap();
            let (mut second, _) = listener.accept().await.unwrap();
            let second_request = read_request(&mut second).await;
            reply(&mut second, "200 OK", "", ONE).await;
            reply(&mut first, "200 OK", "", ONE).await;
            (first_request, second_request)
        });
        let source = DataSource { properties: vec![property("use_http_session", "false")], ..source(port) };
        let Pool::Clickhouse(pool) = Pool::connect(&source, None, None).await.unwrap() else { unreachable!() };
        let cancel = CancellationToken::new();
        let first = async {
            if workspace {
                pool.workspace_rows("SELECT 1", 1, 1024, &cancel, |_| Ok(())).await
            } else {
                pool.execute("SELECT 1", 1, &cancel).await.map(drop)
            }
        };
        let second = async {
            received.await.unwrap();
            pool.execute("SELECT 2", 1, &cancel).await
        };
        let (first, second) = tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(first, second) })
            .await
            .expect("both requests should reach the server");
        first.unwrap();
        second.unwrap();
        let (first, second) = server.await.unwrap();
        for request in [first, second] {
            assert_eq!(query_value(&request_url(&request), "session_id"), None);
        }
    }

    #[tokio::test]
    async fn cancellation_sends_kill_outside_the_busy_session() {
        for stateless in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let (started, received) = tokio::sync::oneshot::channel();
            let server = tokio::spawn(async move {
                let (mut health, _) = listener.accept().await.unwrap();
                read_request(&mut health).await;
                reply(&mut health, "200 OK", "", ONE).await;
                drop(health);
                let (mut query, _) = listener.accept().await.unwrap();
                let request = read_request(&mut query).await;
                started.send(()).unwrap();
                let (mut kill, _) =
                    tokio::time::timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
                let kill_request = read_request(&mut kill).await;
                reply(&mut kill, "200 OK", "", "").await;
                (request, kill_request)
            });
            let source = DataSource {
                read_only: true,
                properties: vec![property("use_http_session", if stateless { "false" } else { "true" })],
                ..source(port)
            };
            let pool = Pool::connect(&source, None, None).await.unwrap();
            let cancel = CancellationToken::new();
            let query = pool.execute("SELECT sleep(30)", 1, &cancel);
            let cancelled = async {
                received.await.unwrap();
                cancel.cancel();
            };
            let (result, ()) = tokio::join!(query, cancelled);
            assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
            let (query, kill) = server.await.unwrap();
            let query_id = query_value(&request_url(&query), "query_id").unwrap();
            assert!(kill.ends_with(&format!("KILL QUERY WHERE query_id = '{query_id}' SYNC")));
            let url = request_url(&kill);
            assert_eq!(
                query_value(&request_url(&query), "cancel_http_readonly_queries_on_client_close").as_deref(),
                Some("1")
            );
            assert_eq!(query_value(&url, "session_id"), None);
            assert_eq!(query_value(&url, "readonly").as_deref(), stateless.then_some("1"));
        }
    }

    #[tokio::test]
    async fn unsupported_settings_and_transactions_fail_before_connecting() {
        for statement in ["BEGIN", "-- comment\n COMMIT", "/* comment */ ROLLBACK", "START TRANSACTION", "SAVEPOINT s"]
        {
            assert!(transaction_statement(statement));
        }
        assert!(!transaction_statement("SELECT 'BEGIN'"));
        let sources = [
            DataSource { options: DbOptions { transaction: DbTxMode::Manual, ..Default::default() }, ..source(1) },
            DataSource {
                properties: vec![DbProperty { name: "statement_cache_capacity".into(), value: "4".into() }],
                ..source(1)
            },
            DataSource { properties: vec![DbProperty { name: "password".into(), value: "x".into() }], ..source(1) },
            DataSource { ssl_ca_file: "unused.pem".into(), ..source(1) },
            DataSource { ssl: DbSslMode::VerifyCa, ..source(1) },
            DataSource { ssl: DbSslMode::Require, ssl_cert_file: "unused.pem".into(), ..source(1) },
        ];
        for source in sources {
            let error = match Pool::connect(&source, None, None).await {
                Ok(_) => panic!("unsupported settings were accepted"),
                Err(error) => error,
            };
            assert_eq!(error.kind, ErrorKind::InvalidInput);
        }
    }

    #[tokio::test]
    #[ignore = "requires CLICKHOUSE_TEST_HOST, CLICKHOUSE_TEST_USER, and CLICKHOUSE_TEST_PASSWORD"]
    async fn clickhouse_cloud_transport() {
        let source = DataSource {
            driver: DbDriver::Clickhouse,
            host: std::env::var("CLICKHOUSE_TEST_HOST").expect("CLICKHOUSE_TEST_HOST"),
            port: Some(std::env::var("CLICKHOUSE_TEST_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(8443)),
            user: std::env::var("CLICKHOUSE_TEST_USER").expect("CLICKHOUSE_TEST_USER"),
            ssl: DbSslMode::Require,
            options: DbOptions {
                time_zone: "UTC".into(),
                startup_script: "SET max_threads = 2".into(),
                ..Default::default()
            },
            properties: vec![DbProperty { name: "max_block_size".into(), value: "50".into() }],
            ..Default::default()
        };
        let password = std::env::var("CLICKHOUSE_TEST_PASSWORD").expect("CLICKHOUSE_TEST_PASSWORD");
        let pool = Pool::connect(&source, Some(&password), None).await.unwrap();
        let cancel = CancellationToken::new();
        let settings = pool
            .execute("SELECT getSetting('max_threads'), getSetting('max_block_size'), timezone()", 1, &cancel)
            .await
            .unwrap();
        assert_eq!(settings.rows, vec![vec![Some("2".into()), Some("50".into()), Some("UTC".into())]]);
        let result = pool.execute("SELECT toUInt64('18446744073709551615') AS n, CAST(NULL AS Nullable(String)) AS missing, CAST('ᴺᵁᴸᴸ' AS Nullable(String)) AS text, 'a\\nb' AS lines", 1, &cancel).await.unwrap();
        assert_eq!(
            result.rows,
            vec![vec![Some("18446744073709551615".into()), None, Some("ᴺᵁᴸᴸ".into()), Some("a\nb".into())]]
        );
        assert_eq!(result.columns[1].type_name, "Nullable(String)");
        let limited = pool.execute("SELECT number FROM numbers(100)", 2, &cancel).await.unwrap();
        assert_eq!(limited.rows.len(), 2);
        assert!(limited.has_more);
        let marker = format!("transport_cancel_{}", uuid::Uuid::new_v4().simple());
        let sql = format!("SELECT sleepEachRow(0.05) FROM numbers(50) /* {marker} */");
        let stop = CancellationToken::new();
        let query = pool.execute(&sql, 1, &stop);
        let cancel_query = async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            stop.cancel();
        };
        let (cancelled, ()) = tokio::join!(query, cancel_query);
        let cancelled = cancelled.unwrap_err();
        assert_eq!(cancelled.kind, ErrorKind::Cancelled);
        assert_eq!(cancelled.message, "cancelled");
        let active = pool.execute(&format!("SELECT count() FROM system.processes WHERE position(query, '{marker}') > 0 AND query_id != currentQueryID()"), 1, &cancel).await.unwrap();
        assert_eq!(active.rows, vec![vec![Some("0".into())]]);
        let table = format!("transport_test_{}", uuid::Uuid::new_v4().simple());
        pool.execute(&format!("CREATE TEMPORARY TABLE {table} (n UInt8)"), 0, &cancel).await.unwrap();
        let continuity = async {
            pool.execute(&format!("INSERT INTO {table} VALUES (7)"), 0, &cancel).await?;
            pool.execute(&format!("SELECT n FROM {table}"), 1, &cancel).await
        }
        .await;
        let cleanup = pool.execute(&format!("DROP TEMPORARY TABLE {table}"), 0, &cancel).await;
        assert_eq!(continuity.unwrap().rows, vec![vec![Some("7".into())]]);
        cleanup.unwrap();
        pool.close().await;
        assert!(pool.is_closed());
    }
}
