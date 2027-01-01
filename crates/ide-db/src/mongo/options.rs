//! A data source's settings as driver options.

use super::mongo_err;
use crate::{DataSource, DbSslMode, conn::file_setting};
use ide_core::{IdeError, IdeResult, error::ErrorKind};
use mongodb::options::{ClientOptions, ServerAddress, Tls, TlsOptions};
use std::time::Duration;

/// How long to look for a usable server. The driver's own 30 seconds also apply when the
/// server refuses the connection at once.
const SERVER_SELECTION: Duration = Duration::from_secs(10);

/// Mechanisms that sign in without the data source's password.
const PASSWORDLESS: &[&str] = &["MONGODB-X509", "MONGODB-OIDC", "MONGODB-AWS", "GSSAPI"];

/// The TLS options of a URL that the driver reads.
const URL_TLS: &[&str] =
    &["tls", "ssl", "tlsInsecure", "tlsAllowInvalidCertificates", "tlsCAFile", "tlsCertificateKeyFile"];

/// Whether `source` is reached through the local end of a tunnel.
fn tunneled(source: &DataSource) -> bool {
    source.external_tunnel.is_some() || source.ssh.as_ref().is_some_and(|ssh| ssh.enabled)
}

/// A URL split where credentials and options go in: `scheme://`, `user:password`, hosts,
/// `/database`, `a=b&c=d`.
struct Url<'a> {
    scheme: &'a str,
    user_info: Option<&'a str>,
    hosts: &'a str,
    database: &'a str,
    query: &'a str,
}

impl<'a> Url<'a> {
    fn parse(url: &'a str) -> IdeResult<Self> {
        let bad = || IdeError::invalid("Enter a URL starting with mongodb:// or mongodb+srv://");
        let url = url.trim();
        let (scheme, rest) = url.split_once("://").ok_or_else(bad)?;
        if !scheme.eq_ignore_ascii_case("mongodb") && !scheme.eq_ignore_ascii_case("mongodb+srv") {
            return Err(bad());
        }
        let (main, query) = rest.split_once('?').unwrap_or((rest, ""));
        let (authority, database) = main.split_once('/').unwrap_or((main, ""));
        let (user_info, hosts) = match authority.rsplit_once('@') {
            Some((user, hosts)) => (Some(user), hosts),
            None => (None, authority),
        };
        Ok(Self { scheme, user_info, hosts, database, query })
    }

    fn is_srv(&self) -> bool {
        self.scheme.eq_ignore_ascii_case("mongodb+srv")
    }

    fn option(&self, name: &str) -> Option<&'a str> {
        self.query.split('&').filter_map(|p| p.split_once('=')).find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|p| p.1)
    }
}

/// A tunnel forwards one host, so it can't follow an SRV record or a list of hosts.
pub(crate) fn check_tunnel(source: &DataSource) -> IdeResult<()> {
    if !source.url_only || !tunneled(source) {
        return Ok(());
    }
    let url = Url::parse(&source.url)?;
    if url.is_srv() || url.hosts.contains(',') {
        return Err(IdeError::invalid(
            "A tunnel reaches one MongoDB host: enter a mongodb:// URL with a single host, or turn the tunnel off",
        ));
    }
    Ok(())
}

fn encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The connection string: the data source's URL, or one made of its fields, with the
/// credentials and Advanced properties it doesn't name itself.
fn connection_string(source: &DataSource, password: Option<&str>) -> IdeResult<String> {
    let fields;
    let url = if source.url_only {
        Url::parse(&source.url)?
    } else {
        if source.host.contains([',', '/', '@', '?']) {
            return Err(IdeError::invalid(
                "Enter one MongoDB host name. Connect to a replica set or an SRV record with a URL",
            ));
        }
        fields = encode(source.database.trim());
        // The driver options take the host as typed (IPv6 included): see `client_options`.
        Url { scheme: "mongodb", user_info: None, hosts: "localhost", database: &fields, query: "" }
    };
    let mut query: Vec<String> = url.query.split('&').filter(|p| !p.is_empty()).map(str::to_owned).collect();
    let mut mechanism = url.option("authMechanism").map(str::to_owned);
    for p in &source.properties {
        let (name, value) = (p.name.trim(), p.value.trim());
        // `connect_timeout` is every driver's: see `client_options`.
        if name.is_empty() || name.eq_ignore_ascii_case("connect_timeout") || url.option(name).is_some() {
            continue;
        }
        if name.eq_ignore_ascii_case("authMechanism") {
            mechanism = Some(value.to_owned());
        }
        query.push(format!("{}={}", encode(name), encode(value)));
    }
    let (user, url_password) = match url.user_info.map(|u| u.split_once(':').unwrap_or((u, ""))) {
        Some((user, password)) if !user.is_empty() => (user.to_owned(), password),
        _ => (encode(source.user.trim()), ""),
    };
    let secret = password.map(encode).filter(|p| !p.is_empty()).unwrap_or_else(|| url_password.to_owned());
    let passwordless = mechanism.is_some_and(|m| PASSWORDLESS.iter().any(|p| m.eq_ignore_ascii_case(p)));
    let user_info = match (user.is_empty(), secret.is_empty()) {
        (true, _) => String::new(),
        (false, false) => format!("{user}:{secret}@"),
        (false, true) if passwordless => format!("{user}@"),
        (false, true) => {
            return Err(IdeError::new(ErrorKind::PermissionDenied, "MongoDB: enter the password of this user"));
        }
    };
    Ok(format!("{}://{user_info}{}/{}?{}", url.scheme.to_ascii_lowercase(), url.hosts, url.database, query.join("&")))
}

fn tls_options(source: &DataSource) -> IdeResult<TlsOptions> {
    let mut tls = TlsOptions::default();
    tls.ca_file_path = file_setting(&source.ssl_ca_file);
    tls.cert_key_file_path = file_setting(&source.ssl_cert_file);
    if let Some(key) = file_setting(&source.ssl_key_file) {
        match &tls.cert_key_file_path {
            None => tls.cert_key_file_path = Some(key),
            Some(cert) if *cert == key => {}
            Some(_) => {
                return Err(IdeError::invalid(
                    "MongoDB reads the client certificate and its key from one PEM file: put both in the same file",
                ));
            }
        }
    }
    Ok(tls)
}

/// Refuses TLS options the driver would ignore, and says whether the URL turns TLS on or off itself.
fn check_tls_names(source: &DataSource) -> IdeResult<bool> {
    let tls_name =
        |name: &str| name.trim().get(..3).is_some_and(|p| ["tls", "ssl"].contains(&&*p.to_ascii_lowercase()));
    if let Some(p) = source.properties.iter().find(|p| tls_name(&p.name)) {
        let message = format!("Set TLS in the SSL settings or the URL, not with the property {}", p.name.trim());
        return Err(IdeError::invalid(message));
    }
    if !source.url_only {
        return Ok(false);
    }
    let url = Url::parse(&source.url)?;
    for (name, _) in url.query.split('&').filter_map(|p| p.split_once('=')).filter(|(name, _)| tls_name(name)) {
        if !URL_TLS.iter().any(|known| known.eq_ignore_ascii_case(name)) {
            return Err(IdeError::invalid(format!("MongoDB connections don't support the URL option {name}")));
        }
    }
    Ok(url.option("tls").is_some() || url.option("ssl").is_some())
}

/// The TLS settings to connect with. `parsed` is what the driver read from the URL, where
/// `mongodb+srv` turns TLS on. Never less protection than the data source or its URL asks for.
fn tls(source: &DataSource, parsed: Option<Tls>, explicit: bool, tunneled: bool) -> IdeResult<Option<Tls>> {
    let mut tls = match (parsed, source.ssl) {
        (_, DbSslMode::VerifyCa) => {
            return Err(IdeError::invalid(
                "MongoDB can't check the CA without the host name: choose Require or Verify Full",
            ));
        }
        (Some(Tls::Disabled), DbSslMode::Require | DbSslMode::VerifyFull) => {
            return Err(IdeError::invalid("The URL turns TLS off, but the SSL mode requires it"));
        }
        (Some(Tls::Disabled), _) => return Ok(Some(Tls::Disabled)),
        (None, DbSslMode::Disable) => return Ok(Some(Tls::Disabled)),
        (None, DbSslMode::Prefer) => {
            return Err(IdeError::invalid(
                "MongoDB can't try TLS and fall back: choose Disable, Require or Verify Full as the SSL mode",
            ));
        }
        (parsed, mode) => {
            let mut tls = match parsed {
                Some(Tls::Enabled(tls)) => tls,
                _ => TlsOptions::default(),
            };
            if mode == DbSslMode::Require && !explicit {
                tls.allow_invalid_certificates = Some(true);
            } else if mode == DbSslMode::VerifyFull && tls.allow_invalid_certificates == Some(true) {
                return Err(IdeError::invalid("The URL accepts any certificate, but the SSL mode is Verify Full"));
            }
            tls
        }
    };
    let files = tls_options(source)?;
    tls.ca_file_path = tls.ca_file_path.take().or(files.ca_file_path);
    tls.cert_key_file_path = tls.cert_key_file_path.take().or(files.cert_key_file_path);
    if tunneled && tls.allow_invalid_certificates != Some(true) {
        return Err(IdeError::invalid("The certificate's host name can't be checked through a tunnel: choose Require"));
    }
    Ok(Some(Tls::Enabled(tls)))
}

/// `source` is the routed target: with a tunnel, `host` and `port` are its local end.
pub(super) async fn client_options(source: &DataSource, password: Option<&str>) -> IdeResult<ClientOptions> {
    check_tunnel(source)?;
    if !source.options.startup_script.trim().is_empty() {
        return Err(IdeError::invalid("MongoDB data sources don't support a startup script yet"));
    }
    let explicit_tls = check_tls_names(source)?;
    let uri = connection_string(source, password)?;
    let mut options = ClientOptions::parse(uri).await.map_err(mongo_err)?;

    let tunneled = tunneled(source);
    if tunneled || !source.url_only {
        let host = source.host.trim().trim_start_matches('[').trim_end_matches(']');
        let host = if host.is_empty() { "localhost" } else { host };
        options.hosts = vec![ServerAddress::Tcp { host: host.to_owned(), port: source.port }];
    }
    if tunneled {
        // A replica set member would announce addresses only its own network can reach.
        options.direct_connection = Some(true);
        options.repl_set_name = None;
    }

    options.tls = tls(source, options.tls.take(), explicit_tls, tunneled)?;

    let timeout = source.properties.iter().find(|p| p.name.trim().eq_ignore_ascii_case("connect_timeout"));
    if let Some(p) = timeout {
        let seconds = p.value.trim().parse::<u64>().ok().filter(|s| *s > 0);
        let seconds =
            seconds.ok_or_else(|| IdeError::invalid("connect_timeout must be a whole number of seconds above zero"))?;
        options.connect_timeout = Some(Duration::from_secs(seconds));
        options.server_selection_timeout = Some(Duration::from_secs(seconds));
    }
    options.server_selection_timeout.get_or_insert(SERVER_SELECTION);
    options.app_name.get_or_insert_with(|| "OpenIDEA".to_owned());
    options.max_pool_size.get_or_insert(4);
    Ok(options)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DbDriver, DbSsh, source::DbProperty};

    fn fields() -> DataSource {
        DataSource {
            driver: DbDriver::Mongodb,
            host: "db.example".into(),
            port: Some(27018),
            ssl: DbSslMode::Disable,
            ..Default::default()
        }
    }

    fn url(url: &str) -> DataSource {
        DataSource {
            driver: DbDriver::Mongodb,
            url_only: true,
            url: url.into(),
            ssl: DbSslMode::Disable,
            ..Default::default()
        }
    }

    fn property(name: &str, value: &str) -> DbProperty {
        DbProperty { name: name.into(), value: value.into() }
    }

    fn ssh(source: DataSource) -> DataSource {
        DataSource {
            host: "127.0.0.1".into(),
            port: Some(5000),
            ssh: Some(DbSsh { enabled: true, ..Default::default() }),
            ..source
        }
    }

    fn hosts(o: &ClientOptions) -> Vec<String> {
        o.hosts.iter().map(ToString::to_string).collect()
    }

    #[tokio::test]
    async fn fields_and_properties_become_driver_options() {
        let source = DataSource {
            user: "an:n".into(),
            database: "shop".into(),
            properties: vec![property("authSource", "admin"), property("readPreference", "secondary")],
            ..fields()
        };
        let o = client_options(&source, Some("p@ss/wörd%")).await.unwrap();
        assert_eq!(hosts(&o), ["db.example:27018"]);
        let c = o.credential.unwrap();
        assert_eq!((c.username.as_deref(), c.password.as_deref()), (Some("an:n"), Some("p@ss/wörd%")));
        assert_eq!(c.source.as_deref(), Some("admin"));
        assert!(o.selection_criteria.is_some());
        assert!(matches!(o.tls, Some(Tls::Disabled)));
        assert_eq!(o.server_selection_timeout, Some(SERVER_SELECTION));
    }

    #[tokio::test]
    async fn replica_set_urls_keep_every_host() {
        let source = url("mongodb://ann:pw@a:1,b:2,c:3/shop?replicaSet=rs0&serverSelectionTimeoutMS=2000");
        let o = client_options(&source, None).await.unwrap();
        assert_eq!(hosts(&o), ["a:1", "b:2", "c:3"]);
        assert_eq!(o.repl_set_name.as_deref(), Some("rs0"));
        assert_eq!(o.server_selection_timeout, Some(Duration::from_secs(2)));
        assert_eq!(o.credential.unwrap().password.as_deref(), Some("pw"));
    }

    #[tokio::test]
    async fn the_saved_password_completes_a_url() {
        let c = client_options(&url("mongodb://ann@h/"), Some("s:3")).await.unwrap().credential.unwrap();
        assert_eq!((c.username.as_deref(), c.password.as_deref()), (Some("ann"), Some("s:3")));
        let missing = client_options(&url("mongodb://ann@h/"), None).await.unwrap_err();
        assert_eq!(missing.kind, ErrorKind::PermissionDenied);
    }

    #[tokio::test]
    async fn a_tunnel_connects_directly_to_its_local_end() {
        let o = client_options(&ssh(url("mongodb://h:27017/?replicaSet=rs0")), None).await.unwrap();
        assert_eq!(hosts(&o), ["127.0.0.1:5000"]);
        assert_eq!((o.direct_connection, o.repl_set_name), (Some(true), None));
        for refused in ["mongodb+srv://cluster.example/", "mongodb://a,b/"] {
            assert!(check_tunnel(&ssh(url(refused))).unwrap_err().message.contains("one MongoDB host"));
        }
        let strict = DataSource { ssl: DbSslMode::VerifyFull, ..ssh(fields()) };
        assert!(client_options(&strict, None).await.unwrap_err().message.contains("through a tunnel"));
        let url_tls = client_options(&ssh(url("mongodb://h/?tls=true")), None).await;
        assert!(url_tls.unwrap_err().message.contains("through a tunnel"));
    }

    #[tokio::test]
    async fn ssl_modes_map_to_what_the_driver_can_check() {
        let with = |ssl| DataSource { ssl, ..fields() };
        let allows_invalid = |o: ClientOptions| match o.tls {
            Some(Tls::Enabled(t)) => t.allow_invalid_certificates,
            other => panic!("{other:?}"),
        };
        assert_eq!(allows_invalid(client_options(&with(DbSslMode::Require), None).await.unwrap()), Some(true));
        assert_eq!(allows_invalid(client_options(&with(DbSslMode::VerifyFull), None).await.unwrap()), None);
        let disabled = client_options(&with(DbSslMode::Disable), None).await.unwrap();
        assert!(matches!(disabled.tls, Some(Tls::Disabled)));
        // A TLS setting in the URL is kept when the dialog asks for less.
        let source = DataSource { ssl: DbSslMode::Disable, ..url("mongodb://h/?tls=true") };
        assert_eq!(allows_invalid(client_options(&source, None).await.unwrap()), None);
        let split =
            DataSource { ssl_cert_file: "/a.pem".into(), ssl_key_file: "/b.pem".into(), ..with(DbSslMode::Require) };
        assert!(client_options(&split, None).await.unwrap_err().message.contains("one PEM file"));
    }

    #[tokio::test]
    async fn tls_is_never_silently_dropped() {
        let refused = async |source: DataSource, reason: &str| {
            let e = client_options(&source, None).await.expect_err(reason);
            assert!(e.message.contains(reason), "{}", e.message);
        };
        let ssl = |ssl, source: DataSource| DataSource { ssl, ..source };
        for source in [fields(), url("mongodb://h/")] {
            refused(ssl(DbSslMode::Prefer, source.clone()), "fall back").await;
            refused(ssl(DbSslMode::VerifyCa, source), "check the CA").await;
        }
        for mode in [DbSslMode::Require, DbSslMode::VerifyFull] {
            refused(ssl(mode, url("mongodb://h/?tls=false")), "turns TLS off").await;
        }
        refused(ssl(DbSslMode::VerifyFull, url("mongodb://h/?tls=true&tlsInsecure=true")), "any certificate").await;
        refused(url("mongodb://h/?sslmode=require"), "sslmode").await;
        refused(url("mongodb://h/?tls=true&tlsAllowInvalidHostnames=true"), "tlsAllowInvalidHostnames").await;
        let by_property = DataSource { properties: vec![property("tls", "true")], ..fields() };
        refused(by_property, "property tls").await;
    }

    #[test]
    fn an_srv_url_keeps_its_scheme_and_gets_the_password() {
        let source = DataSource {
            properties: vec![property("appName", "x y"), property("retryWrites", "false")],
            ..url("mongodb+srv://ann@cluster0.example.net/shop?retryWrites=true")
        };
        // Resolving the record needs a DNS server, so this stops at what the driver is given.
        assert_eq!(
            connection_string(&source, Some("p@ss")).unwrap(),
            "mongodb+srv://ann:p%40ss@cluster0.example.net/shop?retryWrites=true&appName=x%20y"
        );
        // An SRV record implies TLS, whatever the dialog says.
        let implied = Some(Tls::Enabled(TlsOptions::default()));
        assert!(matches!(tls(&source, implied, false, false).unwrap(), Some(Tls::Enabled(_))));
    }

    #[tokio::test]
    async fn settings_that_would_be_ignored_are_refused() {
        assert!(client_options(&DataSource { host: "a:1,b:2".into(), ..fields() }, None).await.is_err());
        let zero = DataSource { properties: vec![property("connect_timeout", "0")], ..fields() };
        assert!(client_options(&zero, None).await.is_err());
        let mut script = fields();
        script.options.startup_script = "db.stats()".into();
        assert!(client_options(&script, None).await.is_err());
    }
}
